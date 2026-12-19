import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import Redis from "ioredis";
import { REDIS_CHANNELS, RedisKeys, type AccountAvailability } from "@gateway/shared-types";
import { encryptSecret } from "@gateway/db";
import {
  createRedisAvailabilityPublisher,
  PluginRunner,
  type AccountRepository,
  type AccountStatePatch,
} from "../../apps/workers/src/plugin-runner";
import type { PluginAccountRecord } from "../../apps/workers/src/plugins/types";
import { startGatewayProcess, type GatewayProcessHandle } from "../mocks/gateway-process";
import { TEST_ENC_KEY, TEST_INTERNAL_SECRET } from "../mocks/in-memory-repos";
import { MockHttpProxy } from "../mocks/mock-http-proxy";
import { MockOpenAiServer } from "../mocks/mock-openai";
import { MockRedisServer } from "../mocks/mock-redis";
import { MockXingchiServer } from "../mocks/mock-xingchi";

function sha256Hex(raw: string): string {
  return createHash("sha256").update(raw).digest("hex");
}

describe("E2E 05 — Per-Account Proxy Isolation (Workers + Live gateway-rust) & Balance Toggling", () => {
  let proxyA: MockHttpProxy;
  let proxyB: MockHttpProxy;
  let mockXingchi: MockXingchiServer;
  let mockOpenAi: MockOpenAiServer;
  let mockRedis: MockRedisServer;
  let redisClient: Redis;
  let gateway: GatewayProcessHandle;

  const accountAId = "50000000-0000-4000-8000-00000000000a";
  const accountBId = "50000000-0000-4000-8000-00000000000b";
  const teamId = "50000000-0000-4000-8000-000000000099";
  const poolAId = "50000000-0000-4000-8000-0000000000a1";
  const poolBId = "50000000-0000-4000-8000-0000000000b1";
  const vkeyAId = "50000000-0000-4000-8000-0000000000a2";
  const vkeyBId = "50000000-0000-4000-8000-0000000000b2";
  const rawVkeyA = "gw_live_proxy_iso_a_0001";
  const rawVkeyB = "gw_live_proxy_iso_b_0002";

  const apiKeyA = "sk-acct-a-isolated";
  const apiKeyB = "sk-acct-b-isolated";
  const checkinTokenA = "checkin-token-alpha-secret";
  const checkinTokenB = "checkin-token-beta-secret";

  beforeAll(async () => {
    proxyA = new MockHttpProxy({
      name: "proxy-A",
      expectedAuth: { username: "userA", password: "passA" },
    });
    proxyB = new MockHttpProxy({
      name: "proxy-B",
      expectedAuth: { username: "userB", password: "passB" },
    });
    await proxyA.start();
    await proxyB.start();

    mockXingchi = new MockXingchiServer({
      maxTurns: 100,
      accounts: [
        {
          apiKey: apiKeyA,
          checkinToken: checkinTokenA,
          balanceMicro: 100_000n, // Below 500_000n threshold
          checkinRewardMicro: 1_000_000n, // Check-in pushes balance to 1_100_000n
          checkedInToday: true, // Cycle 1 observes low_balance first
        },
        {
          apiKey: apiKeyB,
          checkinToken: checkinTokenB,
          balanceMicro: 3_000_000n, // Healthy
          checkinRewardMicro: 500_000n,
          checkedInToday: false,
        },
      ],
    });

    mockOpenAi = new MockOpenAiServer({ name: "openai-proxied" });
    mockRedis = new MockRedisServer();
    await mockRedis.start();
    redisClient = new Redis(mockRedis.url, { maxRetriesPerRequest: 2 });

    gateway = await startGatewayProcess({
      redisUrl: mockRedis.url,
      controlPlaneUrl: "http://127.0.0.1:59997",
      internalServiceSecret: TEST_INTERNAL_SECRET,
    });
  });

  afterAll(async () => {
    await gateway?.stop();
    redisClient?.disconnect();
    mockOpenAi?.close();
    mockXingchi?.close();
    await proxyA?.close();
    await proxyB?.close();
    await mockRedis?.close();
  });

  test("Workers PluginRunner isolates Account A -> Proxy A and Account B -> Proxy B, toggles low_balance -> active, and publishes invalidate events", async () => {
    proxyA.reset();
    proxyB.reset();
    mockRedis.reset();

    const accounts: PluginAccountRecord[] = [
      {
        id: accountAId,
        name: "xingchi-A",
        providerType: "relay",
        protocol: "openai_chat",
        baseUrl: mockXingchi.baseUrl,
        apiKey: apiKeyA,
        proxyUrl: proxyA.authenticatedUrl("userA", "passA"),
        pluginConfig: {
          plugin: "xingchi",
          checkin_base_url: mockXingchi.baseUrl,
          checkin_token_encrypted: encryptSecret(checkinTokenA, TEST_ENC_KEY),
          jitter_min_ms: 0,
          jitter_max_ms: 0,
        },
        balanceMicro: 100_000n,
        lowBalanceThresholdMicro: 500_000n,
        status: "active",
      },
      {
        id: accountBId,
        name: "xingchi-B",
        providerType: "relay",
        protocol: "openai_chat",
        baseUrl: mockXingchi.baseUrl,
        apiKey: apiKeyB,
        proxyUrl: proxyB.authenticatedUrl("userB", "passB"),
        pluginConfig: {
          plugin: "xingchi",
          checkin_base_url: mockXingchi.baseUrl,
          checkin_token_encrypted: encryptSecret(checkinTokenB, TEST_ENC_KEY),
          jitter_min_ms: 0,
          jitter_max_ms: 0,
        },
        balanceMicro: 3_000_000n,
        lowBalanceThresholdMicro: 500_000n,
        status: "active",
      },
    ];

    // Decrypt plugin_config.checkin_token_encrypted just like createPostgresAccountRepository
    const { decryptAccountPluginConfig } = await import(
      "../../apps/workers/src/plugin-runner"
    );
    for (const acc of accounts) {
      acc.pluginConfig = decryptAccountPluginConfig(acc.pluginConfig, TEST_ENC_KEY);
    }

    const repo: AccountRepository = {
      async listAccounts() {
        return accounts.map((a) => ({ ...a }));
      },
      async updateAccountState(id: string, patch: AccountStatePatch) {
        const target = accounts.find((a) => a.id === id);
        if (!target) return;
        if (patch.balanceMicro !== undefined) target.balanceMicro = patch.balanceMicro;
        if (patch.status !== undefined) target.status = patch.status;
      },
    };

    const runner = new PluginRunner({
      repo,
      publisher: createRedisAvailabilityPublisher(redisClient),
      defaultJitterMinMs: 0,
      defaultJitterMaxMs: 0,
    });

    // Cycle 1: Account A is already checked in with balance 100_000n (< 500_000n) -> low_balance
    const outcomes1 = await runner.runOnce();
    expect(outcomes1.length).toBe(2);
    const outA1 = outcomes1.find((o) => o.accountId === accountAId)!;
    const outB1 = outcomes1.find((o) => o.accountId === accountBId)!;
    expect(outA1.nextStatus).toBe("low_balance");
    expect(outB1.nextStatus).toBe("active");

    const availA1 = JSON.parse(
      mockRedis.getStringSnapshot(RedisKeys.accountAvailability(accountAId))!,
    ) as AccountAvailability;
    expect(availA1.status).toBe("low_balance");
    expect(availA1.balance_micro).toBe(100_000);

    // Confirm account_availability Pub/Sub events were published
    const pubEvents1 = mockRedis.published.filter(
      (p) => p.channel === REDIS_CHANNELS.CONFIG_INVALIDATE,
    );
    expect(
      pubEvents1.some((e) => {
        const parsed = JSON.parse(e.message) as { event: string; entity_id: string };
        return parsed.event === "account_availability" && parsed.entity_id === accountAId;
      }),
    ).toBe(true);

    // Cycle 2: Reset daily check-in for Account A -> reward +1_000_000n recovers to active
    mockXingchi.resetCheckin(checkinTokenA);
    const outcomes2 = await runner.runOnce();
    const outA2 = outcomes2.find((o) => o.accountId === accountAId)!;
    expect(outA2.checkedIn).toBe(true);
    expect(outA2.previousStatus).toBe("low_balance");
    expect(outA2.nextStatus).toBe("active");
    expect(outA2.balanceMicro).toBe(1_100_000n);

    const availA2 = JSON.parse(
      mockRedis.getStringSnapshot(RedisKeys.accountAvailability(accountAId))!,
    ) as AccountAvailability;
    expect(availA2.status).toBe("active");
    expect(availA2.balance_micro).toBe(1_100_000);

    // Strict Proxy Isolation assertions (ZERO cross-leakage!)
    expect(proxyA.records.length).toBeGreaterThanOrEqual(6);
    expect(proxyB.records.length).toBeGreaterThanOrEqual(6);

    for (const r of proxyA.records) {
      expect(r.proxyAuthValid).toBe(true);
      expect(r.authorization).not.toContain(checkinTokenB);
      expect(r.authorization).not.toContain(apiKeyB);
      expect(
        r.authorization === `Bearer ${checkinTokenA}` ||
          r.authorization === `Bearer ${apiKeyA}`,
      ).toBe(true);
    }
    for (const r of proxyB.records) {
      expect(r.proxyAuthValid).toBe(true);
      expect(r.authorization).not.toContain(checkinTokenA);
      expect(r.authorization).not.toContain(apiKeyA);
      expect(
        r.authorization === `Bearer ${checkinTokenB}` ||
          r.authorization === `Bearer ${apiKeyB}`,
      ).toBe(true);
    }
  });

  test("Rust gateway-rust routes Pool A exclusively through Proxy A and Pool B exclusively through Proxy B", async () => {
    proxyA.reset();
    proxyB.reset();
    mockOpenAi.reset();
    mockRedis.reset();

    mockRedis.setHash(RedisKeys.teamBalance(teamId), {
      available_micro: "50000000",
      reserved_micro: "0",
      version: "1",
    });

    const baseVkey = {
      team_id: teamId,
      status: "active",
      spend_cap_micro: null,
      allowed_models: ["gpt-4o-mini"],
      rpm_limit: 200,
      tpm_limit: 1_000_000,
      guardrail_config: { enabled: false },
      turn_guard_override: null,
      expires_at_ms: null,
    };
    mockRedis.setString(
      RedisKeys.vkey(sha256Hex(rawVkeyA)),
      JSON.stringify({ ...baseVkey, id: vkeyAId, pool_override_id: poolAId }),
    );
    mockRedis.setString(
      RedisKeys.vkey(sha256Hex(rawVkeyB)),
      JSON.stringify({ ...baseVkey, id: vkeyBId, pool_override_id: poolBId }),
    );
    mockRedis.setString(
      RedisKeys.poolsSnapshot(),
      JSON.stringify({
        version: 42,
        generated_at_ms: Date.now(),
        pools: [
          {
            id: poolAId,
            name: "pool-A",
            routing_strategy: "priority_failover",
            sticky_ttl_seconds: 3600,
            turn_guard_policy: null,
            accounts: [
              {
                id: accountAId,
                name: "openai-A",
                provider_type: "openai",
                protocol: "openai_chat",
                base_url: mockOpenAi.baseUrl,
                api_key: apiKeyA,
                proxy_url: proxyA.authenticatedUrl("userA", "passA"),
                supported_models: ["gpt-4o-mini"],
                model_aliases: {},
                pricing_per_1m_micro: {
                  "gpt-4o-mini": { input: 1_000_000, cached_input: 500_000, output: 1_000_000 },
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
          {
            id: poolBId,
            name: "pool-B",
            routing_strategy: "priority_failover",
            sticky_ttl_seconds: 3600,
            turn_guard_policy: null,
            accounts: [
              {
                id: accountBId,
                name: "openai-B",
                provider_type: "openai",
                protocol: "openai_chat",
                base_url: mockOpenAi.baseUrl,
                api_key: apiKeyB,
                proxy_url: proxyB.authenticatedUrl("userB", "passB"),
                supported_models: ["gpt-4o-mini"],
                model_aliases: {},
                pricing_per_1m_micro: {
                  "gpt-4o-mini": { input: 1_000_000, cached_input: 500_000, output: 1_000_000 },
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

    mockRedis.publishEvent(
      REDIS_CHANNELS.CONFIG_INVALIDATE,
      JSON.stringify({ event: "full_reload", version: 42, ts_ms: Date.now() }),
    );
    await Bun.sleep(100);

    const [resA1, resB1, resA2, resB2] = await Promise.all([
      fetch(`${gateway.baseUrl}/v1/chat/completions`, {
        method: "POST",
        headers: { Authorization: `Bearer ${rawVkeyA}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model: "gpt-4o-mini", max_tokens: 32, messages: [{ role: "user", content: "A1" }] }),
      }),
      fetch(`${gateway.baseUrl}/v1/chat/completions`, {
        method: "POST",
        headers: { Authorization: `Bearer ${rawVkeyB}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model: "gpt-4o-mini", max_tokens: 32, messages: [{ role: "user", content: "B1" }] }),
      }),
      fetch(`${gateway.baseUrl}/v1/chat/completions`, {
        method: "POST",
        headers: { Authorization: `Bearer ${rawVkeyA}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model: "gpt-4o-mini", max_tokens: 32, messages: [{ role: "user", content: "A2" }] }),
      }),
      fetch(`${gateway.baseUrl}/v1/chat/completions`, {
        method: "POST",
        headers: { Authorization: `Bearer ${rawVkeyB}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model: "gpt-4o-mini", max_tokens: 32, messages: [{ role: "user", content: "B2" }] }),
      }),
    ]);

    expect(resA1.status).toBe(200);
    expect(resB1.status).toBe(200);
    expect(resA2.status).toBe(200);
    expect(resB2.status).toBe(200);

    expect(proxyA.records.length).toBe(2);
    expect(proxyB.records.length).toBe(2);

    for (const r of proxyA.records) {
      expect(r.proxyAuthValid).toBe(true);
      expect(r.authorization).toBe(`Bearer ${apiKeyA}`);
      expect(r.path).toBe("/v1/chat/completions");
    }
    for (const r of proxyB.records) {
      expect(r.proxyAuthValid).toBe(true);
      expect(r.authorization).toBe(`Bearer ${apiKeyB}`);
      expect(r.path).toBe("/v1/chat/completions");
    }
  });
});
