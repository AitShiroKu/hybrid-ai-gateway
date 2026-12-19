import type Redis from "ioredis";
import {
  bigintToSafeInt,
  REDIS_CHANNELS,
  RedisKeys,
  type AccountAvailability,
  type AccountStatus,
  type ConfigInvalidateEvent,
  type Protocol,
  type ProviderPluginConfig,
  type ProviderType,
} from "@gateway/shared-types";
import { decryptSecret, type createDb } from "@gateway/db";

type SqlClient = ReturnType<typeof createDb>["client"];
import {
  createProxiedFetch,
  ProxyConfigError,
  sanitizeProxyUrl,
  type ProxiedFetch,
  type ProxyAgentInstance,
} from "./proxy-agent";
import {
  createMaskedLogger,
  type PluginAccountRecord,
  type PluginLogger,
  type ProviderPlugin,
} from "./plugins/types";
import { xingchiPlugin } from "./plugins/xingchi";

export interface AccountStatePatch {
  balanceMicro?: bigint | null;
  status?: AccountStatus;
  lastCheckinAt?: Date;
  lastError?: string | null;
}

export interface AccountRepository {
  listAccounts(): Promise<PluginAccountRecord[]>;
  updateAccountState(id: string, patch: AccountStatePatch): Promise<void>;
}

export interface AvailabilityPublisher {
  setAccountAvailability(
    accountId: string,
    availability: AccountAvailability,
  ): Promise<void>;
  publishInvalidate(event: ConfigInvalidateEvent): Promise<void>;
}

export class PluginRegistry {
  private readonly plugins = new Map<string, ProviderPlugin>();

  constructor(initialPlugins: ProviderPlugin[] = [xingchiPlugin]) {
    for (const plugin of initialPlugins) {
      this.register(plugin);
    }
  }

  register(plugin: ProviderPlugin): void {
    this.plugins.set(plugin.name.toLowerCase(), plugin);
  }

  get(name: string): ProviderPlugin | undefined {
    return this.plugins.get(name.toLowerCase());
  }

  list(): string[] {
    return [...this.plugins.keys()].sort();
  }
}

export interface AccountCycleOutcome {
  accountId: string;
  pluginName: string | null;
  skipped: boolean;
  jitterMs: number;
  previousStatus: AccountStatus;
  nextStatus: AccountStatus;
  balanceMicro: bigint | null;
  checkedIn: boolean;
  healthy: boolean | null;
  reason: string | null;
  error?: string;
}

export type ProxiedFetchFactory = (proxyUrl: string | null | undefined) => {
  fetch: ProxiedFetch;
  agent: ProxyAgentInstance | null;
  proxyUrlSanitized: string | null;
};

export interface PluginRunnerOptions {
  repo: AccountRepository;
  publisher: AvailabilityPublisher;
  registry?: PluginRegistry;
  now?: () => number;
  random?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  createFetch?: ProxiedFetchFactory;
  defaultJitterMinMs?: number;
  defaultJitterMaxMs?: number;
  defaultIntervalMs?: number;
  checkinCooldownMs?: number;
  concurrency?: number;
  versionCounter?: () => number | Promise<number>;
  logger?: PluginLogger;
}

const DEFAULT_JITTER_MIN_MS = 1_000;
const DEFAULT_JITTER_MAX_MS = 15_000;
const DEFAULT_INTERVAL_MS = 5 * 60_000;
const DEFAULT_CHECKIN_COOLDOWN_MS = 24 * 60 * 60 * 1000;
const DEFAULT_CONCURRENCY = 4;

export function computeJitterMs(
  minMs: number,
  maxMs: number,
  random: () => number = Math.random,
): number {
  const safeMin = Math.max(0, Math.floor(minMs));
  const safeMax = Math.max(safeMin, Math.floor(maxMs));
  if (safeMax === safeMin) {
    return safeMin;
  }
  const r = Math.min(0.999999999, Math.max(0, random()));
  return safeMin + Math.floor(r * (safeMax - safeMin + 1));
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error("aborted"));
      return;
    }
    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      cleanup();
      reject(signal?.reason ?? new Error("aborted"));
    };
    const cleanup = () => {
      signal?.removeEventListener("abort", onAbort);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function readJitterBound(
  cfg: ProviderPluginConfig,
  key: string,
  fallback: number,
): number {
  const raw = cfg[key];
  if (typeof raw === "number" && Number.isFinite(raw) && raw >= 0) {
    return Math.floor(raw);
  }
  if (typeof raw === "string" && /^\d+$/.test(raw)) {
    return Number.parseInt(raw, 10);
  }
  return fallback;
}

export function decryptAccountPluginConfig(
  rawConfig: ProviderPluginConfig | null | undefined,
  secretEncryptionKey: string,
): ProviderPluginConfig {
  const pluginConfig: ProviderPluginConfig = { ...(rawConfig ?? {}) };
  if (
    typeof pluginConfig.checkin_token_encrypted === "string" &&
    pluginConfig.checkin_token_encrypted.length > 0
  ) {
    pluginConfig.checkin_token = decryptSecret(
      pluginConfig.checkin_token_encrypted,
      secretEncryptionKey,
    );
    delete pluginConfig.checkin_token_encrypted;
  }
  return pluginConfig;
}

function resolvePluginName(
  account: PluginAccountRecord,
  registry: PluginRegistry,
): string | null {
  const explicit = account.pluginConfig?.plugin;
  if (typeof explicit === "string" && explicit.trim().length > 0) {
    return registry.get(explicit.trim()) ? explicit.trim().toLowerCase() : null;
  }
  if (
    account.providerType === "relay" &&
    (typeof account.pluginConfig?.checkin_base_url === "string" ||
      typeof account.pluginConfig?.checkin_token === "string" ||
      typeof account.pluginConfig?.checkin_token_encrypted === "string")
  ) {
    return registry.get("xingchi") ? "xingchi" : null;
  }
  return registry.get(account.providerType)
    ? account.providerType.toLowerCase()
    : null;
}

function buildProxyUrlFromRow(
  proxy: {
    protocol: string;
    host: string;
    port: number;
    username: string | null;
    passwordEncrypted: string | null;
  } | null,
  secretEncryptionKey: string,
): string | null {
  if (!proxy) {
    return null;
  }
  const auth =
    proxy.username && proxy.passwordEncrypted
      ? `${encodeURIComponent(proxy.username)}:${encodeURIComponent(decryptSecret(proxy.passwordEncrypted, secretEncryptionKey))}@`
      : proxy.username
        ? `${encodeURIComponent(proxy.username)}@`
        : "";
  return `${proxy.protocol}://${auth}${proxy.host}:${proxy.port}`;
}

interface JoinedAccountRow {
  id: string;
  name: string;
  provider_type: ProviderType;
  protocol: Protocol;
  base_url: string;
  api_key_encrypted: string;
  plugin_config: ProviderPluginConfig | null;
  balance_micro: string | bigint | null;
  low_balance_threshold_micro: string | bigint | null;
  status: AccountStatus;
  last_checkin_at: Date | string | null;
  proxy_protocol: string | null;
  proxy_host: string | null;
  proxy_port: number | null;
  proxy_username: string | null;
  proxy_password_encrypted: string | null;
}

export function createPostgresAccountRepository(
  sqlClient: SqlClient,
  secretEncryptionKey: string,
  logger: PluginLogger = createMaskedLogger(),
): AccountRepository {
  return {
    async listAccounts(): Promise<PluginAccountRecord[]> {
      const rows = await sqlClient<JoinedAccountRow[]>`
        SELECT
          a.id,
          a.name,
          a.provider_type,
          a.protocol,
          a.base_url,
          a.api_key_encrypted,
          a.plugin_config,
          a.balance_micro,
          a.low_balance_threshold_micro,
          a.status,
          a.last_checkin_at,
          p.protocol AS proxy_protocol,
          p.host AS proxy_host,
          p.port AS proxy_port,
          p.username AS proxy_username,
          p.password_encrypted AS proxy_password_encrypted
        FROM upstream_accounts a
        LEFT JOIN proxies p ON a.proxy_id = p.id
      `;

      const accounts: PluginAccountRecord[] = [];
      for (const row of rows) {
        try {
          const apiKey = decryptSecret(
            row.api_key_encrypted,
            secretEncryptionKey,
          );
          const pluginConfig = decryptAccountPluginConfig(
            row.plugin_config,
            secretEncryptionKey,
          );
          const proxy =
            row.proxy_protocol && row.proxy_host && row.proxy_port !== null
              ? {
                  protocol: row.proxy_protocol,
                  host: row.proxy_host,
                  port: row.proxy_port,
                  username: row.proxy_username,
                  passwordEncrypted: row.proxy_password_encrypted,
                }
              : null;
          const proxyUrl = buildProxyUrlFromRow(proxy, secretEncryptionKey);

          accounts.push({
            id: row.id,
            name: row.name,
            providerType: row.provider_type,
            protocol: row.protocol,
            baseUrl: row.base_url,
            apiKey,
            proxyUrl,
            pluginConfig,
            balanceMicro:
              row.balance_micro === null ? null : BigInt(row.balance_micro),
            lowBalanceThresholdMicro:
              row.low_balance_threshold_micro === null
                ? null
                : BigInt(row.low_balance_threshold_micro),
            status: row.status,
            lastCheckinAt: row.last_checkin_at
              ? new Date(row.last_checkin_at)
              : null,
          });
        } catch (err) {
          logger.error(
            `[plugin-runner] Skipping account "${row.name}" due to secret decryption error`,
            {
              account_id: row.id,
              error: err instanceof Error ? err.message : String(err),
            },
          );
        }
      }
      return accounts;
    },

    async updateAccountState(id, patch) {
      const sets: Array<ReturnType<typeof sqlClient>> = [
        sqlClient`updated_at = NOW()`,
      ];
      if (patch.balanceMicro !== undefined) {
        sets.push(
          sqlClient`balance_micro = ${patch.balanceMicro === null ? null : patch.balanceMicro.toString()}`,
        );
      }
      if (patch.status !== undefined) {
        sets.push(sqlClient`status = ${patch.status}`);
      }
      if (patch.lastCheckinAt !== undefined) {
        sets.push(sqlClient`last_checkin_at = ${patch.lastCheckinAt.toISOString()}`);
      }
      if (patch.lastError !== undefined) {
        sets.push(sqlClient`last_error = ${patch.lastError}`);
      }
      await sqlClient`
        UPDATE upstream_accounts
        SET ${sets.reduce((acc, part, idx) => (idx === 0 ? part : sqlClient`${acc}, ${part}`))}
        WHERE id = ${id}
      `;
    },
  };
}

export function createRedisAvailabilityPublisher(
  redis: Redis,
): AvailabilityPublisher {
  return {
    async setAccountAvailability(accountId, availability) {
      await redis.set(
        RedisKeys.accountAvailability(accountId),
        JSON.stringify(availability),
      );
    },
    async publishInvalidate(event) {
      await redis.publish(
        REDIS_CHANNELS.CONFIG_INVALIDATE,
        JSON.stringify(event),
      );
    },
  };
}

export function createRedisVersionCounter(
  redis: Redis,
): () => Promise<number> {
  return async () => redis.incr("gw:config:version");
}

export class PluginRunner {
  private readonly repo: AccountRepository;
  private readonly publisher: AvailabilityPublisher;
  readonly registry: PluginRegistry;
  private readonly now: () => number;
  private readonly random: () => number;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly createFetch: ProxiedFetchFactory;
  private readonly defaultJitterMinMs: number;
  private readonly defaultJitterMaxMs: number;
  private readonly defaultIntervalMs: number;
  private readonly checkinCooldownMs: number;
  private readonly concurrency: number;
  private readonly baseLogger: PluginLogger;
  private readonly versionCounter: () => number | Promise<number>;
  private localVersion = 0;
  private abortController: AbortController | null = null;

  constructor(options: PluginRunnerOptions) {
    this.repo = options.repo;
    this.publisher = options.publisher;
    this.registry = options.registry ?? new PluginRegistry();
    this.now = options.now ?? (() => Date.now());
    this.random = options.random ?? Math.random;
    this.sleep = options.sleep ?? defaultSleep;
    this.createFetch = options.createFetch ?? ((url) => createProxiedFetch(url));
    this.defaultJitterMinMs =
      options.defaultJitterMinMs ?? DEFAULT_JITTER_MIN_MS;
    this.defaultJitterMaxMs =
      options.defaultJitterMaxMs ?? DEFAULT_JITTER_MAX_MS;
    this.defaultIntervalMs = options.defaultIntervalMs ?? DEFAULT_INTERVAL_MS;
    this.checkinCooldownMs =
      options.checkinCooldownMs ?? DEFAULT_CHECKIN_COOLDOWN_MS;
    this.concurrency = Math.max(
      1,
      Math.floor(options.concurrency ?? DEFAULT_CONCURRENCY),
    );
    this.baseLogger = options.logger ?? createMaskedLogger();
    this.versionCounter =
      options.versionCounter ??
      (() => {
        this.localVersion += 1;
        return this.localVersion;
      });
  }

  async runAccountCycle(
    account: PluginAccountRecord,
    signal?: AbortSignal,
  ): Promise<AccountCycleOutcome> {
    const pluginName = resolvePluginName(account, this.registry);
    if (!pluginName) {
      return {
        accountId: account.id,
        pluginName: null,
        skipped: true,
        jitterMs: 0,
        previousStatus: account.status,
        nextStatus: account.status,
        balanceMicro: account.balanceMicro,
        checkedIn: false,
        healthy: null,
        reason: "No matching provider plugin registered",
      };
    }

    const plugin = this.registry.get(pluginName)!;
    const minJitter = readJitterBound(
      account.pluginConfig,
      "jitter_min_ms",
      this.defaultJitterMinMs,
    );
    const maxJitter = readJitterBound(
      account.pluginConfig,
      "jitter_max_ms",
      this.defaultJitterMaxMs,
    );
    const jitterMs = computeJitterMs(minJitter, maxJitter, this.random);

    if (jitterMs > 0) {
      await this.sleep(jitterMs, signal);
    }

    const secrets = [
      account.apiKey,
      typeof account.pluginConfig.checkin_token === "string"
        ? account.pluginConfig.checkin_token
        : "",
    ].filter(Boolean);
    const logger = createMaskedLogger(this.baseLogger, secrets);

    let proxied: ReturnType<ProxiedFetchFactory>;
    try {
      // Fails closed on malformed/unsupported proxy URLs (never falls back to direct!).
      proxied = this.createFetch(account.proxyUrl);
    } catch (err) {
      const safeProxy = account.proxyUrl ? sanitizeProxyUrl(account.proxyUrl) : null;
      const msg =
        err instanceof ProxyConfigError
          ? `${err.code}: ${err.message}`
          : err instanceof Error
            ? err.message
            : "Proxy initialization failed";
      logger.error(
        `[plugin-runner] Refusing direct fallback for account "${account.name}" (proxy=${safeProxy ?? "none"}): ${msg}`,
        { account_id: account.id },
      );
      await this.repo.updateAccountState(account.id, { lastError: msg });
      return {
        accountId: account.id,
        pluginName,
        skipped: false,
        jitterMs,
        previousStatus: account.status,
        nextStatus: account.status,
        balanceMicro: account.balanceMicro,
        checkedIn: false,
        healthy: false,
        reason: msg,
        error: msg,
      };
    }

    const ctx = {
      proxiedFetch: proxied.fetch,
      proxyAgent: proxied.agent,
      proxyUrlSanitized: proxied.proxyUrlSanitized,
      now: this.now,
      logger,
    };

    const tsMs = this.now();
    let checkedIn = false;
    let shouldUpdateLastCheckin = false;
    let balanceMicro: bigint | null = account.balanceMicro;
    let healthy: boolean | null = null;
    let healthError: string | null = null;
    let lastError: string | null = null;

    const cooldownMs = readJitterBound(
      account.pluginConfig,
      "checkin_cooldown_ms",
      this.checkinCooldownMs,
    );
    const lastCheckinMs = account.lastCheckinAt?.getTime();
    const withinCheckinCooldown =
      lastCheckinMs !== undefined &&
      Number.isFinite(lastCheckinMs) &&
      tsMs - lastCheckinMs < cooldownMs;

    if (withinCheckinCooldown) {
      logger.info(
        `[plugin-runner] Skipping checkIn for account "${account.name}": within cooldown window`,
        {
          account_id: account.id,
          plugin: pluginName,
          cooldown_ms: cooldownMs,
        },
      );
    } else {
      try {
        const checkInRes = await plugin.checkIn(account, ctx);
        checkedIn = checkInRes.checkedIn;
        if (checkInRes.checkedIn || checkInRes.alreadyCheckedIn) {
          shouldUpdateLastCheckin = true;
        }
        if (checkInRes.balanceMicro !== undefined && checkInRes.balanceMicro !== null) {
          balanceMicro = checkInRes.balanceMicro;
        }
        if (!checkInRes.ok) {
          lastError = checkInRes.message;
        }
      } catch (err) {
        lastError = err instanceof Error ? err.message : "checkIn threw";
        logger.warn(
          `[plugin-runner] checkIn error for account "${account.name}": ${lastError}`,
          { account_id: account.id, plugin: pluginName },
        );
      }
    }

    try {
      const balanceRes = await plugin.fetchBalance(account, ctx);
      if (balanceRes.ok && balanceRes.balanceMicro !== null) {
        balanceMicro = balanceRes.balanceMicro;
      } else if (!balanceRes.ok && !lastError) {
        lastError = balanceRes.message ?? "fetchBalance failed";
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : "fetchBalance threw";
      lastError = lastError ?? msg;
      logger.warn(
        `[plugin-runner] fetchBalance error for account "${account.name}": ${msg}`,
        { account_id: account.id, plugin: pluginName },
      );
    }

    try {
      const healthRes = await plugin.healthCheck(account, ctx);
      healthy = healthRes.ok;
      if (!healthRes.ok) {
        healthError = healthRes.message ?? `HTTP ${healthRes.statusCode}`;
        if (!lastError) {
          lastError = healthError;
        }
      }
    } catch (err) {
      healthy = false;
      const msg = err instanceof Error ? err.message : "healthCheck threw";
      healthError = msg;
      lastError = lastError ?? msg;
    }

    // Determine next status from balance threshold (never override manual "disabled").
    let nextStatus: AccountStatus = account.status;
    let reason: string | null = null;
    const threshold = account.lowBalanceThresholdMicro;

    if (account.status !== "disabled" && balanceMicro !== null && threshold !== null) {
      if (balanceMicro < threshold) {
        nextStatus = "low_balance";
        reason = `Balance ${balanceMicro.toString()} < threshold ${threshold.toString()}`;
      } else {
        nextStatus = "active";
        reason =
          account.status === "low_balance"
            ? checkedIn
              ? "Balance recovered after check-in"
              : "Balance recovered above threshold"
            : null;
      }
    }

    const patch: AccountStatePatch = {
      balanceMicro,
      status: nextStatus,
      lastError,
    };
    if (shouldUpdateLastCheckin) {
      patch.lastCheckinAt = new Date(tsMs);
    }
    await this.repo.updateAccountState(account.id, patch);

    let availabilityReason = reason ?? (lastError ? lastError : null);
    if (healthy === false) {
      const healthMsg = healthError ?? "health check failed";
      if (!availabilityReason) {
        availabilityReason = healthMsg;
      } else if (!availabilityReason.includes(healthMsg)) {
        availabilityReason = `${availabilityReason}; health_check_failed: ${healthMsg}`;
      }
    }

    const availability: AccountAvailability = {
      status: nextStatus,
      reason: availabilityReason,
      balance_micro: balanceMicro !== null ? bigintToSafeInt(balanceMicro) : null,
      circuit_open_until_ms: null,
    };
    await this.publisher.setAccountAvailability(account.id, availability);
    const version = await this.versionCounter();
    await this.publisher.publishInvalidate({
      event: "account_availability",
      entity_id: account.id,
      version,
      ts_ms: tsMs,
    });

    return {
      accountId: account.id,
      pluginName,
      skipped: false,
      jitterMs,
      previousStatus: account.status,
      nextStatus,
      balanceMicro,
      checkedIn,
      healthy,
      reason: availability.reason,
    };
  }

  async runOnce(signal?: AbortSignal): Promise<AccountCycleOutcome[]> {
    const accounts = await this.repo.listAccounts();
    const activeAccounts = accounts.filter(
      (account) => account.status !== "disabled",
    );
    if (activeAccounts.length === 0 || signal?.aborted) {
      return [];
    }

    const outcomes: Array<AccountCycleOutcome | undefined> = new Array(
      activeAccounts.length,
    );
    let nextIndex = 0;
    const workerCount = Math.min(this.concurrency, activeAccounts.length);

    const workers = Array.from({ length: workerCount }, async () => {
      while (!signal?.aborted) {
        const currentIndex = nextIndex;
        nextIndex += 1;
        if (currentIndex >= activeAccounts.length) {
          break;
        }
        const account = activeAccounts[currentIndex]!;
        outcomes[currentIndex] = await this.runAccountCycle(account, signal);
      }
    });

    await Promise.all(workers);
    return outcomes.filter(
      (outcome): outcome is AccountCycleOutcome => outcome !== undefined,
    );
  }

  startScheduler(): void {
    if (this.abortController) {
      return;
    }
    const controller = new AbortController();
    this.abortController = controller;

    void (async () => {
      while (!controller.signal.aborted) {
        try {
          await this.runOnce(controller.signal);
        } catch (err) {
          if (!controller.signal.aborted) {
            this.baseLogger.error("[plugin-runner] Scheduler iteration failed", {
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }
        try {
          await this.sleep(this.defaultIntervalMs, controller.signal);
        } catch {
          break;
        }
      }
    })();
  }

  stop(): void {
    this.abortController?.abort();
    this.abortController = null;
  }
}
