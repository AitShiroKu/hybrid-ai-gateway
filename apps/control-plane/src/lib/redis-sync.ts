import Redis from "ioredis";
import { decryptSecret, maskSecret } from "@gateway/db";
import {
  bigintToSafeInt,
  ConfigInvalidateEventSchema,
  loadLuaScript,
  parseBudgetCreditResult,
  PoolAccountSnapshotSchema,
  PoolsSnapshotSchema,
  REDIS_CHANNELS,
  RedisKeys,
  VirtualKeyCacheSchema,
  AccountAvailabilitySchema,
  type AccountAvailability,
  type ConfigInvalidateEvent,
  type GuardrailConfig,
  type ModelPricingJson,
  type PoolAccountSnapshot,
  type PoolSnapshotEntry,
  type PoolsSnapshot,
  type ProviderPluginConfig,
  type ProviderType,
  type Protocol,
  type RoutingStrategy,
  type TurnGuardPolicy,
  type VirtualKeyCache,
  type VirtualKeyStatus,
  type AccountStatus,
} from "@gateway/shared-types";

export interface RedisStore {
  set(key: string, value: string, ttlSeconds?: number): Promise<void>;
  del(key: string): Promise<void>;
  hset(key: string, fields: Record<string, string>): Promise<void>;
  hsetnx?(key: string, field: string, value: string): Promise<void>;
  eval?(script: string, numKeys: number, ...args: string[]): Promise<unknown>;
  publish(channel: string, message: string): Promise<void>;
  incr?(key: string): Promise<number>;
  ping(): Promise<string>;
  quit?(): Promise<void>;
}

export interface RedisSyncLogger {
  warn(msg: string): void;
  error(msg: string): void;
}

const CONFIG_VERSION_KEY = "gw:config:version";

export class IoRedisStore implements RedisStore {
  private readonly client: Redis;

  constructor(redisUrl: string) {
    this.client = new Redis(redisUrl, {
      maxRetriesPerRequest: 2,
      lazyConnect: true,
      enableOfflineQueue: false,
    });
    this.client.on("error", (err) => {
      console.error("[redis-sync] connection error:", err.message);
    });
  }

  private async ensureConnected(): Promise<void> {
    if (this.client.status === "wait" || this.client.status === "close") {
      await this.client.connect();
    }
  }

  async set(key: string, value: string, ttlSeconds?: number): Promise<void> {
    await this.ensureConnected();
    if (ttlSeconds && ttlSeconds > 0) {
      await this.client.set(key, value, "EX", ttlSeconds);
    } else {
      await this.client.set(key, value);
    }
  }

  async del(key: string): Promise<void> {
    await this.ensureConnected();
    await this.client.del(key);
  }

  async hset(key: string, fields: Record<string, string>): Promise<void> {
    await this.ensureConnected();
    await this.client.hset(key, fields);
  }

  async hsetnx(key: string, field: string, value: string): Promise<void> {
    await this.ensureConnected();
    await this.client.hsetnx(key, field, value);
  }

  async eval(
    script: string,
    numKeys: number,
    ...args: string[]
  ): Promise<unknown> {
    await this.ensureConnected();
    return this.client.eval(script, numKeys, ...args);
  }

  async publish(channel: string, message: string): Promise<void> {
    await this.ensureConnected();
    await this.client.publish(channel, message);
  }

  async incr(key: string): Promise<number> {
    await this.ensureConnected();
    return this.client.incr(key);
  }

  async ping(): Promise<string> {
    await this.ensureConnected();
    return this.client.ping();
  }

  async quit(): Promise<void> {
    if (this.client.status !== "end") {
      await this.client.quit();
    }
  }
}

export interface VirtualKeySyncInput {
  id: string;
  teamId: string;
  keyHash: string;
  status: VirtualKeyStatus;
  spendCapMicro: bigint | null;
  allowedModels: string[];
  rpmLimit: number;
  tpmLimit: number;
  poolOverrideId: string | null;
  guardrailConfig: GuardrailConfig;
  turnGuardOverride: TurnGuardPolicy | null;
  expiresAt: Date | null;
}

export interface RawPoolRow {
  id: string;
  name: string;
  routingStrategy: RoutingStrategy;
  stickyTtlSeconds: number;
  turnGuardPolicyId: string | null;
  status: "active" | "disabled";
}

export interface RawTurnGuardPolicyRow {
  id: string;
  name: string;
  enabled: boolean;
  maxTurns: number;
  maxInputTokens: number;
  strategy: "sliding_window" | "head_tail" | "summarize_stub";
  preserveSystemMessages: boolean;
  preserveToolPairs: boolean;
  keepHeadTurns: number;
  keepTailTurns: number;
}

export interface RawProxyRow {
  id: string;
  protocol: "http" | "https" | "socks5" | "socks5h";
  host: string;
  port: number;
  username: string | null;
  passwordEncrypted: string | null;
  status: "active" | "degraded" | "disabled";
}

export interface RawAccountRow {
  id: string;
  poolId: string;
  name: string;
  providerType: ProviderType;
  protocol: Protocol;
  baseUrl: string;
  apiKeyEncrypted: string;
  proxyId: string | null;
  supportedModels: string[];
  modelAliases: Record<string, string>;
  pricingPer1mMicro: Record<string, ModelPricingJson>;
  extraHeaders: Record<string, string>;
  pluginConfig: ProviderPluginConfig;
  weight: number;
  priority: number;
  status: AccountStatus;
  balanceMicro: bigint | null;
  lowBalanceThresholdMicro: bigint | null;
  circuitOpenUntil: Date | null;
}

export interface SnapshotSourceData {
  pools: RawPoolRow[];
  accounts: RawAccountRow[];
  proxies: RawProxyRow[];
  turnGuardPolicies: RawTurnGuardPolicyRow[];
}

export function buildProxyUrl(
  proxy: RawProxyRow,
  secretEncryptionKey: string,
): string {
  let auth = "";
  if (proxy.username) {
    const encodedUser = encodeURIComponent(proxy.username);
    if (proxy.passwordEncrypted) {
      const password = decryptSecret(proxy.passwordEncrypted, secretEncryptionKey);
      auth = `${encodedUser}:${encodeURIComponent(password)}@`;
    } else {
      auth = `${encodedUser}@`;
    }
  }
  return `${proxy.protocol}://${auth}${proxy.host}:${proxy.port}`;
}

export function buildTurnGuardPolicyDto(
  row: RawTurnGuardPolicyRow,
): TurnGuardPolicy {
  return {
    id: row.id,
    name: row.name,
    enabled: row.enabled,
    max_turns: row.maxTurns,
    max_input_tokens: row.maxInputTokens,
    strategy: row.strategy,
    preserve_system_messages: row.preserveSystemMessages,
    preserve_tool_pairs: row.preserveToolPairs,
    keep_head_turns: row.keepHeadTurns,
    keep_tail_turns: row.keepTailTurns,
  };
}

export class RedisSyncService {
  private localVersion = 0;

  constructor(
    private readonly store: RedisStore,
    private readonly secretEncryptionKey: string,
    private readonly nowMs: () => number = () => Date.now(),
    private readonly logger: RedisSyncLogger = console,
  ) {}

  private async nextVersion(): Promise<number> {
    if (this.store.incr) {
      try {
        const v = await this.store.incr(CONFIG_VERSION_KEY);
        if (v > this.localVersion) this.localVersion = v;
        return v;
      } catch {
        // Fallback to local monotonic counter if INCR is unavailable.
      }
    }
    this.localVersion += 1;
    return this.localVersion;
  }

  async ping(): Promise<boolean> {
    try {
      const res = await this.store.ping();
      return res === "PONG" || res.toUpperCase() === "OK";
    } catch {
      return false;
    }
  }

  async publishInvalidate(
    event: ConfigInvalidateEvent["event"],
    entityId?: string,
    explicitVersion?: number,
  ): Promise<ConfigInvalidateEvent> {
    const version = explicitVersion ?? (await this.nextVersion());
    const payload = ConfigInvalidateEventSchema.parse({
      event,
      ...(entityId !== undefined ? { entity_id: entityId } : {}),
      version,
      ts_ms: this.nowMs(),
    });
    await this.store.publish(
      REDIS_CHANNELS.CONFIG_INVALIDATE,
      JSON.stringify(payload),
    );
    return payload;
  }

  async syncVirtualKey(
    input: VirtualKeySyncInput,
    options?: { publish?: boolean },
  ): Promise<VirtualKeyCache> {
    const cacheValue = VirtualKeyCacheSchema.parse({
      id: input.id,
      team_id: input.teamId,
      status: input.status,
      spend_cap_micro:
        input.spendCapMicro === null ? null : bigintToSafeInt(input.spendCapMicro),
      allowed_models: input.allowedModels,
      rpm_limit: input.rpmLimit,
      tpm_limit: input.tpmLimit,
      pool_override_id: input.poolOverrideId,
      guardrail_config: input.guardrailConfig,
      turn_guard_override: input.turnGuardOverride,
      expires_at_ms: input.expiresAt ? input.expiresAt.getTime() : null,
    });

    // Active virtual keys are persistent in Redis (no TTL); removed only on revoke/delete.
    await this.store.set(
      RedisKeys.vkey(input.keyHash),
      JSON.stringify(cacheValue),
    );
    if (options?.publish ?? true) {
      await this.publishInvalidate("vkey_updated", input.keyHash);
    }
    return cacheValue;
  }

  async removeVirtualKey(keyHash: string): Promise<void> {
    await this.store.del(RedisKeys.vkey(keyHash));
    await this.publishInvalidate("vkey_updated", keyHash);
  }

  async syncTeamBalance(
    teamId: string,
    availableMicro: bigint,
    version?: number,
  ): Promise<void> {
    const balKey = RedisKeys.teamBalance(teamId);
    const nextVer = version ?? (await this.nextVersion());
    if (this.store.hsetnx) {
      await this.store.hsetnx(balKey, "reserved_micro", "0");
    }
    await this.store.hset(balKey, {
      available_micro: availableMicro.toString(),
      version: String(nextVer),
    });
    await this.publishInvalidate("balance_updated", teamId, nextVer);
  }

  /**
   * Atomically credits a team balance hash via budget_credit.lua so live in-flight
   * holds are never overwritten by a stale ledger snapshot.
   */
  async creditTeamBalance(
    teamId: string,
    deltaMicro: bigint,
    ledgerBalanceMicro: bigint,
  ): Promise<void> {
    if (this.store.eval) {
      const raw = await this.store.eval(
        loadLuaScript("budget_credit"),
        1,
        RedisKeys.teamBalance(teamId),
        deltaMicro.toString(),
        ledgerBalanceMicro.toString(),
      );
      const parsed = parseBudgetCreditResult(raw);
      if (!parsed.ok) {
        throw new Error(
          `Failed to credit team balance for ${teamId}: ${parsed.code} (${parsed.detail})`,
        );
      }
      await this.publishInvalidate("balance_updated", teamId, parsed.version);
      return;
    }

    // Fallback strictly for minimal non-eval unit test doubles; IoRedisStore always provides eval.
    await this.syncTeamBalance(teamId, ledgerBalanceMicro);
  }

  /**
   * Initializes gw:bal:{team_id} only when missing; never overwrites a live balance hash.
   */
  async initTeamBalanceIfMissing(
    teamId: string,
    ledgerBalanceMicro: bigint,
  ): Promise<void> {
    if (this.store.eval) {
      const raw = await this.store.eval(
        loadLuaScript("budget_credit"),
        1,
        RedisKeys.teamBalance(teamId),
        "0",
        ledgerBalanceMicro.toString(),
      );
      const parsed = parseBudgetCreditResult(raw);
      if (!parsed.ok) {
        throw new Error(
          `Failed to initialize team balance for ${teamId}: ${parsed.code} (${parsed.detail})`,
        );
      }
      return;
    }

    if (this.store.hsetnx) {
      const balKey = RedisKeys.teamBalance(teamId);
      await this.store.hsetnx(
        balKey,
        "available_micro",
        ledgerBalanceMicro.toString(),
      );
      await this.store.hsetnx(balKey, "reserved_micro", "0");
      await this.store.hsetnx(balKey, "version", "1");
    }
  }

  async syncAccountAvailability(
    accountId: string,
    availability: AccountAvailability,
  ): Promise<AccountAvailability> {
    const validated = AccountAvailabilitySchema.parse(availability);
    await this.store.set(
      RedisKeys.accountAvailability(accountId),
      JSON.stringify(validated),
    );
    await this.publishInvalidate("account_availability", accountId);
    return validated;
  }

  /**
   * Builds and publishes gw:pools:snapshot into private Redis.
   * Decrypts upstream API keys and proxy passwords ONLY inside this publisher;
   * logs strictly masked previews on failure.
   */
  async publishPoolsSnapshot(
    data: SnapshotSourceData,
    options?: { publish?: boolean },
  ): Promise<PoolsSnapshot> {
    const policyMap = new Map(data.turnGuardPolicies.map((p) => [p.id, p]));
    const proxyMap = new Map(data.proxies.map((p) => [p.id, p]));
    const accountsByPool = new Map<string, PoolAccountSnapshot[]>();

    for (const acc of data.accounts) {
      let apiKey: string;
      try {
        apiKey = decryptSecret(acc.apiKeyEncrypted, this.secretEncryptionKey);
      } catch (err) {
        const masked = maskSecret(acc.apiKeyEncrypted);
        this.logger.error(
          `[redis-sync] Failed to decrypt API key for account ${acc.id} (${masked}): ${err instanceof Error ? err.message : "unknown"} — skipping account in snapshot`,
        );
        continue;
      }

      let effectiveStatus: AccountStatus = acc.status;
      let proxyUrl: string | null = null;
      if (acc.proxyId) {
        const proxy = proxyMap.get(acc.proxyId);
        if (!proxy || proxy.status === "disabled") {
          effectiveStatus = "disabled";
          proxyUrl = null;
          this.logger.warn(
            `[redis-sync] Account ${acc.id} references ${!proxy ? "missing" : "disabled"} proxy ${acc.proxyId}; forcing account disabled (fail-closed)`,
          );
        } else {
          try {
            proxyUrl = buildProxyUrl(proxy, this.secretEncryptionKey);
          } catch (err) {
            const masked = proxy.passwordEncrypted
              ? maskSecret(proxy.passwordEncrypted)
              : "none";
            effectiveStatus = "disabled";
            proxyUrl = null;
            this.logger.error(
              `[redis-sync] Failed to decrypt proxy credentials for proxy ${proxy.id} (account ${acc.id}, secret=${masked}): ${err instanceof Error ? err.message : "unknown"} — forcing account disabled (fail-closed)`,
            );
          }
        }
      }

      const snapshotAccount = PoolAccountSnapshotSchema.parse({
        id: acc.id,
        name: acc.name,
        provider_type: acc.providerType,
        protocol: acc.protocol,
        base_url: acc.baseUrl,
        api_key: apiKey,
        proxy_url: proxyUrl,
        supported_models: acc.supportedModels,
        model_aliases: acc.modelAliases,
        pricing_per_1m_micro: acc.pricingPer1mMicro,
        extra_headers: acc.extraHeaders,
        plugin_config: acc.pluginConfig,
        weight: acc.weight,
        priority: acc.priority,
        status: effectiveStatus,
        balance_micro:
          acc.balanceMicro === null ? null : bigintToSafeInt(acc.balanceMicro),
        low_balance_threshold_micro:
          acc.lowBalanceThresholdMicro === null
            ? null
            : bigintToSafeInt(acc.lowBalanceThresholdMicro),
        circuit_open_until_ms: acc.circuitOpenUntil
          ? acc.circuitOpenUntil.getTime()
          : null,
      });

      const list = accountsByPool.get(acc.poolId) ?? [];
      list.push(snapshotAccount);
      accountsByPool.set(acc.poolId, list);
    }

    const pools: PoolSnapshotEntry[] = data.pools
      .filter((p) => p.status === "active")
      .map((pool) => {
        const policyRow = pool.turnGuardPolicyId
          ? policyMap.get(pool.turnGuardPolicyId)
          : undefined;
        return {
          id: pool.id,
          name: pool.name,
          routing_strategy: pool.routingStrategy,
          sticky_ttl_seconds: pool.stickyTtlSeconds,
          turn_guard_policy: policyRow ? buildTurnGuardPolicyDto(policyRow) : null,
          accounts: accountsByPool.get(pool.id) ?? [],
        };
      });

    const version = await this.nextVersion();
    const snapshot = PoolsSnapshotSchema.parse({
      version,
      generated_at_ms: this.nowMs(),
      pools,
    });

    await this.store.set(RedisKeys.poolsSnapshot(), JSON.stringify(snapshot));
    if (options?.publish ?? true) {
      await this.publishInvalidate("pool_updated", undefined, version);
    }
    return snapshot;
  }

  async quit(): Promise<void> {
    await this.store.quit?.();
  }
}
