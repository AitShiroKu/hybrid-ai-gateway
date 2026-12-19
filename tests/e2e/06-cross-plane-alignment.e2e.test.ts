import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  calculateUsageCostMicro,
  RedisKeys,
  TurnGuardCompactRequestSchema,
  UsageStreamEventSchema,
} from "@gateway/shared-types";
import { createApp } from "../../apps/control-plane/src/index";
import { RedisSyncService } from "../../apps/control-plane/src/lib/redis-sync";
import { decryptAccountPluginConfig } from "../../apps/workers/src/plugin-runner";
import { xingchiPlugin } from "../../apps/workers/src/plugins/xingchi";
import { createProxiedFetch } from "../../apps/workers/src/proxy-agent";
import {
  UsageStreamConsumer,
  type RecordUsageInput,
  type UsageStreamRedisClient,
} from "../../apps/workers/src/usage-consumer";
import { startGatewayProcess, type GatewayProcessHandle } from "../mocks/gateway-process";
import {
  InMemoryAuthRepo,
  InMemoryBillingRepo,
  InMemoryPoolsRepo,
  makeTestControlPlaneConfig,
  TEST_ENC_KEY,
  TEST_INTERNAL_SECRET,
} from "../mocks/in-memory-repos";
import { MockOpenAiServer } from "../mocks/mock-openai";
import { MockRedisServer } from "../mocks/mock-redis";
import { MockXingchiServer } from "../mocks/mock-xingchi";

function sha256Hex(raw: string): string {
  return createHash("sha256").update(raw).digest("hex");
}

function normalizePathPattern(path: string): string {
  return path.replace(/\/:[^/]+/g, "/:param");
}

describe("E2E 06 — Cross-Plane Contract Alignment", () => {
  let mockRedis: MockRedisServer;
  let mockOpenAi: MockOpenAiServer;
  let mockXingchi: MockXingchiServer;
  let gateway: GatewayProcessHandle;
  let cpApp: ReturnType<typeof createApp>;
  let cpUrl: string;
  let poolsRepo: InMemoryPoolsRepo;

  beforeAll(async () => {
    mockRedis = new MockRedisServer();
    await mockRedis.start();
    mockOpenAi = new MockOpenAiServer({
      name: "openai-parity",
      expectedApiKey: "sk-parity",
      usageOverride: {
        promptTokens: 333,
        cachedTokens: 111,
        completionTokens: 77,
      },
    });
    mockXingchi = new MockXingchiServer({
      accounts: [
        {
          apiKey: "sk-xc-align",
          checkinToken: "tok-xc-align-secret",
          balanceMicro: 500_000n,
          checkinRewardMicro: 250_000n,
          checkedInToday: false,
        },
      ],
    });

    poolsRepo = new InMemoryPoolsRepo();
    const redisSync = new RedisSyncService(
      {
        set: async (k, v, ttl) => mockRedis.setString(k, v, ttl),
        del: async (k) => {
          mockRedis.kv.delete(k);
        },
        hset: async (k, fields) => mockRedis.setHash(k, fields),
        publish: async (ch, msg) => {
          mockRedis.publishEvent(ch, msg);
        },
        ping: async () => "PONG",
      },
      TEST_ENC_KEY,
    );

    cpApp = createApp({
      config: makeTestControlPlaneConfig({ internalServiceSecret: TEST_INTERNAL_SECRET }),
      authRepo: new InMemoryAuthRepo(),
      poolsRepo,
      billingRepo: new InMemoryBillingRepo(),
      redisSync,
    });
    cpApp.listen({ hostname: "127.0.0.1", port: 0 });
    cpUrl = `http://127.0.0.1:${cpApp.server!.port}`;

    gateway = await startGatewayProcess({
      redisUrl: mockRedis.url,
      controlPlaneUrl: cpUrl,
      internalServiceSecret: TEST_INTERNAL_SECRET,
    });
  });

  afterAll(async () => {
    await gateway?.stop();
    await cpApp?.stop();
    mockXingchi?.close();
    mockOpenAi?.close();
    await mockRedis?.close();
  });

  test("Rust TurnGuardPolicy::to_contract_json() shape satisfies strict TurnGuardCompactRequestSchema and live HTTP route", async () => {
    // Mirror exact Rust TurnGuardPolicy::to_contract_json() output from apps/gateway-rust/src/types.rs
    const rustSource = readFileSync(
      resolve(import.meta.dir, "../../apps/gateway-rust/src/types.rs"),
      "utf8",
    );
    expect(rustSource).toContain("pub fn to_contract_json(&self) -> Value");
    expect(rustSource).toContain("#[serde(default, skip_serializing)]");
    expect(rustSource).toContain("pub on_failure: TurnGuardOnFailure");

    const contractBody = {
      protocol: "openai_chat" as const,
      policy: {
        id: "60000000-0000-4000-8000-000000000001",
        name: "rust-policy",
        enabled: true,
        max_turns: 40,
        max_input_tokens: 120_000,
        strategy: "head_tail" as const,
        preserve_system_messages: true,
        preserve_tool_pairs: true,
        keep_head_turns: 2,
        keep_tail_turns: 16,
      },
      payload: {
        model: "gpt-4o-mini",
        messages: [{ role: "user", content: "hi" }],
      },
    };

    const parsed = TurnGuardCompactRequestSchema.safeParse(contractBody);
    expect(parsed.success).toBe(true);

    // Extra field like `on_failure` must be rejected by strict schema
    const withOnFailure = TurnGuardCompactRequestSchema.safeParse({
      ...contractBody,
      policy: { ...contractBody.policy, on_failure: "passthrough" },
    });
    expect(withOnFailure.success).toBe(false);

    const res = await fetch(`${cpUrl}/internal/turn-guard/compact`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Internal-Token": TEST_INTERNAL_SECRET,
        "X-Turn-Guard-On-Failure": "passthrough",
      },
      body: JSON.stringify(contractBody),
    });
    expect(res.status).toBe(200);
    const json = (await res.json()) as { compacted: boolean };
    expect(json.compacted).toBe(false);
  });

  test("control-plane checkin_token_encrypted decrypts seamlessly in workers and authenticates check-in at mock-xingchi", async () => {
    const regRes = await fetch(`${cpUrl}/api/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: "align-admin@example.com",
        password: "strong-password-123",
        name: "Align Admin",
      }),
    });
    expect(regRes.status).toBe(201);
    const { token } = (await regRes.json()) as { token: string };

    const poolRes = await fetch(`${cpUrl}/api/admin/pools`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ name: "align-pool" }),
    });
    expect(poolRes.status).toBe(201);
    const { pool } = (await poolRes.json()) as { pool: { id: string } };

    const acctRes = await fetch(`${cpUrl}/api/admin/accounts`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        pool_id: pool.id,
        name: "xc-align-account",
        provider_type: "relay",
        protocol: "openai_chat",
        base_url: mockXingchi.baseUrl,
        api_key: "sk-xc-align",
        plugin_config: {
          plugin: "xingchi",
          checkin_base_url: mockXingchi.baseUrl,
          checkin_token: "tok-xc-align-secret",
        },
      }),
    });
    expect(acctRes.status).toBe(201);
    const { account } = (await acctRes.json()) as {
      account: { id: string; api_key_masked: string; plugin_config: Record<string, unknown> };
    };
    // Response MUST mask secrets
    expect(account.api_key_masked).not.toBe("sk-xc-align");
    expect(account.plugin_config.checkin_token).toBeUndefined();
    expect(account.plugin_config.has_checkin_token).toBe(true);

    // Stored DB record holds AES-256-GCM ciphertext
    const stored = await poolsRepo.findAccountById(account.id);
    expect(typeof stored?.pluginConfig.checkin_token_encrypted).toBe("string");
    expect(String(stored?.pluginConfig.checkin_token_encrypted).startsWith("enc:v1:")).toBe(true);

    // Workers decryptAccountPluginConfig round-trips straight into xingchiPlugin.checkIn
    const decryptedCfg = decryptAccountPluginConfig(stored?.pluginConfig, TEST_ENC_KEY);
    expect(decryptedCfg.checkin_token).toBe("tok-xc-align-secret");
    expect(decryptedCfg.checkin_token_encrypted).toBeUndefined();

    const proxied = createProxiedFetch(null);
    const checkIn = await xingchiPlugin.checkIn(
      {
        id: account.id,
        name: stored!.name,
        providerType: stored!.providerType,
        protocol: stored!.protocol,
        baseUrl: stored!.baseUrl,
        apiKey: "sk-xc-align",
        proxyUrl: null,
        pluginConfig: decryptedCfg,
        balanceMicro: null,
        lowBalanceThresholdMicro: null,
        status: "active",
      },
      {
        proxiedFetch: proxied.fetch,
        proxyAgent: null,
        proxyUrlSanitized: null,
        now: () => Date.now(),
        logger: { debug() {}, info() {}, warn() {}, error() {} },
      },
    );
    expect(checkIn.ok).toBe(true);
    expect(checkIn.checkedIn).toBe(true);
    expect(checkIn.balanceMicro).toBe(750_000n);
  });

  test("gateway-rust emitted UsageStreamEvent matches UsageStreamEventSchema and yields exact BigInt cost parity in workers UsageStreamConsumer", async () => {
    const teamId = "60000000-0000-4000-8000-000000000010";
    const vkeyId = "60000000-0000-4000-8000-000000000011";
    const poolId = "60000000-0000-4000-8000-000000000012";
    const acctId = "60000000-0000-4000-8000-000000000013";
    const rawVkey = "gw_live_parity_key_0006";
    const pricing = { input: 2_500_000, cached_input: 1_250_000, output: 10_000_000 };

    mockRedis.reset();
    mockRedis.setString(
      RedisKeys.vkey(sha256Hex(rawVkey)),
      JSON.stringify({
        id: vkeyId,
        team_id: teamId,
        status: "active",
        spend_cap_micro: null,
        allowed_models: ["gpt-4o-mini"],
        rpm_limit: 100,
        tpm_limit: 500_000,
        pool_override_id: poolId,
        guardrail_config: { enabled: false },
        turn_guard_override: null,
        expires_at_ms: null,
      }),
    );
    mockRedis.setHash(RedisKeys.teamBalance(teamId), {
      available_micro: "10000000",
      reserved_micro: "0",
      version: "1",
    });
    mockRedis.setString(
      RedisKeys.poolsSnapshot(),
      JSON.stringify({
        version: 9,
        generated_at_ms: Date.now(),
        pools: [
          {
            id: poolId,
            name: "parity-pool",
            routing_strategy: "priority_failover",
            sticky_ttl_seconds: 3600,
            turn_guard_policy: null,
            accounts: [
              {
                id: acctId,
                name: "openai-parity",
                provider_type: "openai",
                protocol: "openai_chat",
                base_url: mockOpenAi.baseUrl,
                api_key: "sk-parity",
                proxy_url: null,
                supported_models: ["gpt-4o-mini"],
                model_aliases: {},
                pricing_per_1m_micro: { "gpt-4o-mini": pricing },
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
      "gateway:config:invalidate",
      JSON.stringify({ event: "full_reload", version: 9, ts_ms: Date.now() }),
    );
    await Bun.sleep(100);

    const res = await fetch(`${gateway.baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${rawVkey}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "gpt-4o-mini",
        max_tokens: 100,
        messages: [{ role: "user", content: "parity check" }],
      }),
    });
    expect(res.status).toBe(200);
    await Bun.sleep(80);

    const stream = mockRedis.getStreamEntries("gateway:usage:events");
    expect(stream.length).toBe(1);
    const entry = stream[0]!;
    const validated = UsageStreamEventSchema.safeParse(entry.fields);
    expect(validated.success).toBe(true);

    // Verify exact Rust vs TS BigInt cost math parity
    const expectedTsCost = calculateUsageCostMicro(
      { inputTokens: 333n, cachedTokens: 111n, outputTokens: 77n },
      {
        input: BigInt(pricing.input),
        cachedInput: BigInt(pricing.cached_input),
        output: BigInt(pricing.output),
      },
    );
    expect(BigInt(entry.fields.actual_cost_micro!)).toBe(expectedTsCost);

    // Feed real gateway-rust stream entry into workers UsageStreamConsumer
    let recorded: RecordUsageInput | null = null;
    const acked: string[] = [];
    const fakeRedisClient: UsageStreamRedisClient = {
      async ensureGroup() {},
      async readGroup() {
        return [{ id: entry.id, fields: entry.fields }];
      },
      async claimStalePending() {
        return [];
      },
      async ack(_s, _g, id) {
        acked.push(id);
      },
      async settleHold() {
        return { ok: true, code: "OK" };
      },
      async syncTeamBalance() {},
    };
    const consumer = new UsageStreamConsumer({
      redis: fakeRedisClient,
      repo: {
        async getPricingForModel() {
          return {
            input: BigInt(pricing.input),
            cachedInput: BigInt(pricing.cached_input),
            output: BigInt(pricing.output),
          };
        },
        async recordUsageAndBill(input) {
          recorded = input;
          return {
            requestLogInserted: true,
            ledgerDuplicate: false,
            journalId: crypto.randomUUID(),
            teamBalanceMicro: 10_000_000n - input.actualCostMicro,
          };
        },
      },
    });
    const outcomes = await consumer.processBatch();
    expect(outcomes.length).toBe(1);
    expect(outcomes[0]!.status).toBe("processed");
    expect(recorded!.actualCostMicro).toBe(expectedTsCost);
    expect(acked).toEqual([entry.id]);
  });

  test("every REST endpoint consumed by web-dashboard api.ts is registered on control-plane createApp", () => {
    const apiTs = readFileSync(
      resolve(import.meta.dir, "../../apps/web-dashboard/src/lib/api.ts"),
      "utf8",
    );

    const registered = new Set(
      cpApp.routes.map((r) => `${r.method.toUpperCase()} ${normalizePathPattern(r.path)}`),
    );

    // Every request(...) call in web-dashboard/src/lib/api.ts
    const expectedDashboardEndpoints: Array<[string, string]> = [
      ["GET", "/health"],
      ["POST", "/api/auth/register"],
      ["POST", "/api/auth/login"],
      ["GET", "/api/auth/me"],
      ["GET", "/api/keys"],
      ["POST", "/api/keys"],
      ["PATCH", "/api/keys/:param"],
      ["DELETE", "/api/keys/:param"],
      ["GET", "/api/billing/balance"],
      ["GET", "/api/billing/ledger"],
      ["GET", "/api/billing/orders"],
      ["POST", "/api/billing/topup/stripe"],
      ["POST", "/api/billing/topup/promptpay"],
      ["POST", "/api/billing/topup/promptpay/:param/verify-slip"],
      ["GET", "/api/client-sync/config"],
      ["POST", "/api/client-sync/generate"],
      ["GET", "/api/logs"],
      ["GET", "/api/analytics/summary"],
      ["GET", "/api/admin/pools"],
      ["POST", "/api/admin/pools"],
      ["PATCH", "/api/admin/pools/:param"],
      ["DELETE", "/api/admin/pools/:param"],
      ["GET", "/api/admin/accounts"],
      ["POST", "/api/admin/accounts"],
      ["PATCH", "/api/admin/accounts/:param"],
      ["DELETE", "/api/admin/accounts/:param"],
      ["POST", "/api/admin/accounts/:param/checkin"],
      ["GET", "/api/admin/proxies"],
      ["POST", "/api/admin/proxies"],
      ["PATCH", "/api/admin/proxies/:param"],
      ["DELETE", "/api/admin/proxies/:param"],
      ["GET", "/api/admin/turn-guard-policies"],
      ["POST", "/api/admin/turn-guard-policies"],
      ["PATCH", "/api/admin/turn-guard-policies/:param"],
      ["DELETE", "/api/admin/turn-guard-policies/:param"],
    ];

    // Cross-check that every literal `/api/...` path appearing in api.ts is covered
    const literals = [...apiTs.matchAll(/["'`](\/api\/[a-z0-9\-/${}()_]+)["'`]/gi)].map(
      (m) => m[1]!,
    );
    expect(literals.length).toBeGreaterThanOrEqual(20);

    for (const [method, path] of expectedDashboardEndpoints) {
      expect(registered.has(`${method} ${path}`)).toBe(true);
    }

    // Confirm every literal `/api/...` base path in api.ts matches at least one registered route path
    const registeredPaths = new Set(
      cpApp.routes.map((r) => normalizePathPattern(r.path)),
    );
    for (const raw of literals) {
      const normalized = raw
        .replace(/\$\{[^}]+\}/g, ":param")
        .replace(/\?.*$/, "");
      if (normalized.endsWith(":param") && !normalized.includes("/verify-slip") && !normalized.includes("/checkin")) {
        // Query string suffix like `/api/logs${buildQuery(...)}`
        const stripped = normalized.replace(/:param$/, "");
        if (registeredPaths.has(stripped)) continue;
      }
      expect(registeredPaths.has(normalized)).toBe(true);
    }
  });
});
