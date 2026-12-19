import { describe, expect, it } from "bun:test";
import { decryptSecret } from "@gateway/db";
import {
  signAuthJwt,
} from "../../lib/auth-guard";
import {
  RedisSyncService,
  type RedisStore,
  type SnapshotSourceData,
} from "../../lib/redis-sync";
import {
  computeAnalyticsSummary,
  type LogsFilter,
  type PoolRecord,
  type PoolsRepository,
  type ProxyRecord,
  type RequestLogRecord,
  type TurnGuardPolicyRecord,
  type UpstreamAccountRecord,
} from "./repository";
import { createPoolsRoutes } from "./routes";

const JWT_SECRET = "test-jwt-secret-with-at-least-32-characters!!";
const ENC_KEY = "abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789";

function createMockRedis() {
  const kv = new Map<string, string>();
  const events: Array<{ channel: string; payload: Record<string, unknown> }> = [];
  let seq = 0;
  const store: RedisStore = {
    async set(key, value) {
      kv.set(key, value);
    },
    async del(key) {
      kv.delete(key);
    },
    async hset() {},
    async publish(channel, message) {
      events.push({ channel, payload: JSON.parse(message) });
    },
    async incr() {
      seq += 1;
      return seq;
    },
    async ping() {
      return "PONG";
    },
  };
  return { store, kv, events };
}

class InMemoryPoolsRepo implements PoolsRepository {
  pools = new Map<string, PoolRecord>();
  accounts = new Map<string, UpstreamAccountRecord>();
  proxies = new Map<string, ProxyRecord>();
  policies = new Map<string, TurnGuardPolicyRecord>();
  logs: RequestLogRecord[] = [];

  async listPools() {
    return [...this.pools.values()];
  }
  async findPoolById(id: string) {
    return this.pools.get(id) ?? null;
  }
  async createPool(input: Parameters<PoolsRepository["createPool"]>[0]) {
    const now = new Date();
    const row: PoolRecord = {
      id: crypto.randomUUID(),
      ...input,
      metadata: {},
      createdAt: now,
      updatedAt: now,
    };
    this.pools.set(row.id, row);
    return row;
  }
  async updatePool(
    id: string,
    patch: Parameters<PoolsRepository["updatePool"]>[1],
  ) {
    const existing = this.pools.get(id);
    if (!existing) return null;
    const updated = { ...existing, ...patch, updatedAt: new Date() };
    this.pools.set(id, updated);
    return updated;
  }
  async deletePool(id: string) {
    return this.pools.delete(id);
  }

  async listAccounts() {
    return [...this.accounts.values()];
  }
  async findAccountById(id: string) {
    return this.accounts.get(id) ?? null;
  }
  async createAccount(input: Parameters<PoolsRepository["createAccount"]>[0]) {
    const now = new Date();
    const row: UpstreamAccountRecord = {
      id: crypto.randomUUID(),
      ...input,
      balanceMicro: null,
      circuitOpenUntil: null,
      lastCheckinAt: null,
      lastError: null,
      createdAt: now,
      updatedAt: now,
    };
    this.accounts.set(row.id, row);
    return row;
  }
  async updateAccount(
    id: string,
    patch: Parameters<PoolsRepository["updateAccount"]>[1],
  ) {
    const existing = this.accounts.get(id);
    if (!existing) return null;
    const updated = { ...existing, ...patch, updatedAt: new Date() };
    this.accounts.set(id, updated);
    return updated;
  }
  async deleteAccount(id: string) {
    return this.accounts.delete(id);
  }

  async listProxies() {
    return [...this.proxies.values()];
  }
  async findProxyById(id: string) {
    return this.proxies.get(id) ?? null;
  }
  async createProxy(input: Parameters<PoolsRepository["createProxy"]>[0]) {
    const now = new Date();
    const row: ProxyRecord = {
      id: crypto.randomUUID(),
      ...input,
      lastCheckedAt: null,
      latencyMs: null,
      metadata: {},
      createdAt: now,
      updatedAt: now,
    };
    this.proxies.set(row.id, row);
    return row;
  }
  async updateProxy(
    id: string,
    patch: Parameters<PoolsRepository["updateProxy"]>[1],
  ) {
    const existing = this.proxies.get(id);
    if (!existing) return null;
    const updated = { ...existing, ...patch, updatedAt: new Date() };
    this.proxies.set(id, updated);
    return updated;
  }
  async deleteProxy(id: string) {
    return this.proxies.delete(id);
  }

  async listTurnGuardPolicies() {
    return [...this.policies.values()];
  }
  async findTurnGuardPolicyById(id: string) {
    return this.policies.get(id) ?? null;
  }
  async createTurnGuardPolicy(
    input: Parameters<PoolsRepository["createTurnGuardPolicy"]>[0],
  ) {
    const now = new Date();
    const row: TurnGuardPolicyRecord = {
      id: crypto.randomUUID(),
      ...input,
      createdAt: now,
      updatedAt: now,
    };
    this.policies.set(row.id, row);
    return row;
  }
  async updateTurnGuardPolicy(
    id: string,
    patch: Parameters<PoolsRepository["updateTurnGuardPolicy"]>[1],
  ) {
    const existing = this.policies.get(id);
    if (!existing) return null;
    const updated = { ...existing, ...patch, updatedAt: new Date() };
    this.policies.set(id, updated);
    return updated;
  }
  async deleteTurnGuardPolicy(id: string) {
    return this.policies.delete(id);
  }

  async loadSnapshotData(): Promise<SnapshotSourceData> {
    return {
      pools: await this.listPools(),
      accounts: await this.listAccounts(),
      proxies: await this.listProxies(),
      turnGuardPolicies: await this.listTurnGuardPolicies(),
    };
  }

  async listRequestLogs(filter: LogsFilter) {
    const filtered = this.logs.filter((l) => {
      if (filter.teamId && l.teamId !== filter.teamId) return false;
      if (filter.model && l.modelRequested !== filter.model) return false;
      if (filter.statusCode !== undefined && l.statusCode !== filter.statusCode)
        return false;
      return true;
    });
    return {
      items: filtered.slice(filter.offset, filter.offset + filter.limit),
      total: filtered.length,
    };
  }

  async getAnalyticsSummary(window: "24h" | "7d" | "30d", teamId?: string) {
    const filtered = teamId
      ? this.logs.filter((l) => l.teamId === teamId)
      : this.logs;
    return computeAnalyticsSummary(window, filtered);
  }
}

describe("pools admin CRUD, secret masking & Redis snapshot", () => {
  it("rejects member role on /api/admin/* endpoints", async () => {
    const repo = new InMemoryPoolsRepo();
    const redis = createMockRedis();
    const app = createPoolsRoutes({
      repo,
      redisSync: new RedisSyncService(redis.store, ENC_KEY),
      jwtSecret: JWT_SECRET,
      secretEncryptionKey: ENC_KEY,
    });
    const memberToken = await signAuthJwt(
      {
        sub: crypto.randomUUID(),
        email: "m@example.com",
        name: "M",
        teamId: crypto.randomUUID(),
        role: "member",
      },
      JWT_SECRET,
    );

    const res = await app.handle(
      new Request("http://localhost/api/admin/pools", {
        headers: { authorization: `Bearer ${memberToken}` },
      }),
    );
    expect(res.status).toBe(403);
  });

  it("encrypts secrets at rest, masks in HTTP responses, publishes decrypted snapshot to private Redis, and emits invalidate events", async () => {
    const repo = new InMemoryPoolsRepo();
    const redis = createMockRedis();
    const app = createPoolsRoutes({
      repo,
      redisSync: new RedisSyncService(redis.store, ENC_KEY),
      jwtSecret: JWT_SECRET,
      secretEncryptionKey: ENC_KEY,
      accountProbe: async () => ({
        status: "active",
        balance_micro: 12_345_000n,
        latency_ms: 42,
        reason: null,
      }),
    });
    const adminToken = await signAuthJwt(
      {
        sub: crypto.randomUUID(),
        email: "admin@example.com",
        name: "Admin",
        teamId: crypto.randomUUID(),
        role: "admin",
      },
      JWT_SECRET,
    );
    const authHeaders = {
      authorization: `Bearer ${adminToken}`,
      "content-type": "application/json",
    };

    // 1. Create turn-guard policy
    const tgRes = await app.handle(
      new Request("http://localhost/api/admin/turn-guard-policies", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ name: "long-agent", max_turns: 30 }),
      }),
    );
    expect(tgRes.status).toBe(201);
    const tgJson = (await tgRes.json()) as { policy: { id: string } };

    // 2. Create proxy (password must be encrypted in DB and masked in HTTP response)
    const proxySecret = "super-proxy-p@ss:word!";
    const proxyRes = await app.handle(
      new Request("http://localhost/api/admin/proxies", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          name: "sg-socks",
          protocol: "socks5h",
          host: "10.0.0.5",
          port: 1080,
          username: "gwuser",
          password: proxySecret,
        }),
      }),
    );
    expect(proxyRes.status).toBe(201);
    const proxyRawText = await proxyRes.text();
    expect(proxyRawText).not.toContain(proxySecret);
    expect(proxyRawText).not.toContain("enc:v1:");
    const proxyJson = JSON.parse(proxyRawText) as {
      proxy: { id: string; has_password: boolean; password_masked: string };
    };
    expect(proxyJson.proxy.has_password).toBe(true);
    expect(proxyJson.proxy.password_masked).toBe("****");

    // 3. Create pool
    const poolRes = await app.handle(
      new Request("http://localhost/api/admin/pools", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          name: "openai-main",
          turn_guard_policy_id: tgJson.policy.id,
        }),
      }),
    );
    expect(poolRes.status).toBe(201);
    const poolJson = (await poolRes.json()) as { pool: { id: string } };

    // 4. Create account with real-looking secret + checkin_token
    const upstreamKey = "sk-proj-secretvalue9876543210";
    const checkinToken = "eyJ-checkin-secret-token-xyz";
    const accRes = await app.handle(
      new Request("http://localhost/api/admin/accounts", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          pool_id: poolJson.pool.id,
          name: "openai-1",
          provider_type: "openai",
          protocol: "openai_chat",
          base_url: "https://api.openai.com",
          api_key: upstreamKey,
          proxy_id: proxyJson.proxy.id,
          supported_models: ["gpt-4o"],
          pricing_per_1m_micro: {
            "gpt-4o": { input: 2_500_000, cached_input: 1_250_000, output: 10_000_000 },
          },
          plugin_config: { checkin_token: checkinToken },
        }),
      }),
    );
    expect(accRes.status).toBe(201);
    const accText = await accRes.text();
    expect(accText).not.toContain(upstreamKey);
    expect(accText).not.toContain(checkinToken);
    expect(accText).not.toContain("enc:v1:");
    const accJson = JSON.parse(accText) as {
      account: {
        id: string;
        api_key_masked: string;
        plugin_config: { has_checkin_token: boolean; checkin_token_masked: string };
      };
    };
    expect(accJson.account.api_key_masked).toBe("sk-p...3210");
    expect(accJson.account.plugin_config.has_checkin_token).toBe(true);
    expect(accJson.account.plugin_config.checkin_token_masked).toBe("eyJ-...-xyz");

    // Verify DB stores AES-256-GCM ciphertext
    const dbAcc = repo.accounts.get(accJson.account.id)!;
    expect(dbAcc.apiKeyEncrypted.startsWith("enc:v1:")).toBe(true);
    expect(decryptSecret(dbAcc.apiKeyEncrypted, ENC_KEY)).toBe(upstreamKey);

    // Verify Redis gw:pools:snapshot has decrypted runtime key + URL-encoded proxy URL
    const snapRaw = redis.kv.get("gw:pools:snapshot");
    expect(snapRaw).toBeDefined();
    const snap = JSON.parse(snapRaw!) as {
      pools: Array<{
        turn_guard_policy: { max_turns: number } | null;
        accounts: Array<{ api_key: string; proxy_url: string }>;
      }>;
    };
    expect(snap.pools).toHaveLength(1);
    expect(snap.pools[0]!.turn_guard_policy?.max_turns).toBe(30);
    expect(snap.pools[0]!.accounts[0]!.api_key).toBe(upstreamKey);
    expect(snap.pools[0]!.accounts[0]!.proxy_url).toBe(
      `socks5h://gwuser:${encodeURIComponent(proxySecret)}@10.0.0.5:1080`,
    );
    expect(
      redis.events.filter((e) => e.payload.event === "pool_updated").length,
    ).toBeGreaterThanOrEqual(4);

    // 5. Check-in updates account availability key + emits account_availability event
    const checkinRes = await app.handle(
      new Request(`http://localhost/api/admin/accounts/${accJson.account.id}/checkin`, {
        method: "POST",
        headers: { authorization: `Bearer ${adminToken}` },
      }),
    );
    expect(checkinRes.status).toBe(200);
    const checkinJson = (await checkinRes.json()) as {
      status: string;
      balance_micro: string;
    };
    expect(checkinJson.status).toBe("active");
    expect(checkinJson.balance_micro).toBe("12345000");
    const avail = JSON.parse(
      redis.kv.get(`gw:account:avail:${accJson.account.id}`)!,
    ) as { status: string; balance_micro: number };
    expect(avail.status).toBe("active");
    expect(avail.balance_micro).toBe(12_345_000);
    expect(
      redis.events.some((e) => e.payload.event === "account_availability"),
    ).toBe(true);
  });

  it("computes integer-only analytics summary and enforces team scoping for members", async () => {
    const repo = new InMemoryPoolsRepo();
    const teamA = crypto.randomUUID();
    const teamB = crypto.randomUUID();
    const now = new Date();
    const makeLog = (
      teamId: string,
      model: string,
      statusCode: number,
      cost: bigint,
      latency: number,
      tg: boolean,
    ): RequestLogRecord => ({
      id: crypto.randomUUID(),
      requestId: crypto.randomUUID(),
      holdId: null,
      teamId,
      virtualKeyId: crypto.randomUUID(),
      poolId: null,
      upstreamAccountId: null,
      clientProtocol: "openai_chat",
      upstreamProtocol: "openai_chat",
      modelRequested: model,
      modelServed: model,
      statusCode,
      inputTokens: 1000,
      cachedTokens: 200,
      outputTokens: 300,
      estimatedHoldMicro: cost,
      actualCostMicro: cost,
      latencyMs: latency,
      ttftMs: 50,
      turnGuardTriggered: tg,
      turnGuardTurnsBefore: tg ? 42 : 4,
      turnGuardTurnsAfter: tg ? 18 : 4,
      guardrailAction: "allow",
      errorCode: statusCode >= 400 ? "UPSTREAM_ERR" : null,
      createdAt: now,
    });

    repo.logs.push(
      makeLog(teamA, "gpt-4o", 200, 1_500n, 100, true),
      makeLog(teamA, "gpt-4o", 500, 0n, 200, false),
      makeLog(teamB, "claude-3-5", 200, 9_999n, 300, false),
    );

    const redis = createMockRedis();
    const app = createPoolsRoutes({
      repo,
      redisSync: new RedisSyncService(redis.store, ENC_KEY),
      jwtSecret: JWT_SECRET,
      secretEncryptionKey: ENC_KEY,
    });

    const viewerTokenA = await signAuthJwt(
      { sub: "u1", email: "v@a.com", name: "V", teamId: teamA, role: "viewer" },
      JWT_SECRET,
    );
    const adminTokenA = await signAuthJwt(
      { sub: "u2", email: "a@a.com", name: "A", teamId: teamA, role: "admin" },
      JWT_SECRET,
    );

    // Viewer A only sees team A even if requesting team_id=teamB
    const logsRes = await app.handle(
      new Request(`http://localhost/api/logs?team_id=${teamB}`, {
        headers: { authorization: `Bearer ${viewerTokenA}` },
      }),
    );
    expect(logsRes.status).toBe(200);
    const logsJson = (await logsRes.json()) as { total: number };
    expect(logsJson.total).toBe(2);

    const sumA = (await (
      await app.handle(
        new Request("http://localhost/api/analytics/summary?window=24h", {
          headers: { authorization: `Bearer ${viewerTokenA}` },
        }),
      )
    ).json()) as {
      total_requests: number;
      success_rate_bps: number;
      total_cost_micro: string;
      avg_latency_ms: number;
      turn_guard_triggers: number;
    };
    expect(sumA.total_requests).toBe(2);
    expect(sumA.success_rate_bps).toBe(5000);
    expect(sumA.total_cost_micro).toBe("1500");
    expect(sumA.avg_latency_ms).toBe(150);
    expect(sumA.turn_guard_triggers).toBe(1);

    // Admin sees all teams by default
    const sumAll = (await (
      await app.handle(
        new Request("http://localhost/api/analytics/summary?window=24h", {
          headers: { authorization: `Bearer ${adminTokenA}` },
        }),
      )
    ).json()) as { total_requests: number; total_cost_micro: string };
    expect(sumAll.total_requests).toBe(3);
    expect(sumAll.total_cost_micro).toBe("11499");
  });
});
