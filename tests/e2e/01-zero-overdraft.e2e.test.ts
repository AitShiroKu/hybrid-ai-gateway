import { createHash } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import Redis from "ioredis";
import { encryptSecret } from "@gateway/db";
import { loadLuaScript, REDIS_CHANNELS, RedisKeys } from "@gateway/shared-types";
import { hydrateRedisCacheOnStartup } from "../../apps/control-plane/src/index";
import { IoRedisStore, RedisSyncService } from "../../apps/control-plane/src/lib/redis-sync";
import {
  createRedisExpiredHoldClient,
  ExpiredHoldReconciler,
} from "../../apps/workers/src/hold-reconciler";
import {
  createRedisUsageStreamClient,
  UsageStreamConsumer,
  type UsageBillingRepository,
} from "../../apps/workers/src/usage-consumer";
import { startGatewayProcess, type GatewayProcessHandle } from "../mocks/gateway-process";
import {
  InMemoryAuthRepo,
  InMemoryBillingRepo,
  InMemoryPoolsRepo,
  TEST_ENC_KEY,
  TEST_INTERNAL_SECRET,
} from "../mocks/in-memory-repos";
import { MockOpenAiServer } from "../mocks/mock-openai";
import { MockRedisServer } from "../mocks/mock-redis";

const HOLD_LUA = loadLuaScript("budget_hold");
const SETTLE_LUA = loadLuaScript("budget_settle");
const RELEASE_EXPIRED_LUA = loadLuaScript("budget_release_expired");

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
          7,
          RedisKeys.vkey(keyHash),
          RedisKeys.teamBalance(teamId),
          RedisKeys.keySpend(vkeyId),
          RedisKeys.hold(holdId),
          RedisKeys.rateLimitRpm(vkeyId, bucket),
          RedisKeys.rateLimitTpm(vkeyId, bucket),
          RedisKeys.holdsExpiring(),
          "gpt-4o-mini",
          holdAmount.toString(),
          "100",
          String(nowMs),
          "300",
          teamId,
          vkeyId,
          "120",
          holdId,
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
        4,
        RedisKeys.hold(r.holdId),
        RedisKeys.teamBalance(teamId),
        RedisKeys.keySpend(vkeyId),
        RedisKeys.holdsExpiring(),
        actualEach.toString(),
        teamId,
        vkeyId,
        r.holdId,
      )) as [number, string, string, string, string];
      expect(settled[0]).toBe(1);
      expect(settled[1]).toBe("OK");
      expect(BigInt(settled[3])).toBe(holdAmount - actualEach);
      expect(BigInt(settled[4])).toBe(0n);
    }

    // Double-settlement must fail cleanly with HOLD_NOT_FOUND
    const dupSettle = (await redisClient.evalsha(
      settleSha,
      4,
      RedisKeys.hold(allowed[0]!.holdId),
      RedisKeys.teamBalance(teamId),
      RedisKeys.keySpend(vkeyId),
      RedisKeys.holdsExpiring(),
      actualEach.toString(),
      teamId,
      vkeyId,
      allowed[0]!.holdId,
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
      7,
      RedisKeys.vkey(keyHash),
      RedisKeys.teamBalance(teamId),
      RedisKeys.keySpend(vkeyId),
      RedisKeys.hold("hold-overshoot"),
      RedisKeys.rateLimitRpm(vkeyId, bucket),
      RedisKeys.rateLimitTpm(vkeyId, bucket),
      RedisKeys.holdsExpiring(),
      "gpt-4o-mini",
      "200000",
      "100",
      String(nowMs),
      "300",
      teamId,
      vkeyId,
      "120",
      "hold-overshoot",
    )) as [number, string, string];
    expect(overHold[0]).toBe(1);

    const overSettle = (await redisClient.evalsha(
      settleSha,
      4,
      RedisKeys.hold("hold-overshoot"),
      RedisKeys.teamBalance(teamId),
      RedisKeys.keySpend(vkeyId),
      RedisKeys.holdsExpiring(),
      "500000",
      teamId,
      vkeyId,
      "hold-overshoot",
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
      7,
      RedisKeys.vkey(keyHash),
      RedisKeys.teamBalance(teamId),
      RedisKeys.keySpend(vkeyId),
      RedisKeys.hold("hold-after-over"),
      RedisKeys.rateLimitRpm(vkeyId, bucket),
      RedisKeys.rateLimitTpm(vkeyId, bucket),
      RedisKeys.holdsExpiring(),
      "gpt-4o-mini",
      "1",
      "1",
      String(nowMs),
      "300",
      teamId,
      vkeyId,
      "120",
      "hold-after-over",
    )) as [number, string, string];
    expect(blocked[0]).toBe(0);
    expect(blocked[1]).toBe("INSUFFICIENT_BALANCE");
  });

  test("budget_hold indexes expiring ZSET with 2x TTL and budget_settle removes ZSET member", async () => {
    const nowMs = Date.now();
    const bucket = Math.floor(nowMs / 60_000);
    const holdId = "hold-ttl-zset-01";
    const holdTtlSec = 300;
    const expectedExpiresAt = nowMs + holdTtlSec * 1000;

    mockRedis.setString(
      RedisKeys.vkey(keyHash),
      JSON.stringify({
        id: vkeyId,
        team_id: teamId,
        status: "active",
        spend_cap_micro: null,
        allowed_models: ["gpt-4o-mini"],
        rpm_limit: 100,
        tpm_limit: 100_000,
        pool_override_id: poolId,
        guardrail_config: { enabled: false },
        turn_guard_override: null,
        expires_at_ms: null,
      }),
    );
    mockRedis.setHash(RedisKeys.teamBalance(teamId), {
      available_micro: "500000",
      reserved_micro: "0",
      version: "1",
    });

    const holdSha = (await redisClient.script("LOAD", HOLD_LUA)) as string;
    const settleSha = (await redisClient.script("LOAD", SETTLE_LUA)) as string;

    const holdRes = (await redisClient.evalsha(
      holdSha,
      7,
      RedisKeys.vkey(keyHash),
      RedisKeys.teamBalance(teamId),
      RedisKeys.keySpend(vkeyId),
      RedisKeys.hold(holdId),
      RedisKeys.rateLimitRpm(vkeyId, bucket),
      RedisKeys.rateLimitTpm(vkeyId, bucket),
      RedisKeys.holdsExpiring(),
      "gpt-4o-mini",
      "100000",
      "50",
      String(nowMs),
      String(holdTtlSec),
      teamId,
      vkeyId,
      "120",
      holdId,
    )) as [number, string, string];
    expect(holdRes).toEqual([1, "OK", "400000"]);

    expect(await redisClient.zscore(RedisKeys.holdsExpiring(), holdId)).toBe(
      String(expectedExpiresAt),
    );
    expect(await redisClient.zcard(RedisKeys.holdsExpiring())).toBe(1);
    const holdTtl = await redisClient.ttl(RedisKeys.hold(holdId));
    expect(holdTtl).toBeGreaterThanOrEqual(holdTtlSec * 2 - 2);
    expect(holdTtl).toBeLessThanOrEqual(holdTtlSec * 2);

    const holdHash = mockRedis.getHashSnapshot(RedisKeys.hold(holdId));
    expect(holdHash.expires_at_ms).toBe(String(expectedExpiresAt));

    const settleRes = (await redisClient.evalsha(
      settleSha,
      4,
      RedisKeys.hold(holdId),
      RedisKeys.teamBalance(teamId),
      RedisKeys.keySpend(vkeyId),
      RedisKeys.holdsExpiring(),
      "40000",
      teamId,
      vkeyId,
      holdId,
    )) as [number, string, string, string, string];
    expect(settleRes).toEqual([1, "OK", "460000", "60000", "0"]);

    expect(await redisClient.zscore(RedisKeys.holdsExpiring(), holdId)).toBeNull();
    expect(await redisClient.zcard(RedisKeys.holdsExpiring())).toBe(0);
    expect(mockRedis.getZSetSnapshot(RedisKeys.holdsExpiring())).toEqual({});
  });

  test("budget_release_expired.lua and ExpiredHoldReconciler refund expired holds once and skip non-expired holds", async () => {
    const t0 = Date.now();
    const bucket = Math.floor(t0 / 60_000);
    const initialBal = 1_000_000n;
    const directHoldId = "hold-exp-direct";
    const reconExpiredId = "hold-exp-reconciler";
    const reconActiveId = "hold-active-reconciler";

    mockRedis.setString(
      RedisKeys.vkey(keyHash),
      JSON.stringify({
        id: vkeyId,
        team_id: teamId,
        status: "active",
        spend_cap_micro: null,
        allowed_models: ["gpt-4o-mini"],
        rpm_limit: 100,
        tpm_limit: 100_000,
        pool_override_id: poolId,
        guardrail_config: { enabled: false },
        turn_guard_override: null,
        expires_at_ms: null,
      }),
    );
    mockRedis.setHash(RedisKeys.teamBalance(teamId), {
      available_micro: initialBal.toString(),
      reserved_micro: "0",
      version: "1",
    });

    const holdSha = (await redisClient.script("LOAD", HOLD_LUA)) as string;
    const releaseSha = (await redisClient.script("LOAD", RELEASE_EXPIRED_LUA)) as string;

    const placeHold = async (holdId: string, amountMicro: string, ttlSec: number) => {
      const res = (await redisClient.evalsha(
        holdSha,
        7,
        RedisKeys.vkey(keyHash),
        RedisKeys.teamBalance(teamId),
        RedisKeys.keySpend(vkeyId),
        RedisKeys.hold(holdId),
        RedisKeys.rateLimitRpm(vkeyId, bucket),
        RedisKeys.rateLimitTpm(vkeyId, bucket),
        RedisKeys.holdsExpiring(),
        "gpt-4o-mini",
        amountMicro,
        "10",
        String(t0),
        String(ttlSec),
        teamId,
        vkeyId,
        "120",
        holdId,
      )) as [number, string, string];
      expect(res[0]).toBe(1);
    };

    // 1. Direct budget_release_expired.lua check (non-expired -> expired -> double-release)
    await placeHold(directHoldId, "250000", 60);

    const notExpRes = (await redisClient.evalsha(
      releaseSha,
      4,
      RedisKeys.holdsExpiring(),
      RedisKeys.hold(directHoldId),
      RedisKeys.teamBalance(teamId),
      RedisKeys.keySpend(vkeyId),
      directHoldId,
      String(t0 + 59_999),
      teamId,
      vkeyId,
    )) as [number, string, string];
    expect(notExpRes[0]).toBe(0);
    expect(notExpRes[1]).toBe("NOT_EXPIRED");
    expect(BigInt(mockRedis.getHashSnapshot(RedisKeys.teamBalance(teamId)).available_micro!)).toBe(
      750_000n,
    );
    expect(BigInt(mockRedis.getHashSnapshot(RedisKeys.teamBalance(teamId)).reserved_micro!)).toBe(
      250_000n,
    );

    const releasedRes = (await redisClient.evalsha(
      releaseSha,
      4,
      RedisKeys.holdsExpiring(),
      RedisKeys.hold(directHoldId),
      RedisKeys.teamBalance(teamId),
      RedisKeys.keySpend(vkeyId),
      directHoldId,
      String(t0 + 60_000),
      teamId,
      vkeyId,
    )) as [number, string, string, string];
    expect(releasedRes).toEqual([1, "RELEASED", "250000", "1000000"]);
    expect(await redisClient.zscore(RedisKeys.holdsExpiring(), directHoldId)).toBeNull();
    expect(BigInt(mockRedis.getHashSnapshot(RedisKeys.teamBalance(teamId)).available_micro!)).toBe(
      initialBal,
    );
    expect(BigInt(mockRedis.getHashSnapshot(RedisKeys.teamBalance(teamId)).reserved_micro!)).toBe(
      0n,
    );
    expect(BigInt(mockRedis.getHashSnapshot(RedisKeys.keySpend(vkeyId)).reserved_micro!)).toBe(0n);

    const dupRelease = (await redisClient.evalsha(
      releaseSha,
      4,
      RedisKeys.holdsExpiring(),
      RedisKeys.hold(directHoldId),
      RedisKeys.teamBalance(teamId),
      RedisKeys.keySpend(vkeyId),
      directHoldId,
      String(t0 + 60_000),
      teamId,
      vkeyId,
    )) as [number, string, string];
    expect(dupRelease[0]).toBe(0);
    expect(dupRelease[1]).toBe("HOLD_NOT_FOUND");
    expect(BigInt(mockRedis.getHashSnapshot(RedisKeys.teamBalance(teamId)).available_micro!)).toBe(
      initialBal,
    );

    // 2. End-to-end ExpiredHoldReconciler using real createRedisExpiredHoldClient over MockRedisServer
    await placeHold(reconExpiredId, "180000", 10);
    await placeHold(reconActiveId, "120000", 300);

    const reconciler = new ExpiredHoldReconciler({
      redis: createRedisExpiredHoldClient(redisClient),
    });

    const summary1 = await reconciler.reconcileOnce(t0 + 15_000);
    expect(summary1).toEqual({
      scanned: 1,
      released: 1,
      staleCleaned: 0,
      notExpired: 0,
      errors: 0,
      totalRefundedMicro: 180_000n,
    });
    expect(await redisClient.zscore(RedisKeys.holdsExpiring(), reconExpiredId)).toBeNull();
    expect(await redisClient.zscore(RedisKeys.holdsExpiring(), reconActiveId)).toBe(
      String(t0 + 300_000),
    );
    expect(BigInt(mockRedis.getHashSnapshot(RedisKeys.teamBalance(teamId)).available_micro!)).toBe(
      880_000n,
    );
    expect(BigInt(mockRedis.getHashSnapshot(RedisKeys.teamBalance(teamId)).reserved_micro!)).toBe(
      120_000n,
    );
    expect(BigInt(mockRedis.getHashSnapshot(RedisKeys.keySpend(vkeyId)).reserved_micro!)).toBe(
      120_000n,
    );

    // Repeating reconcile at the same timestamp is a no-op
    const summary2 = await reconciler.reconcileOnce(t0 + 15_000);
    expect(summary2.scanned).toBe(0);
    expect(summary2.released).toBe(0);
    expect(summary2.totalRefundedMicro).toBe(0n);

    // Reconcile once the active hold expires -> everything drops back to zero reserved & full available
    const summary3 = await reconciler.reconcileOnce(t0 + 300_000);
    expect(summary3).toEqual({
      scanned: 1,
      released: 1,
      staleCleaned: 0,
      notExpired: 0,
      errors: 0,
      totalRefundedMicro: 120_000n,
    });
    expect(await redisClient.zcard(RedisKeys.holdsExpiring())).toBe(0);
    expect(BigInt(mockRedis.getHashSnapshot(RedisKeys.teamBalance(teamId)).available_micro!)).toBe(
      initialBal,
    );
    expect(BigInt(mockRedis.getHashSnapshot(RedisKeys.teamBalance(teamId)).reserved_micro!)).toBe(
      0n,
    );
    expect(BigInt(mockRedis.getHashSnapshot(RedisKeys.keySpend(vkeyId)).reserved_micro!)).toBe(0n);
  });

  test("budget_hold, budget_settle, and budget_release_expired enforce safe 53-bit integer bounds", async () => {
    const MAX_SAFE = "9007199254740991";
    const invalidInts = ["inf", "+inf", "nan", "9007199254740992"];
    const nowMs = 1_000;
    const bucket = Math.floor(nowMs / 60_000);

    mockRedis.setString(
      RedisKeys.vkey(keyHash),
      JSON.stringify({
        id: vkeyId,
        team_id: teamId,
        status: "active",
        spend_cap_micro: null,
        allowed_models: ["gpt-4o-mini"],
        rpm_limit: 100,
        tpm_limit: 100_000,
        pool_override_id: poolId,
        guardrail_config: { enabled: false },
        turn_guard_override: null,
        expires_at_ms: null,
      }),
    );
    mockRedis.setHash(RedisKeys.teamBalance(teamId), {
      available_micro: MAX_SAFE,
      reserved_micro: "0",
      version: "1",
    });

    const holdSha = (await redisClient.script("LOAD", HOLD_LUA)) as string;
    const settleSha = (await redisClient.script("LOAD", SETTLE_LUA)) as string;
    const releaseSha = (await redisClient.script("LOAD", RELEASE_EXPIRED_LUA)) as string;

    for (const bad of invalidInts) {
      const hRes = (await redisClient.evalsha(
        holdSha,
        7,
        RedisKeys.vkey(keyHash),
        RedisKeys.teamBalance(teamId),
        RedisKeys.keySpend(vkeyId),
        RedisKeys.hold(`hold-bad-${bad}`),
        RedisKeys.rateLimitRpm(vkeyId, bucket),
        RedisKeys.rateLimitTpm(vkeyId, bucket),
        RedisKeys.holdsExpiring(),
        "gpt-4o-mini",
        bad,
        "10",
        String(nowMs),
        "1",
        teamId,
        vkeyId,
        "120",
        `hold-bad-${bad}`,
      )) as [number, string, string];
      expect(hRes[0]).toBe(0);
      expect(hRes[1]).toBe("INVALID_ARGUMENT");

      const sRes = (await redisClient.evalsha(
        settleSha,
        4,
        RedisKeys.hold("hold-safe-missing"),
        RedisKeys.teamBalance(teamId),
        RedisKeys.keySpend(vkeyId),
        RedisKeys.holdsExpiring(),
        bad,
        teamId,
        vkeyId,
        "hold-safe-missing",
      )) as [number, string, string];
      expect(sRes[0]).toBe(0);
      expect(sRes[1]).toBe("INVALID_ARGUMENT");

      const rRes = (await redisClient.evalsha(
        releaseSha,
        4,
        RedisKeys.holdsExpiring(),
        RedisKeys.hold("hold-safe-missing"),
        RedisKeys.teamBalance(teamId),
        RedisKeys.keySpend(vkeyId),
        "hold-safe-missing",
        bad,
        teamId,
        vkeyId,
      )) as [number, string, string];
      expect(rRes[0]).toBe(0);
      expect(rRes[1]).toBe("INVALID_ARGUMENT");
    }

    // Valid MAX_SAFE_INT (2^53 - 1) hold + settle
    const maxHoldId = "hold-max-safe-settle";
    const okHold = (await redisClient.evalsha(
      holdSha,
      7,
      RedisKeys.vkey(keyHash),
      RedisKeys.teamBalance(teamId),
      RedisKeys.keySpend(vkeyId),
      RedisKeys.hold(maxHoldId),
      RedisKeys.rateLimitRpm(vkeyId, bucket),
      RedisKeys.rateLimitTpm(vkeyId, bucket),
      RedisKeys.holdsExpiring(),
      "gpt-4o-mini",
      MAX_SAFE,
      "1",
      String(nowMs),
      "1",
      teamId,
      vkeyId,
      "120",
      maxHoldId,
    )) as [number, string, string];
    expect(okHold).toEqual([1, "OK", "0"]);

    const okSettle = (await redisClient.evalsha(
      settleSha,
      4,
      RedisKeys.hold(maxHoldId),
      RedisKeys.teamBalance(teamId),
      RedisKeys.keySpend(vkeyId),
      RedisKeys.holdsExpiring(),
      MAX_SAFE,
      teamId,
      vkeyId,
      maxHoldId,
    )) as [number, string, string, string, string];
    expect(okSettle).toEqual([1, "OK", "0", "0", "0"]);
    expect(mockRedis.getHashSnapshot(RedisKeys.keySpend(vkeyId)).spent_micro).toBe(MAX_SAFE);

    // Valid MAX_SAFE_INT hold + release_expired with now_ms = MAX_SAFE_INT
    mockRedis.setHash(RedisKeys.teamBalance(teamId), {
      available_micro: MAX_SAFE,
      reserved_micro: "0",
      version: "1",
    });
    const maxRelId = "hold-max-safe-release";
    const okHold2 = (await redisClient.evalsha(
      holdSha,
      7,
      RedisKeys.vkey(keyHash),
      RedisKeys.teamBalance(teamId),
      RedisKeys.keySpend(vkeyId),
      RedisKeys.hold(maxRelId),
      RedisKeys.rateLimitRpm(vkeyId, bucket),
      RedisKeys.rateLimitTpm(vkeyId, bucket),
      RedisKeys.holdsExpiring(),
      "gpt-4o-mini",
      MAX_SAFE,
      "1",
      String(nowMs),
      "1",
      teamId,
      vkeyId,
      "120",
      maxRelId,
    )) as [number, string, string];
    expect(okHold2).toEqual([1, "OK", "0"]);

    const okRelease = (await redisClient.evalsha(
      releaseSha,
      4,
      RedisKeys.holdsExpiring(),
      RedisKeys.hold(maxRelId),
      RedisKeys.teamBalance(teamId),
      RedisKeys.keySpend(vkeyId),
      maxRelId,
      MAX_SAFE,
      teamId,
      vkeyId,
    )) as [number, string, string, string];
    expect(okRelease).toEqual([1, "RELEASED", MAX_SAFE, MAX_SAFE]);
    expect(await redisClient.zscore(RedisKeys.holdsExpiring(), maxRelId)).toBeNull();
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

  test("budget_credit.lua atomic top-up preserves active hold and delayed UsageStreamConsumer never clamps away the top-up", async () => {
    const nowMs = Date.now();
    const bucket = Math.floor(nowMs / 60_000);
    const holdId = "hold-inflight-topup-01";
    const initialAvail = 1_000_000n;
    const holdAmount = 400_000n;
    const topupDelta = 500_000n;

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
    mockRedis.setHash(RedisKeys.teamBalance(teamId), {
      available_micro: initialAvail.toString(),
      reserved_micro: "0",
      version: "1",
    });

    const holdSha = (await redisClient.script("LOAD", HOLD_LUA)) as string;
    const settleSha = (await redisClient.script("LOAD", SETTLE_LUA)) as string;
    const holdRes = (await redisClient.evalsha(
      holdSha,
      7,
      RedisKeys.vkey(keyHash),
      RedisKeys.teamBalance(teamId),
      RedisKeys.keySpend(vkeyId),
      RedisKeys.hold(holdId),
      RedisKeys.rateLimitRpm(vkeyId, bucket),
      RedisKeys.rateLimitTpm(vkeyId, bucket),
      RedisKeys.holdsExpiring(),
      "gpt-4o-mini",
      holdAmount.toString(),
      "100",
      String(nowMs),
      "300",
      teamId,
      vkeyId,
      "120",
      holdId,
    )) as [number, string, string];
    expect(holdRes).toEqual([1, "OK", "600000"]);

    const redisSync = new RedisSyncService(new IoRedisStore(mockRedis.url), TEST_ENC_KEY);
    try {
      await redisSync.creditTeamBalance(teamId, topupDelta, initialAvail + topupDelta);

      const duringHold = mockRedis.getHashSnapshot(RedisKeys.teamBalance(teamId));
      expect(duringHold.available_micro).toBe("1100000");
      expect(duringHold.reserved_micro).toBe("400000");
      expect(
        mockRedis.published.some(
          (p) =>
            p.channel === REDIS_CHANNELS.CONFIG_INVALIDATE &&
            (JSON.parse(p.message) as { event?: string; entity_id?: string }).event ===
              "balance_updated" &&
            (JSON.parse(p.message) as { entity_id?: string }).entity_id === teamId,
        ),
      ).toBe(true);

      // Settle the in-flight hold for 100_000n -> available becomes 1_400_000n, reserved 0
      const settleRes = (await redisClient.evalsha(
        settleSha,
        4,
        RedisKeys.hold(holdId),
        RedisKeys.teamBalance(teamId),
        RedisKeys.keySpend(vkeyId),
        RedisKeys.holdsExpiring(),
        "100000",
        teamId,
        vkeyId,
        holdId,
      )) as [number, string, string, string, string];
      expect(settleRes).toEqual([1, "OK", "1400000", "300000", "0"]);

      // Delayed UsageStreamConsumer with stale pre-top-up DB balance (900_000n) must NOT clamp down
      const usageRepo: UsageBillingRepository = {
        async recordUsageAndBill() {
          return {
            requestLogInserted: true,
            ledgerDuplicate: false,
            journalId: crypto.randomUUID(),
            teamBalanceMicro: 900_000n,
          };
        },
      };
      const consumer = new UsageStreamConsumer({
        redis: createRedisUsageStreamClient(redisClient),
        repo: usageRepo,
      });

      const baseFields = {
        request_id: crypto.randomUUID(),
        hold_id: holdId,
        team_id: teamId,
        virtual_key_id: vkeyId,
        pool_id: poolId,
        upstream_account_id: acctId,
        client_protocol: "openai_chat",
        upstream_protocol: "openai_chat",
        model_requested: "gpt-4o-mini",
        model_served: "gpt-4o-mini",
        status_code: "200",
        input_tokens: "100",
        cached_tokens: "0",
        output_tokens: "0",
        estimated_hold_micro: holdAmount.toString(),
        actual_cost_micro: "100000",
        latency_ms: "25",
        ttft_ms: "",
        turn_guard_triggered: "false",
        turn_guard_turns_before: "1",
        turn_guard_turns_after: "1",
        guardrail_action: "none",
        error_code: "",
        created_at_ms: String(nowMs),
      };

      const out1 = await consumer.processMessage({ id: "1-0", fields: baseFields });
      expect(out1.status).toBe("processed");
      expect(out1.holdSettleCode).toBe("HOLD_NOT_FOUND");
      const afterDelayed1 = mockRedis.getHashSnapshot(RedisKeys.teamBalance(teamId));
      expect(afterDelayed1.available_micro).toBe("1400000");
      expect(afterDelayed1.reserved_micro).toBe("0");

      // Pricing recompute delta (event=100_000n, recomputed=150_000n -> delta=-50_000n)
      // adjusts strictly by -50_000n and still does NOT clamp down to stale DB balance (850_000n)
      const deltaRepo: UsageBillingRepository = {
        async recordUsageAndBill() {
          return {
            requestLogInserted: true,
            ledgerDuplicate: false,
            journalId: crypto.randomUUID(),
            teamBalanceMicro: 850_000n,
          };
        },
        async getPricingForModel() {
          return {
            input: 1_500_000n,
            cachedInput: 500_000n,
            output: 2_000_000n,
          };
        },
      };
      const deltaConsumer = new UsageStreamConsumer({
        redis: createRedisUsageStreamClient(redisClient),
        repo: deltaRepo,
      });
      const out2 = await deltaConsumer.processMessage({
        id: "2-0",
        fields: {
          ...baseFields,
          request_id: crypto.randomUUID(),
          hold_id: "hold-already-settled-delta",
          input_tokens: "100000",
        },
      });
      expect(out2.status).toBe("processed");
      expect(out2.holdSettleCode).toBe("HOLD_NOT_FOUND");
      expect(out2.actualCostMicro).toBe(150_000n);
      const afterDelayed2 = mockRedis.getHashSnapshot(RedisKeys.teamBalance(teamId));
      expect(afterDelayed2.available_micro).toBe("1350000");
      expect(afterDelayed2.reserved_micro).toBe("0");
    } finally {
      await redisSync.quit();
    }
  });

  test("active virtual keys persist with TTL=-1, hydrateRedisCacheOnStartup preserves live balances, and disabled proxy forces account disabled with proxy_url=null", async () => {
    const authRepo = new InMemoryAuthRepo();
    const poolsRepo = new InMemoryPoolsRepo();
    const billingRepo = new InMemoryBillingRepo();
    const redisSync = new RedisSyncService(new IoRedisStore(mockRedis.url), TEST_ENC_KEY);

    try {
      const teamA = "11111111-1111-4111-8111-1111111111aa";
      const teamB = "11111111-1111-4111-8111-1111111111bb";
      const activeHash = sha256Hex("gw_live_persistent_active_key");
      const revokedHash = sha256Hex("gw_live_revoked_key_should_skip");

      await authRepo.createKey({
        teamId: teamA,
        createdBy: crypto.randomUUID(),
        name: "persistent-active",
        keyPrefix: "gw_live_pers",
        keyHash: activeHash,
        spendCapMicro: null,
        allowedModels: ["gpt-4o-mini"],
        rpmLimit: 120,
        tpmLimit: 100_000,
        poolOverrideId: null,
        guardrailConfig: {
          enabled: false,
          block_prompt_injection: false,
          redact_pii: false,
          blocked_patterns: [],
        },
        turnGuardOverride: null,
        expiresAt: null,
      });
      const revokedKey = await authRepo.createKey({
        teamId: teamA,
        createdBy: crypto.randomUUID(),
        name: "revoked-skip",
        keyPrefix: "gw_live_revo",
        keyHash: revokedHash,
        spendCapMicro: null,
        allowedModels: ["gpt-4o-mini"],
        rpmLimit: 120,
        tpmLimit: 100_000,
        poolOverrideId: null,
        guardrailConfig: {
          enabled: false,
          block_prompt_injection: false,
          redact_pii: false,
          blocked_patterns: [],
        },
        turnGuardOverride: null,
        expiresAt: null,
      });
      await authRepo.revokeKey(revokedKey.id, teamA);

      const disabledProxy = await poolsRepo.createProxy({
        name: "disabled-proxy",
        protocol: "http",
        host: "127.0.0.1",
        port: 8899,
        username: "px",
        passwordEncrypted: encryptSecret("pw", TEST_ENC_KEY),
        region: "us",
        status: "disabled",
      });
      const pool = await poolsRepo.createPool({
        name: "hydration-pool",
        description: null,
        routingStrategy: "priority_failover",
        stickyTtlSeconds: 3600,
        turnGuardPolicyId: null,
        status: "active",
      });
      const proxiedAcct = await poolsRepo.createAccount({
        poolId: pool.id,
        name: "acct-disabled-proxy",
        providerType: "openai",
        protocol: "openai_chat",
        baseUrl: "http://127.0.0.1:9001",
        apiKeyEncrypted: encryptSecret("sk-disabled-proxy", TEST_ENC_KEY),
        proxyId: disabledProxy.id,
        supportedModels: ["gpt-4o-mini"],
        modelAliases: {},
        pricingPer1mMicro: {},
        extraHeaders: {},
        pluginConfig: {},
        weight: 100,
        priority: 100,
        status: "active",
        lowBalanceThresholdMicro: null,
      });
      const healthyAcct = await poolsRepo.createAccount({
        poolId: pool.id,
        name: "acct-healthy",
        providerType: "openai",
        protocol: "openai_chat",
        baseUrl: "http://127.0.0.1:9002",
        apiKeyEncrypted: encryptSecret("sk-healthy", TEST_ENC_KEY),
        proxyId: null,
        supportedModels: ["gpt-4o-mini"],
        modelAliases: {},
        pricingPer1mMicro: {},
        extraHeaders: {},
        pluginConfig: {},
        weight: 100,
        priority: 50,
        status: "active",
        lowBalanceThresholdMicro: null,
      });

      billingRepo.balances.set(teamA, 2_500_000n);
      billingRepo.balances.set(teamB, 500_000n);
      // Pre-seed teamB live balance (with in-flight hold) that must NOT be overwritten
      mockRedis.setHash(RedisKeys.teamBalance(teamB), {
        available_micro: "750000",
        reserved_micro: "120000",
        version: "9",
      });

      const summary = await hydrateRedisCacheOnStartup({
        authRepo,
        poolsRepo,
        billingRepo,
        redisSync,
      });
      expect(summary).toEqual({
        vkeysHydrated: 1,
        poolsCount: 1,
        accountsCount: 2,
        balancesChecked: 2,
      });

      // Active virtual key persisted with NO TTL (TTL === -1); revoked key skipped
      expect(mockRedis.getStringSnapshot(RedisKeys.vkey(activeHash))).not.toBeNull();
      expect(await redisClient.ttl(RedisKeys.vkey(activeHash))).toBe(-1);
      expect(mockRedis.getStringSnapshot(RedisKeys.vkey(revokedHash))).toBeNull();

      // Missing teamA balance initialized; live teamB balance preserved untouched
      expect(mockRedis.getHashSnapshot(RedisKeys.teamBalance(teamA))).toEqual({
        available_micro: "2500000",
        reserved_micro: "0",
        version: "1",
      });
      expect(mockRedis.getHashSnapshot(RedisKeys.teamBalance(teamB))).toEqual({
        available_micro: "750000",
        reserved_micro: "120000",
        version: "9",
      });

      // Disabled assigned proxy forces account disabled with proxy_url: null
      const snapRaw = mockRedis.getStringSnapshot(RedisKeys.poolsSnapshot());
      expect(snapRaw).not.toBeNull();
      const snap = JSON.parse(snapRaw!) as {
        pools: Array<{
          accounts: Array<{ id: string; status: string; proxy_url: string | null }>;
        }>;
      };
      const accounts = snap.pools[0]!.accounts;
      const snapDisabled = accounts.find((a) => a.id === proxiedAcct.id)!;
      const snapHealthy = accounts.find((a) => a.id === healthyAcct.id)!;
      expect(snapDisabled.status).toBe("disabled");
      expect(snapDisabled.proxy_url).toBeNull();
      expect(snapHealthy.status).toBe("active");
      expect(snapHealthy.proxy_url).toBeNull();

      // Exactly 1 full_reload event published
      const reloads = mockRedis.published.filter(
        (p) =>
          p.channel === REDIS_CHANNELS.CONFIG_INVALIDATE &&
          (JSON.parse(p.message) as { event?: string }).event === "full_reload",
      );
      expect(reloads.length).toBe(1);
    } finally {
      await redisSync.quit();
    }
  });
});
