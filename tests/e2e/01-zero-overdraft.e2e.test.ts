import { createHash } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import Redis from "ioredis";
import { loadLuaScript, RedisKeys } from "@gateway/shared-types";
import { startGatewayProcess, type GatewayProcessHandle } from "../mocks/gateway-process";
import { TEST_INTERNAL_SECRET } from "../mocks/in-memory-repos";
import { MockOpenAiServer } from "../mocks/mock-openai";
import { MockRedisServer } from "../mocks/mock-redis";

const HOLD_LUA = loadLuaScript("budget_hold");
const SETTLE_LUA = loadLuaScript("budget_settle");

function sha256Hex(raw: string): string {
  return createHash("sha256").update(raw).digest("hex");
}

function estimateRustHoldMicro(
  payloadJson: string,
  maxTokens: number,
  inputRate: bigint,
  outputRate: bigint,
): bigint {
  const bytes = Buffer.byteLength(payloadJson, "utf8");
  const estInput = BigInt(Math.max(1, Math.floor((bytes + 3) / 4)));
  const estOutput = BigInt(maxTokens);
  const numerator = estInput * inputRate + estOutput * outputRate;
  return numerator === 0n ? 0n : (numerator + 999_999n) / 1_000_000n;
}

describe("E2E 01 — Zero-Overdraft Concurrency (Lua + Live gateway-rust)", () => {
  let mockRedis: MockRedisServer;
  let mockOpenAi: MockOpenAiServer;
  let gateway: GatewayProcessHandle;
  let redisClient: Redis;

  const teamId = "11111111-1111-4111-8111-111111111111";
  const vkeyId = "22222222-2222-4222-8222-222222222222";
  const poolId = "33333333-3333-4333-8333-333333333333";
  const acctId = "44444444-4444-4444-8444-444444444444";
  const rawVkey = "gw_live_overdraft_test_key_0001";
  const keyHash = sha256Hex(rawVkey);

  beforeAll(async () => {
    mockRedis = new MockRedisServer();
    await mockRedis.start();
    mockOpenAi = new MockOpenAiServer({
      name: "openai-budget",
      expectedApiKey: "sk-mock-budget",
      usageOverride: {
        promptTokens: 50,
        cachedTokens: 10,
        completionTokens: 20,
      },
    });
    redisClient = new Redis(mockRedis.url, { maxRetriesPerRequest: 2 });
    gateway = await startGatewayProcess({
      redisUrl: mockRedis.url,
      controlPlaneUrl: "http://127.0.0.1:59999",
      internalServiceSecret: TEST_INTERNAL_SECRET,
    });
  });

  afterAll(async () => {
    await gateway?.stop();
    redisClient?.disconnect();
    mockOpenAi?.close();
    await mockRedis?.close();
  });

  beforeEach(() => {
    mockRedis.reset();
    mockOpenAi.reset();
  });

  test("25 concurrent Lua budget_hold calls via EVALSHA allow exact 5, reject 20, zero float drift, safe settle & overshoot", async () => {
    const holdAmount = 200_000n;
    const totalBudget = holdAmount * 5n; // 1_000_000 micro_usd ($1.000000)
    const nowMs = Date.now();
    const bucket = Math.floor(nowMs / 60_000);

    mockRedis.setString(
      RedisKeys.vkey(keyHash),
      JSON.stringify({
        id: vkeyId,
        team_id: teamId,
        status: "active",
        spend_cap_micro: null,
        allowed_models: ["gpt-4o-mini"],
        rpm_limit: 1000,
        tpm_limit: 1_000_000,
        pool_override_id: poolId,
        guardrail_config: { enabled: false },
        turn_guard_override: null,
        expires_at_ms: null,
      }),
    );
    mockRedis.setHash(RedisKeys.teamBalance(teamId), {
      available_micro: totalBudget.toString(),
      reserved_micro: "0",
      version: "1",
    });

    const holdSha = (await redisClient.script("LOAD", HOLD_LUA)) as string;
    const settleSha = (await redisClient.script("LOAD", SETTLE_LUA)) as string;

    const holdIds = Array.from({ length: 25 }, (_, i) => `hold-${i}`);
    const results = await Promise.all(
      holdIds.map(async (holdId) => {
        const res = (await redisClient.evalsha(
          holdSha,
          6,
          RedisKeys.vkey(keyHash),
          RedisKeys.teamBalance(teamId),
          RedisKeys.keySpend(vkeyId),
          RedisKeys.hold(holdId),
          RedisKeys.rateLimitRpm(vkeyId, bucket),
          RedisKeys.rateLimitTpm(vkeyId, bucket),
          "gpt-4o-mini",
          holdAmount.toString(),
          "100",
          String(nowMs),
          "300",
          teamId,
          vkeyId,
          "120",
        )) as [number, string, string];
        return { holdId, ok: res[0] === 1, code: res[1], detail: res[2] };
      }),
    );

    const allowed = results.filter((r) => r.ok);
    const rejected = results.filter((r) => !r.ok);
    expect(allowed.length).toBe(5);
    expect(rejected.length).toBe(20);
    for (const r of rejected) {
      expect(r.code).toBe("INSUFFICIENT_BALANCE");
    }

    const midBal = mockRedis.getHashSnapshot(RedisKeys.teamBalance(teamId));
    expect(BigInt(midBal.available_micro!)).toBe(0n);
    expect(BigInt(midBal.reserved_micro!)).toBe(totalBudget);

    // Rate-limit counters incremented ONLY for the 5 allowed holds (zero leak on failed holds)
    expect(mockRedis.getStringSnapshot(RedisKeys.rateLimitRpm(vkeyId, bucket))).toBe("5");
    expect(mockRedis.getStringSnapshot(RedisKeys.rateLimitTpm(vkeyId, bucket))).toBe("500");

    // Settle all 5 holds with exact integer actual cost (123_456n each)
    const actualEach = 123_456n;
    for (const r of allowed) {
      const settled = (await redisClient.evalsha(
        settleSha,
        3,
        RedisKeys.hold(r.holdId),
        RedisKeys.teamBalance(teamId),
        RedisKeys.keySpend(vkeyId),
        actualEach.toString(),
        teamId,
        vkeyId,
      )) as [number, string, string, string, string];
      expect(settled[0]).toBe(1);
      expect(settled[1]).toBe("OK");
      expect(BigInt(settled[3])).toBe(holdAmount - actualEach);
      expect(BigInt(settled[4])).toBe(0n);
    }

    // Double-settlement must fail cleanly with HOLD_NOT_FOUND
    const dupSettle = (await redisClient.evalsha(
      settleSha,
      3,
      RedisKeys.hold(allowed[0]!.holdId),
      RedisKeys.teamBalance(teamId),
      RedisKeys.keySpend(vkeyId),
      actualEach.toString(),
      teamId,
      vkeyId,
    )) as [number, string, string];
    expect(dupSettle[0]).toBe(0);
    expect(dupSettle[1]).toBe("HOLD_NOT_FOUND");

    const finalBal = mockRedis.getHashSnapshot(RedisKeys.teamBalance(teamId));
    const expectedRemaining = totalBudget - actualEach * 5n; // 382_720n
    expect(BigInt(finalBal.available_micro!)).toBe(expectedRemaining);
    expect(BigInt(finalBal.reserved_micro!)).toBe(0n);

    const keySpend = mockRedis.getHashSnapshot(RedisKeys.keySpend(vkeyId));
    expect(BigInt(keySpend.spent_micro!)).toBe(actualEach * 5n);
    expect(BigInt(keySpend.reserved_micro!)).toBe(0n);

    // Overshoot scenario: reserve 200_000n, settle actual 500_000n -> negative available_micro preserved, reserved=0
    const overHold = (await redisClient.evalsha(
      holdSha,
      6,
      RedisKeys.vkey(keyHash),
      RedisKeys.teamBalance(teamId),
      RedisKeys.keySpend(vkeyId),
      RedisKeys.hold("hold-overshoot"),
      RedisKeys.rateLimitRpm(vkeyId, bucket),
      RedisKeys.rateLimitTpm(vkeyId, bucket),
      "gpt-4o-mini",
      "200000",
      "100",
      String(nowMs),
      "300",
      teamId,
      vkeyId,
      "120",
    )) as [number, string, string];
    expect(overHold[0]).toBe(1);

    const overSettle = (await redisClient.evalsha(
      settleSha,
      3,
      RedisKeys.hold("hold-overshoot"),
      RedisKeys.teamBalance(teamId),
      RedisKeys.keySpend(vkeyId),
      "500000",
      teamId,
      vkeyId,
    )) as [number, string, string, string, string];
    expect(overSettle[0]).toBe(1);
    expect(BigInt(overSettle[2])).toBe(expectedRemaining - 500_000n); // -117_280n
    expect(BigInt(overSettle[4])).toBe(300_000n); // overshoot

    const afterOver = mockRedis.getHashSnapshot(RedisKeys.teamBalance(teamId));
    expect(BigInt(afterOver.available_micro!)).toBe(-117_280n);
    expect(BigInt(afterOver.reserved_micro!)).toBe(0n);

    // Subsequent hold must be rejected while balance is negative
    const blocked = (await redisClient.evalsha(
      holdSha,
      6,
      RedisKeys.vkey(keyHash),
      RedisKeys.teamBalance(teamId),
      RedisKeys.keySpend(vkeyId),
      RedisKeys.hold("hold-after-over"),
      RedisKeys.rateLimitRpm(vkeyId, bucket),
      RedisKeys.rateLimitTpm(vkeyId, bucket),
      "gpt-4o-mini",
      "1",
      "1",
      String(nowMs),
      "300",
      teamId,
      vkeyId,
      "120",
    )) as [number, string, string];
    expect(blocked[0]).toBe(0);
    expect(blocked[1]).toBe("INSUFFICIENT_BALANCE");
  });

  test("20 parallel HTTP requests through live gateway-rust binary enforce exact 5-request budget with zero overdraft", async () => {
    const requestPayload = JSON.stringify({
      model: "gpt-4o-mini",
      max_tokens: 100,
      messages: [{ role: "user", content: "concurrency probe" }],
    });
    const inputRate = 1_000_000n;
    const outputRate = 1_000_000n;
    const exactHoldMicro = estimateRustHoldMicro(
      requestPayload,
      100,
      inputRate,
      outputRate,
    );
    const budgetMicro = exactHoldMicro * 5n;

    mockOpenAi.setResponseDelayMs(80);
    mockRedis.setString(
      RedisKeys.vkey(keyHash),
      JSON.stringify({
        id: vkeyId,
        team_id: teamId,
        status: "active",
        spend_cap_micro: null,
        allowed_models: ["gpt-4o-mini"],
        rpm_limit: 500,
        tpm_limit: 1_000_000,
        pool_override_id: poolId,
        guardrail_config: { enabled: false },
        turn_guard_override: null,
        expires_at_ms: null,
      }),
    );
    mockRedis.setString(
      RedisKeys.poolsSnapshot(),
      JSON.stringify({
        version: 10,
        generated_at_ms: Date.now(),
        pools: [
          {
            id: poolId,
            name: "budget-pool",
            routing_strategy: "priority_failover",
            sticky_ttl_seconds: 3600,
            turn_guard_policy: null,
            accounts: [
              {
                id: acctId,
                name: "openai-budget",
                provider_type: "openai",
                protocol: "openai_chat",
                base_url: mockOpenAi.baseUrl,
                api_key: "sk-mock-budget",
                proxy_url: null,
                supported_models: ["gpt-4o-mini"],
                model_aliases: {},
                pricing_per_1m_micro: {
                  "gpt-4o-mini": {
                    input: Number(inputRate),
                    cached_input: 500_000,
                    output: Number(outputRate),
                  },
                },
                extra_headers: {},
                plugin_config: {},
                weight: 100,
                priority: 100,
                status: "active",
                balance_micro: null,
                low_balance_threshold_micro: null,
                circuit_open_until_ms: null,
              },
            ],
          },
        ],
      }),
    );
    mockRedis.setHash(RedisKeys.teamBalance(teamId), {
      available_micro: budgetMicro.toString(),
      reserved_micro: "0",
      version: "1",
    });

    // Trigger hot-path cache reload in gateway-rust via Pub/Sub
    mockRedis.publishEvent(
      "gateway:config:invalidate",
      JSON.stringify({ event: "full_reload", version: 10, ts_ms: Date.now() }),
    );
    await Bun.sleep(100);

    const responses = await Promise.all(
      Array.from({ length: 20 }, () =>
        fetch(`${gateway.baseUrl}/v1/chat/completions`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${rawVkey}`,
            "Content-Type": "application/json",
          },
          body: requestPayload,
        }).then(async (res) => ({ status: res.status, text: await res.text() })),
      ),
    );

    const okCount = responses.filter((r) => r.status === 200).length;
    const balanceRejected = responses.filter(
      (r) => r.status === 402 && r.text.includes("INSUFFICIENT_BALANCE"),
    ).length;

    expect(okCount).toBe(5);
    expect(balanceRejected).toBe(15);
    expect(mockOpenAi.requests.length).toBe(5);

    // Wait briefly for stream emit & settlement to complete
    await Bun.sleep(80);
    const finalBal = mockRedis.getHashSnapshot(RedisKeys.teamBalance(teamId));
    expect(BigInt(finalBal.available_micro!)).toBeGreaterThanOrEqual(0n);
    expect(BigInt(finalBal.reserved_micro!)).toBe(0n);

    // Exact usage cost per call: uncached=40*1 + cached=10*0.5 + output=20*1 = 65 micro_usd
    const expectedTotalSpent = 65n * 5n;
    expect(BigInt(finalBal.available_micro!)).toBe(
      budgetMicro - expectedTotalSpent,
    );
    const events = mockRedis.getStreamEntries("gateway:usage:events");
    expect(events.length).toBe(20);
  });
});
