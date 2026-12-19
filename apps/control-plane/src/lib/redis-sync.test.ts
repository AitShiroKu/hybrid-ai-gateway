import { describe, expect, it } from "bun:test";
import { encryptSecret } from "@gateway/db";
import { RedisKeys, type AccountStatus } from "@gateway/shared-types";
import { hydrateRedisCacheOnStartup } from "../index";
import type { AuthRepository, VirtualKeyRecord } from "../modules/auth/repository";
import type { BillingRepository } from "../modules/billing/repository";
import type { PoolsRepository } from "../modules/pools/repository";
import {
  RedisSyncService,
  type RawAccountRow,
  type RawPoolRow,
  type RawProxyRow,
  type RedisStore,
  type SnapshotSourceData,
} from "./redis-sync";

const ENC_KEY =
  "abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789";

function luaQuote(value: string): string {
  return `"${value
    .replaceAll("\\", "\\\\")
    .replaceAll('"', '\\"')
    .replaceAll("\n", "\\n")
    .replaceAll("\r", "\\r")
    .replaceAll("\0", "\\0")}"`;
}

/**
 * Executes a real Redis Lua script (e.g. packages/shared-types/lua/budget_credit.lua)
 * against an in-memory hash map via luajit so tests verify the exact Lua semantics.
 */
function runLuaAgainstHashes(
  hashes: Map<string, Record<string, string>>,
  script: string,
  numKeys: number,
  args: string[],
): unknown {
  const keys = args.slice(0, numKeys);
  const argv = args.slice(numKeys);

  const initEntries: string[] = [];
  for (const [k, fields] of hashes.entries()) {
    const fieldPairs = Object.entries(fields).map(
      ([fk, fv]) => `[${luaQuote(fk)}] = ${luaQuote(fv)}`,
    );
    initEntries.push(`[${luaQuote(k)}] = { ${fieldPairs.join(", ")} }`);
  }

  const wrapper = `
local store = { ${initEntries.join(", ")} }
KEYS = { ${keys.map(luaQuote).join(", ")} }
ARGV = { ${argv.map(luaQuote).join(", ")} }

local function json_str(s)
  s = tostring(s)
  s = s:gsub("\\\\", "\\\\\\\\")
  s = s:gsub('"', '\\\\"')
  s = s:gsub("\\n", "\\\\n")
  s = s:gsub("\\r", "\\\\r")
  return '"' .. s .. '"'
end

local function json_val(v)
  if type(v) == "number" then
    return string.format("%.0f", v)
  elseif type(v) == "string" then
    return json_str(v)
  elseif type(v) == "table" then
    local parts = {}
    local is_array = true
    local n = 0
    for k, _ in pairs(v) do
      n = n + 1
      if type(k) ~= "number" or k ~= n then
        is_array = false
        break
      end
    end
    if is_array then
      for i = 1, #v do
        parts[#parts + 1] = json_val(v[i])
      end
      return "[" .. table.concat(parts, ",") .. "]"
    else
      for k, val in pairs(v) do
        parts[#parts + 1] = json_str(k) .. ":" .. json_val(val)
      end
      return "{" .. table.concat(parts, ",") .. "}"
    end
  end
  return "null"
end

redis = {
  call = function(cmd, key, ...)
    local c = string.upper(cmd)
    local rest = { ... }
    if c == "EXISTS" then
      return store[key] ~= nil and 1 or 0
    elseif c == "HGET" then
      local h = store[key]
      if h == nil then return false end
      local v = h[rest[1]]
      if v == nil then return false end
      return v
    elseif c == "HSET" then
      if store[key] == nil then store[key] = {} end
      for i = 1, #rest, 2 do
        store[key][tostring(rest[i])] = tostring(rest[i + 1])
      end
      return 1
    elseif c == "HINCRBY" then
      if store[key] == nil then store[key] = {} end
      local f = tostring(rest[1])
      local inc = tonumber(rest[2])
      local cur = tonumber(store[key][f] or "0")
      local nxt = cur + inc
      store[key][f] = string.format("%.0f", nxt)
      return nxt
    end
    error("unsupported redis cmd: " .. c)
  end
}

local fn, err = loadstring(${luaQuote(script)})
if not fn then error(err) end
local res = fn()
print(json_val({ result = res, store = store }))
`;

  const proc = Bun.spawnSync(["luajit", "-e", wrapper], {
    stdout: "pipe",
    stderr: "pipe",
  });
  if (proc.exitCode !== 0) {
    throw new Error(
      `luajit failed (exit ${proc.exitCode}): ${proc.stderr.toString()}`,
    );
  }
  const output = JSON.parse(proc.stdout.toString()) as {
    result: unknown;
    store: Record<string, Record<string, string>>;
  };
  hashes.clear();
  for (const [k, fields] of Object.entries(output.store)) {
    hashes.set(k, fields);
  }
  return output.result;
}

function createLuaBackedMockRedis(options?: { includeEval?: boolean }) {
  const kv = new Map<string, string>();
  const ttlCalls = new Map<string, number | undefined>();
  const hashes = new Map<string, Record<string, string>>();
  const events: Array<{ channel: string; payload: Record<string, unknown> }> = [];
  let seq = 0;
  const includeEval = options?.includeEval ?? true;

  const store: RedisStore = {
    async set(key, value, ttlSeconds) {
      kv.set(key, value);
      ttlCalls.set(key, ttlSeconds);
    },
    async del(key) {
      kv.delete(key);
      ttlCalls.delete(key);
    },
    async hset(key, fields) {
      hashes.set(key, { ...(hashes.get(key) ?? {}), ...fields });
    },
    async hsetnx(key, field, value) {
      const cur = hashes.get(key) ?? {};
      if (!(field in cur)) {
        cur[field] = value;
        hashes.set(key, cur);
      }
    },
    ...(includeEval
      ? {
          async eval(script: string, numKeys: number, ...args: string[]) {
            return runLuaAgainstHashes(hashes, script, numKeys, args);
          },
        }
      : {}),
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

  return { store, kv, ttlCalls, hashes, events };
}

function makeLogger() {
  const logs: string[] = [];
  const warns: string[] = [];
  const errors: string[] = [];
  return {
    logs,
    warns,
    errors,
    logger: {
      log: (msg: string) => logs.push(msg),
      warn: (msg: string) => warns.push(msg),
      error: (msg: string) => errors.push(msg),
    },
  };
}

function makeKeyRecord(overrides?: Partial<VirtualKeyRecord>): VirtualKeyRecord {
  const now = new Date("2026-12-19T00:00:00.000Z");
  return {
    id: crypto.randomUUID(),
    teamId: crypto.randomUUID(),
    name: "prod-key",
    keyPrefix: "gw_live_12345678",
    keyHash: "a".repeat(64),
    status: "active",
    spendCapMicro: 5_000_000n,
    spentMicro: 0n,
    allowedModels: ["gpt-4o"],
    rpmLimit: 60,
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
    lastUsedAt: null,
    createdBy: null,
    createdAt: now,
    ...overrides,
  };
}

function makePool(overrides?: Partial<RawPoolRow>): RawPoolRow {
  return {
    id: crypto.randomUUID(),
    name: "main-pool",
    routingStrategy: "weighted_rr",
    stickyTtlSeconds: 3600,
    turnGuardPolicyId: null,
    status: "active",
    ...overrides,
  };
}

function makeAccount(
  poolId: string,
  overrides?: Partial<RawAccountRow>,
): RawAccountRow {
  return {
    id: crypto.randomUUID(),
    poolId,
    name: "acc-1",
    providerType: "openai",
    protocol: "openai_chat",
    baseUrl: "https://api.openai.com",
    apiKeyEncrypted: encryptSecret("sk-healthy-account-secret-1234", ENC_KEY),
    proxyId: null,
    supportedModels: ["gpt-4o"],
    modelAliases: {},
    pricingPer1mMicro: {
      "gpt-4o": { input: 2_500_000, cached_input: 1_250_000, output: 10_000_000 },
    },
    extraHeaders: {},
    pluginConfig: {},
    weight: 1,
    priority: 1,
    status: "active" as AccountStatus,
    balanceMicro: null,
    lowBalanceThresholdMicro: null,
    circuitOpenUntil: null,
    ...overrides,
  };
}

function makeProxy(overrides?: Partial<RawProxyRow>): RawProxyRow {
  return {
    id: crypto.randomUUID(),
    protocol: "socks5h",
    host: "10.0.0.9",
    port: 1080,
    username: "gw",
    passwordEncrypted: encryptSecret("proxy-secret-value-xyz", ENC_KEY),
    status: "active",
    ...overrides,
  };
}

describe("RedisSyncService hardening", () => {
  it("persists virtual keys without TTL (ttlSeconds === undefined)", async () => {
    const redis = createLuaBackedMockRedis();
    const sync = new RedisSyncService(redis.store, ENC_KEY, () => 1_766_130_000_000);
    const key = makeKeyRecord();

    await sync.syncVirtualKey({
      id: key.id,
      teamId: key.teamId,
      keyHash: key.keyHash,
      status: key.status,
      spendCapMicro: key.spendCapMicro,
      allowedModels: key.allowedModels,
      rpmLimit: key.rpmLimit,
      tpmLimit: key.tpmLimit,
      poolOverrideId: key.poolOverrideId,
      guardrailConfig: key.guardrailConfig,
      turnGuardOverride: key.turnGuardOverride,
      expiresAt: key.expiresAt,
    });

    const redisKey = RedisKeys.vkey(key.keyHash);
    expect(redis.kv.has(redisKey)).toBe(true);
    expect(redis.ttlCalls.get(redisKey)).toBeUndefined();
    expect(redis.events).toHaveLength(1);
    expect(redis.events[0]!.payload.event).toBe("vkey_updated");

    // Batch mode skips per-key pubsub event
    const key2 = makeKeyRecord({ keyHash: "b".repeat(64) });
    await sync.syncVirtualKey(
      {
        id: key2.id,
        teamId: key2.teamId,
        keyHash: key2.keyHash,
        status: key2.status,
        spendCapMicro: key2.spendCapMicro,
        allowedModels: key2.allowedModels,
        rpmLimit: key2.rpmLimit,
        tpmLimit: key2.tpmLimit,
        poolOverrideId: key2.poolOverrideId,
        guardrailConfig: key2.guardrailConfig,
        turnGuardOverride: key2.turnGuardOverride,
        expiresAt: key2.expiresAt,
      },
      { publish: false },
    );
    expect(redis.ttlCalls.get(RedisKeys.vkey(key2.keyHash))).toBeUndefined();
    expect(redis.events).toHaveLength(1);
  });

  it("credits team balance atomically via budget_credit.lua during active in-flight hold", async () => {
    const redis = createLuaBackedMockRedis();
    const teamId = crypto.randomUUID();
    const balKey = RedisKeys.teamBalance(teamId);
    redis.hashes.set(balKey, {
      available_micro: "600",
      reserved_micro: "400",
      version: "3",
    });

    const sync = new RedisSyncService(redis.store, ENC_KEY, () => 1_766_130_000_000);
    await sync.creditTeamBalance(teamId, 500n, 1500n);

    expect(redis.hashes.get(balKey)).toEqual({
      available_micro: "1100",
      reserved_micro: "400",
      version: "4",
    });
    expect(redis.events).toHaveLength(1);
    expect(redis.events[0]!.payload).toMatchObject({
      event: "balance_updated",
      entity_id: teamId,
      version: 4,
    });
  });

  it("initializes missing balance hash on creditTeamBalance and rejects OVERFLOW / INVALID_ARGUMENT", async () => {
    const redis = createLuaBackedMockRedis();
    const sync = new RedisSyncService(redis.store, ENC_KEY);

    const missingTeam = crypto.randomUUID();
    await sync.creditTeamBalance(missingTeam, 500n, 1500n);
    expect(redis.hashes.get(RedisKeys.teamBalance(missingTeam))).toEqual({
      available_micro: "1500",
      reserved_micro: "0",
      version: "1",
    });

    const overflowTeam = crypto.randomUUID();
    redis.hashes.set(RedisKeys.teamBalance(overflowTeam), {
      available_micro: "9007199254740990",
      reserved_micro: "0",
      version: "1",
    });
    await expect(
      sync.creditTeamBalance(overflowTeam, 5n, 9007199254740990n),
    ).rejects.toThrow(/OVERFLOW/);

    await expect(
      sync.creditTeamBalance(overflowTeam, -10n, 100n),
    ).rejects.toThrow(/INVALID_ARGUMENT/);

    // Only the successful initialization emitted balance_updated
    expect(redis.events).toHaveLength(1);
    expect(redis.events[0]!.payload.entity_id).toBe(missingTeam);
  });

  it("hydrates active vkeys persistently, publishes snapshot, preserves live balances, and emits single full_reload", async () => {
    const redis = createLuaBackedMockRedis();
    const { logger } = makeLogger();
    const sync = new RedisSyncService(
      redis.store,
      ENC_KEY,
      () => 1_766_130_000_000,
      logger,
    );

    const teamLive = crypto.randomUUID();
    const teamMissing = crypto.randomUUID();
    redis.hashes.set(RedisKeys.teamBalance(teamLive), {
      available_micro: "600",
      reserved_micro: "400",
      version: "7",
    });

    const key1 = makeKeyRecord({ teamId: teamLive, keyHash: "1".repeat(64) });
    const key2 = makeKeyRecord({ teamId: teamMissing, keyHash: "2".repeat(64) });
    const pool = makePool();
    const acc = makeAccount(pool.id);

    const snapshotSource: SnapshotSourceData = {
      pools: [pool],
      accounts: [acc],
      proxies: [],
      turnGuardPolicies: [],
    };

    const summary = await hydrateRedisCacheOnStartup({
      authRepo: {
        listAllActiveKeys: async () => [key1, key2],
      } as unknown as AuthRepository,
      poolsRepo: {
        loadSnapshotData: async () => snapshotSource,
      } as unknown as PoolsRepository,
      billingRepo: {
        listAllTeamBalances: async () => [
          { teamId: teamLive, balanceMicro: 1000n },
          { teamId: teamMissing, balanceMicro: 2500n },
        ],
      } as unknown as BillingRepository,
      redisSync: sync,
      logger,
    });

    expect(summary).toEqual({
      vkeysHydrated: 2,
      poolsCount: 1,
      accountsCount: 1,
      balancesChecked: 2,
    });

    // Both vkeys stored persistently (no TTL)
    expect(redis.ttlCalls.get(RedisKeys.vkey(key1.keyHash))).toBeUndefined();
    expect(redis.ttlCalls.get(RedisKeys.vkey(key2.keyHash))).toBeUndefined();
    expect(redis.kv.has(RedisKeys.vkey(key1.keyHash))).toBe(true);
    expect(redis.kv.has(RedisKeys.vkey(key2.keyHash))).toBe(true);

    // Snapshot published
    const snapRaw = redis.kv.get(RedisKeys.poolsSnapshot());
    expect(snapRaw).toBeDefined();
    const snap = JSON.parse(snapRaw!) as { pools: Array<{ accounts: Array<{ id: string }> }> };
    expect(snap.pools).toHaveLength(1);
    expect(snap.pools[0]!.accounts[0]!.id).toBe(acc.id);

    // Live balance preserved; missing balance initialized
    expect(redis.hashes.get(RedisKeys.teamBalance(teamLive))).toEqual({
      available_micro: "600",
      reserved_micro: "400",
      version: "7",
    });
    expect(redis.hashes.get(RedisKeys.teamBalance(teamMissing))).toEqual({
      available_micro: "2500",
      reserved_micro: "0",
      version: "1",
    });

    // Exactly one full_reload event emitted
    expect(redis.events).toHaveLength(1);
    expect(redis.events[0]!.payload.event).toBe("full_reload");
  });

  it("fails closed when an account's assigned proxy is disabled or missing", async () => {
    const redis = createLuaBackedMockRedis();
    const { warns, logger } = makeLogger();
    const sync = new RedisSyncService(
      redis.store,
      ENC_KEY,
      () => 1_766_130_000_000,
      logger,
    );

    const pool = makePool();
    const disabledProxy = makeProxy({ status: "disabled" });
    const missingProxyId = crypto.randomUUID();
    const accDisabledProxy = makeAccount(pool.id, {
      name: "acc-disabled-proxy",
      proxyId: disabledProxy.id,
      status: "active",
    });
    const accMissingProxy = makeAccount(pool.id, {
      name: "acc-missing-proxy",
      proxyId: missingProxyId,
      status: "active",
    });

    const snapshot = await sync.publishPoolsSnapshot({
      pools: [pool],
      accounts: [accDisabledProxy, accMissingProxy],
      proxies: [disabledProxy],
      turnGuardPolicies: [],
    });

    const published = snapshot.pools[0]!.accounts;
    expect(published).toHaveLength(2);
    expect(published[0]).toMatchObject({
      id: accDisabledProxy.id,
      status: "disabled",
      proxy_url: null,
    });
    expect(published[1]).toMatchObject({
      id: accMissingProxy.id,
      status: "disabled",
      proxy_url: null,
    });
    expect(warns.some((w) => w.includes("disabled proxy"))).toBe(true);
    expect(warns.some((w) => w.includes("missing proxy"))).toBe(true);
  });

  it("isolates API key and proxy credential decryption failures without leaking secrets", async () => {
    const redis = createLuaBackedMockRedis();
    const { errors, logger } = makeLogger();
    const sync = new RedisSyncService(
      redis.store,
      ENC_KEY,
      () => 1_766_130_000_000,
      logger,
    );

    const pool = makePool();
    const healthyKey = "sk-healthy-sibling-key-9876543210";
    const healthyProxyPw = "healthy-proxy-pw-987654";
    const healthyProxy = makeProxy({
      passwordEncrypted: encryptSecret(healthyProxyPw, ENC_KEY),
    });
    const brokenProxy = makeProxy({
      passwordEncrypted: "enc:v1:abc:deadbeef:bad",
    });

    const accHealthy = makeAccount(pool.id, {
      name: "healthy",
      apiKeyEncrypted: encryptSecret(healthyKey, ENC_KEY),
      proxyId: healthyProxy.id,
      status: "active",
    });
    const accCorruptKey = makeAccount(pool.id, {
      name: "corrupt-key",
      apiKeyEncrypted: "enc:v1:001122:abc:not-valid",
      status: "active",
    });
    const accCorruptProxy = makeAccount(pool.id, {
      name: "corrupt-proxy",
      apiKeyEncrypted: encryptSecret("sk-valid-key-behind-bad-proxy-1234", ENC_KEY),
      proxyId: brokenProxy.id,
      status: "active",
    });

    const snapshot = await sync.publishPoolsSnapshot({
      pools: [pool],
      accounts: [accCorruptKey, accCorruptProxy, accHealthy],
      proxies: [healthyProxy, brokenProxy],
      turnGuardPolicies: [],
    });

    const published = snapshot.pools[0]!.accounts;
    // Corrupt API key account skipped; corrupt proxy account disabled fail-closed; healthy sibling active
    expect(published).toHaveLength(2);

    const pubCorruptProxy = published.find((a) => a.id === accCorruptProxy.id)!;
    expect(pubCorruptProxy.status).toBe("disabled");
    expect(pubCorruptProxy.proxy_url).toBeNull();

    const pubHealthy = published.find((a) => a.id === accHealthy.id)!;
    expect(pubHealthy.status).toBe("active");
    expect(pubHealthy.api_key).toBe(healthyKey);
    expect(pubHealthy.proxy_url).toBe(
      `socks5h://gw:${encodeURIComponent(healthyProxyPw)}@10.0.0.9:1080`,
    );

    expect(errors).toHaveLength(2);
    expect(errors[0]).toContain(accCorruptKey.id);
    expect(errors[0]).not.toContain("enc:v1:001122:abc:not-valid");
    expect(errors[1]).toContain(brokenProxy.id);
    expect(errors[1]).not.toContain("enc:v1:abc:deadbeef:bad");
    expect(errors.join("\n")).not.toContain(healthyKey);
    expect(errors.join("\n")).not.toContain(healthyProxyPw);
  });

  it("falls back cleanly to syncTeamBalance / hsetnx on minimal non-eval stores", async () => {
    const redis = createLuaBackedMockRedis({ includeEval: false });
    const sync = new RedisSyncService(redis.store, ENC_KEY);
    const teamId = crypto.randomUUID();
    const balKey = RedisKeys.teamBalance(teamId);

    await sync.initTeamBalanceIfMissing(teamId, 1200n);
    expect(redis.hashes.get(balKey)).toEqual({
      available_micro: "1200",
      reserved_micro: "0",
      version: "1",
    });

    // Does not overwrite existing live balance
    redis.hashes.set(balKey, {
      available_micro: "600",
      reserved_micro: "400",
      version: "5",
    });
    await sync.initTeamBalanceIfMissing(teamId, 9999n);
    expect(redis.hashes.get(balKey)).toEqual({
      available_micro: "600",
      reserved_micro: "400",
      version: "5",
    });

    await sync.creditTeamBalance(teamId, 500n, 1500n);
    expect(redis.hashes.get(balKey)?.available_micro).toBe("1500");
    expect(redis.events.some((e) => e.payload.event === "balance_updated")).toBe(
      true,
    );
  });
});
