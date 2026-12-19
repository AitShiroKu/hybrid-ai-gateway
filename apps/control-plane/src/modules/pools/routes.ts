import { Elysia } from "elysia";
import { z } from "zod";
import { decryptSecret, encryptSecret, maskSecret } from "@gateway/db";
import {
  ACCOUNT_STATUSES,
  bigintToSafeInt,
  CreatePoolRequestSchema,
  CreateProxyRequestSchema,
  CreateUpstreamAccountRequestSchema,
  NonNegIntStringSchema,
  PROTOCOLS,
  PROVIDER_TYPES,
  ROUTING_STRATEGIES,
  TURN_GUARD_STRATEGIES,
  ModelPricingJsonSchema,
  type AccountStatus,
  type ProviderPluginConfig,
} from "@gateway/shared-types";
import {
  authenticateRequest,
  hasRole,
  requireAdmin,
  requireRole,
} from "../../lib/auth-guard";
import {
  assertUuid,
  parseOptionalBigInt,
  parsePagination,
  toIsoOrNull,
} from "../../lib/db-utils";
import { badRequest, handleRouteError, notFound } from "../../lib/errors";
import type { RedisSyncService } from "../../lib/redis-sync";
import {
  toRequestLogDTO,
  type PoolRecord,
  type PoolsRepository,
  type ProxyRecord,
  type TurnGuardPolicyRecord,
  type UpstreamAccountRecord,
} from "./repository";

const UpdatePoolSchema = z.object({
  name: z.string().min(1).max(128).optional(),
  description: z.string().max(512).nullable().optional(),
  routing_strategy: z.enum(ROUTING_STRATEGIES).optional(),
  sticky_ttl_seconds: z.number().int().positive().optional(),
  turn_guard_policy_id: z.string().uuid().nullable().optional(),
  status: z.enum(["active", "disabled"]).optional(),
});

const UpdateAccountSchema = z.object({
  pool_id: z.string().uuid().optional(),
  name: z.string().min(1).max(128).optional(),
  provider_type: z.enum(PROVIDER_TYPES).optional(),
  protocol: z.enum(PROTOCOLS).optional(),
  base_url: z.string().url().optional(),
  api_key: z.string().min(1).optional(),
  proxy_id: z.string().uuid().nullable().optional(),
  supported_models: z.array(z.string().min(1)).optional(),
  model_aliases: z.record(z.string(), z.string()).optional(),
  pricing_per_1m_micro: z.record(z.string(), ModelPricingJsonSchema).optional(),
  extra_headers: z.record(z.string(), z.string()).optional(),
  plugin_config: z.record(z.string(), z.unknown()).optional(),
  weight: z.number().int().nonnegative().optional(),
  priority: z.number().int().nonnegative().optional(),
  status: z.enum(ACCOUNT_STATUSES).optional(),
  low_balance_threshold_micro: NonNegIntStringSchema.nullable().optional(),
});

const UpdateProxySchema = z.object({
  name: z.string().min(1).max(128).optional(),
  protocol: z.enum(["http", "https", "socks5", "socks5h"]).optional(),
  host: z.string().min(1).max(255).optional(),
  port: z.number().int().min(1).max(65535).optional(),
  username: z.string().max(255).nullable().optional(),
  password: z.string().max(1024).nullable().optional(),
  region: z.string().max(64).nullable().optional(),
  status: z.enum(["active", "degraded", "disabled"]).optional(),
});

const CreateTurnGuardPolicySchema = z.object({
  name: z.string().min(1).max(128),
  description: z.string().max(512).nullable().optional(),
  enabled: z.boolean().default(true),
  max_turns: z.number().int().positive().max(1000).default(40),
  max_input_tokens: z.number().int().positive().max(2_000_000).default(120_000),
  strategy: z.enum(TURN_GUARD_STRATEGIES).default("head_tail"),
  preserve_system_messages: z.boolean().default(true),
  preserve_tool_pairs: z.boolean().default(true),
  keep_head_turns: z.number().int().nonnegative().max(100).default(2),
  keep_tail_turns: z.number().int().positive().max(500).default(16),
  is_default: z.boolean().default(false),
});

const UpdateTurnGuardPolicySchema = CreateTurnGuardPolicySchema.partial();

export interface AccountCheckinResult {
  status: AccountStatus;
  balance_micro: bigint | null;
  latency_ms: number;
  reason: string | null;
}

export type AccountProbeFn = (
  account: UpstreamAccountRecord,
  decryptedApiKey: string,
) => Promise<AccountCheckinResult>;

function sanitizePluginConfigForStorage(
  pluginConfig: ProviderPluginConfig,
  secretEncryptionKey: string,
  previous?: ProviderPluginConfig,
): ProviderPluginConfig {
  const next: ProviderPluginConfig = { ...pluginConfig };
  const rawToken = next.checkin_token;
  if (typeof rawToken === "string" && rawToken.length > 0) {
    next.checkin_token_encrypted = encryptSecret(rawToken, secretEncryptionKey);
    delete next.checkin_token;
  } else if (
    rawToken === undefined &&
    previous &&
    typeof previous.checkin_token_encrypted === "string" &&
    next.checkin_token_encrypted === undefined
  ) {
    next.checkin_token_encrypted = previous.checkin_token_encrypted;
  }
  return next;
}

function maskPluginConfigForResponse(
  pluginConfig: ProviderPluginConfig,
  secretEncryptionKey: string,
): ProviderPluginConfig {
  const masked: ProviderPluginConfig = { ...pluginConfig };
  delete masked.checkin_token;
  const enc = masked.checkin_token_encrypted;
  if (typeof enc === "string" && enc.length > 0) {
    delete masked.checkin_token_encrypted;
    masked.has_checkin_token = true;
    try {
      masked.checkin_token_masked = maskSecret(
        decryptSecret(enc, secretEncryptionKey),
      );
    } catch {
      masked.checkin_token_masked = "****";
    }
  } else {
    masked.has_checkin_token = false;
  }
  return masked;
}

function toPoolDTO(row: PoolRecord) {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    routing_strategy: row.routingStrategy,
    sticky_ttl_seconds: row.stickyTtlSeconds,
    turn_guard_policy_id: row.turnGuardPolicyId,
    status: row.status,
    metadata: row.metadata,
    created_at: row.createdAt.toISOString(),
    updated_at: row.updatedAt.toISOString(),
  };
}

function toAccountDTO(
  row: UpstreamAccountRecord,
  secretEncryptionKey: string,
) {
  let apiKeyMasked = "****";
  try {
    apiKeyMasked = maskSecret(
      decryptSecret(row.apiKeyEncrypted, secretEncryptionKey),
    );
  } catch {
    apiKeyMasked = "****";
  }

  return {
    id: row.id,
    pool_id: row.poolId,
    name: row.name,
    provider_type: row.providerType,
    protocol: row.protocol,
    base_url: row.baseUrl,
    api_key_masked: apiKeyMasked,
    proxy_id: row.proxyId,
    supported_models: row.supportedModels,
    model_aliases: row.modelAliases,
    pricing_per_1m_micro: row.pricingPer1mMicro,
    extra_headers: row.extraHeaders,
    plugin_config: maskPluginConfigForResponse(
      row.pluginConfig,
      secretEncryptionKey,
    ),
    weight: row.weight,
    priority: row.priority,
    status: row.status,
    balance_micro: row.balanceMicro === null ? null : row.balanceMicro.toString(),
    low_balance_threshold_micro:
      row.lowBalanceThresholdMicro === null
        ? null
        : row.lowBalanceThresholdMicro.toString(),
    circuit_open_until: toIsoOrNull(row.circuitOpenUntil),
    last_checkin_at: toIsoOrNull(row.lastCheckinAt),
    last_error: row.lastError,
    created_at: row.createdAt.toISOString(),
    updated_at: row.updatedAt.toISOString(),
  };
}

function toProxyDTO(row: ProxyRecord) {
  return {
    id: row.id,
    name: row.name,
    protocol: row.protocol,
    host: row.host,
    port: row.port,
    username: row.username,
    has_password: Boolean(row.passwordEncrypted),
    password_masked: row.passwordEncrypted ? "****" : null,
    region: row.region,
    status: row.status,
    last_checked_at: toIsoOrNull(row.lastCheckedAt),
    latency_ms: row.latencyMs,
    created_at: row.createdAt.toISOString(),
    updated_at: row.updatedAt.toISOString(),
  };
}

function toTurnGuardPolicyDTO(row: TurnGuardPolicyRecord) {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    enabled: row.enabled,
    max_turns: row.maxTurns,
    max_input_tokens: row.maxInputTokens,
    strategy: row.strategy,
    preserve_system_messages: row.preserveSystemMessages,
    preserve_tool_pairs: row.preserveToolPairs,
    keep_head_turns: row.keepHeadTurns,
    keep_tail_turns: row.keepTailTurns,
    is_default: row.isDefault,
    created_at: row.createdAt.toISOString(),
    updated_at: row.updatedAt.toISOString(),
  };
}

async function defaultAccountProbe(
  account: UpstreamAccountRecord,
  decryptedApiKey: string,
): Promise<AccountCheckinResult> {
  const started = Date.now();
  const base = account.baseUrl.replace(/\/+$/, "").replace(/\/v1$/i, "");
  const probeUrl = `${base}/v1/models`;
  const headers: Record<string, string> = { ...account.extraHeaders };
  if (account.protocol === "anthropic_messages") {
    headers["x-api-key"] = decryptedApiKey;
    headers["anthropic-version"] = headers["anthropic-version"] ?? "2023-06-01";
  } else {
    headers.authorization = `Bearer ${decryptedApiKey}`;
  }

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5_000);
    const res = await fetch(probeUrl, {
      method: "GET",
      headers,
      signal: controller.signal,
    }).finally(() => clearTimeout(timer));

    const latencyMs = Math.max(0, Date.now() - started);
    if (res.ok) {
      return {
        status: "active",
        balance_micro: account.balanceMicro,
        latency_ms: latencyMs,
        reason: null,
      };
    }
    if (res.status === 402) {
      return {
        status: "low_balance",
        balance_micro: account.balanceMicro,
        latency_ms: latencyMs,
        reason: `Upstream returned HTTP ${res.status}`,
      };
    }
    if (res.status === 429 || res.status >= 500) {
      return {
        status: "cooldown",
        balance_micro: account.balanceMicro,
        latency_ms: latencyMs,
        reason: `Upstream returned HTTP ${res.status}`,
      };
    }
    return {
      status: account.status,
      balance_micro: account.balanceMicro,
      latency_ms: latencyMs,
      reason: `Probe returned HTTP ${res.status}`,
    };
  } catch (err) {
    return {
      status: "cooldown",
      balance_micro: account.balanceMicro,
      latency_ms: Math.max(0, Date.now() - started),
      reason: err instanceof Error ? err.message : "Probe request failed",
    };
  }
}

export interface PoolsRoutesDeps {
  repo: PoolsRepository;
  redisSync: RedisSyncService;
  jwtSecret: string;
  secretEncryptionKey: string;
  accountProbe?: AccountProbeFn;
}

export function createPoolsRoutes(deps: PoolsRoutesDeps) {
  const probe = deps.accountProbe ?? defaultAccountProbe;

  async function refreshSnapshot(): Promise<void> {
    const data = await deps.repo.loadSnapshotData();
    await deps.redisSync.publishPoolsSnapshot(data);
  }

  return new Elysia({ name: "pools-admin-observability" })
    // ── Pools CRUD ──────────────────────────────────────────────────────────
    .get("/api/admin/pools", async ({ headers, set }) => {
      try {
        const claims = await authenticateRequest(headers, deps.jwtSecret);
        requireAdmin(claims);
        const rows = await deps.repo.listPools();
        return { items: rows.map(toPoolDTO) };
      } catch (err) {
        return handleRouteError(err, set);
      }
    })
    .post("/api/admin/pools", async ({ headers, body, set }) => {
      try {
        const claims = await authenticateRequest(headers, deps.jwtSecret);
        requireAdmin(claims);
        const parsed = CreatePoolRequestSchema.safeParse(body);
        if (!parsed.success) {
          throw badRequest("Invalid pool payload", {
            issues: parsed.error.issues,
          });
        }
        const created = await deps.repo.createPool({
          name: parsed.data.name.trim(),
          description: parsed.data.description ?? null,
          routingStrategy: parsed.data.routing_strategy,
          stickyTtlSeconds: parsed.data.sticky_ttl_seconds,
          turnGuardPolicyId: parsed.data.turn_guard_policy_id ?? null,
          status: parsed.data.status,
        });
        await refreshSnapshot();
        set.status = 201;
        return { pool: toPoolDTO(created) };
      } catch (err) {
        return handleRouteError(err, set);
      }
    })
    .patch("/api/admin/pools/:id", async ({ headers, params, body, set }) => {
      try {
        const claims = await authenticateRequest(headers, deps.jwtSecret);
        requireAdmin(claims);
        const id = assertUuid(params.id, "id");
        const parsed = UpdatePoolSchema.safeParse(body);
        if (!parsed.success) {
          throw badRequest("Invalid pool update payload", {
            issues: parsed.error.issues,
          });
        }
        const updated = await deps.repo.updatePool(id, {
          name: parsed.data.name?.trim(),
          description: parsed.data.description,
          routingStrategy: parsed.data.routing_strategy,
          stickyTtlSeconds: parsed.data.sticky_ttl_seconds,
          turnGuardPolicyId: parsed.data.turn_guard_policy_id,
          status: parsed.data.status,
        });
        if (!updated) throw notFound("Pool not found");
        await refreshSnapshot();
        return { pool: toPoolDTO(updated) };
      } catch (err) {
        return handleRouteError(err, set);
      }
    })
    .delete("/api/admin/pools/:id", async ({ headers, params, set }) => {
      try {
        const claims = await authenticateRequest(headers, deps.jwtSecret);
        requireAdmin(claims);
        const id = assertUuid(params.id, "id");
        const deleted = await deps.repo.deletePool(id);
        if (!deleted) throw notFound("Pool not found");
        await refreshSnapshot();
        return { deleted: true, id };
      } catch (err) {
        return handleRouteError(err, set);
      }
    })

    // ── Upstream Accounts CRUD & Check-In ───────────────────────────────────
    .get("/api/admin/accounts", async ({ headers, set }) => {
      try {
        const claims = await authenticateRequest(headers, deps.jwtSecret);
        requireAdmin(claims);
        const rows = await deps.repo.listAccounts();
        return {
          items: rows.map((row) => toAccountDTO(row, deps.secretEncryptionKey)),
        };
      } catch (err) {
        return handleRouteError(err, set);
      }
    })
    .post("/api/admin/accounts", async ({ headers, body, set }) => {
      try {
        const claims = await authenticateRequest(headers, deps.jwtSecret);
        requireAdmin(claims);
        const parsed = CreateUpstreamAccountRequestSchema.safeParse(body);
        if (!parsed.success) {
          throw badRequest("Invalid upstream account payload", {
            issues: parsed.error.issues,
          });
        }
        const apiKeyEncrypted = encryptSecret(
          parsed.data.api_key,
          deps.secretEncryptionKey,
        );
        const pluginConfig = sanitizePluginConfigForStorage(
          parsed.data.plugin_config,
          deps.secretEncryptionKey,
        );
        const created = await deps.repo.createAccount({
          poolId: parsed.data.pool_id,
          name: parsed.data.name.trim(),
          providerType: parsed.data.provider_type,
          protocol: parsed.data.protocol,
          baseUrl: parsed.data.base_url.trim().replace(/\/+$/, ""),
          apiKeyEncrypted,
          proxyId: parsed.data.proxy_id ?? null,
          supportedModels: parsed.data.supported_models,
          modelAliases: parsed.data.model_aliases,
          pricingPer1mMicro: parsed.data.pricing_per_1m_micro,
          extraHeaders: parsed.data.extra_headers,
          pluginConfig,
          weight: parsed.data.weight,
          priority: parsed.data.priority,
          status: parsed.data.status,
          lowBalanceThresholdMicro: parseOptionalBigInt(
            parsed.data.low_balance_threshold_micro,
            "low_balance_threshold_micro",
          ),
        });
        await refreshSnapshot();
        set.status = 201;
        return { account: toAccountDTO(created, deps.secretEncryptionKey) };
      } catch (err) {
        return handleRouteError(err, set);
      }
    })
    .patch("/api/admin/accounts/:id", async ({ headers, params, body, set }) => {
      try {
        const claims = await authenticateRequest(headers, deps.jwtSecret);
        requireAdmin(claims);
        const id = assertUuid(params.id, "id");
        const parsed = UpdateAccountSchema.safeParse(body);
        if (!parsed.success) {
          throw badRequest("Invalid upstream account update payload", {
            issues: parsed.error.issues,
          });
        }
        const existing = await deps.repo.findAccountById(id);
        if (!existing) throw notFound("Upstream account not found");

        const updated = await deps.repo.updateAccount(id, {
          poolId: parsed.data.pool_id,
          name: parsed.data.name?.trim(),
          providerType: parsed.data.provider_type,
          protocol: parsed.data.protocol,
          baseUrl: parsed.data.base_url?.trim().replace(/\/+$/, ""),
          apiKeyEncrypted:
            parsed.data.api_key !== undefined
              ? encryptSecret(parsed.data.api_key, deps.secretEncryptionKey)
              : undefined,
          proxyId: parsed.data.proxy_id,
          supportedModels: parsed.data.supported_models,
          modelAliases: parsed.data.model_aliases,
          pricingPer1mMicro: parsed.data.pricing_per_1m_micro,
          extraHeaders: parsed.data.extra_headers,
          pluginConfig:
            parsed.data.plugin_config !== undefined
              ? sanitizePluginConfigForStorage(
                  parsed.data.plugin_config,
                  deps.secretEncryptionKey,
                  existing.pluginConfig,
                )
              : undefined,
          weight: parsed.data.weight,
          priority: parsed.data.priority,
          status: parsed.data.status,
          lowBalanceThresholdMicro:
            parsed.data.low_balance_threshold_micro === undefined
              ? undefined
              : parseOptionalBigInt(
                  parsed.data.low_balance_threshold_micro,
                  "low_balance_threshold_micro",
                ),
        });
        if (!updated) throw notFound("Upstream account not found");
        await refreshSnapshot();
        return { account: toAccountDTO(updated, deps.secretEncryptionKey) };
      } catch (err) {
        return handleRouteError(err, set);
      }
    })
    .delete("/api/admin/accounts/:id", async ({ headers, params, set }) => {
      try {
        const claims = await authenticateRequest(headers, deps.jwtSecret);
        requireAdmin(claims);
        const id = assertUuid(params.id, "id");
        const deleted = await deps.repo.deleteAccount(id);
        if (!deleted) throw notFound("Upstream account not found");
        await refreshSnapshot();
        return { deleted: true, id };
      } catch (err) {
        return handleRouteError(err, set);
      }
    })
    .post("/api/admin/accounts/:id/checkin", async ({ headers, params, set }) => {
      try {
        const claims = await authenticateRequest(headers, deps.jwtSecret);
        requireAdmin(claims);
        const id = assertUuid(params.id, "id");
        const account = await deps.repo.findAccountById(id);
        if (!account) throw notFound("Upstream account not found");

        const decryptedApiKey = decryptSecret(
          account.apiKeyEncrypted,
          deps.secretEncryptionKey,
        );
        const result = await probe(account, decryptedApiKey);

        await deps.repo.updateAccount(id, {
          status: result.status,
          balanceMicro: result.balance_micro,
          lastCheckinAt: new Date(),
          lastError: result.reason,
        });

        await deps.redisSync.syncAccountAvailability(id, {
          status: result.status,
          reason: result.reason,
          balance_micro:
            result.balance_micro === null
              ? null
              : bigintToSafeInt(result.balance_micro),
          circuit_open_until_ms: null,
        });

        return {
          account_id: id,
          status: result.status,
          balance_micro:
            result.balance_micro === null
              ? null
              : result.balance_micro.toString(),
          latency_ms: result.latency_ms,
          reason: result.reason,
        };
      } catch (err) {
        return handleRouteError(err, set);
      }
    })

    // ── Proxies CRUD ────────────────────────────────────────────────────────
    .get("/api/admin/proxies", async ({ headers, set }) => {
      try {
        const claims = await authenticateRequest(headers, deps.jwtSecret);
        requireAdmin(claims);
        const rows = await deps.repo.listProxies();
        return { items: rows.map(toProxyDTO) };
      } catch (err) {
        return handleRouteError(err, set);
      }
    })
    .post("/api/admin/proxies", async ({ headers, body, set }) => {
      try {
        const claims = await authenticateRequest(headers, deps.jwtSecret);
        requireAdmin(claims);
        const parsed = CreateProxyRequestSchema.safeParse(body);
        if (!parsed.success) {
          throw badRequest("Invalid proxy payload", {
            issues: parsed.error.issues,
          });
        }
        const passwordEncrypted = parsed.data.password
          ? encryptSecret(parsed.data.password, deps.secretEncryptionKey)
          : null;
        const created = await deps.repo.createProxy({
          name: parsed.data.name.trim(),
          protocol: parsed.data.protocol,
          host: parsed.data.host.trim(),
          port: parsed.data.port,
          username: parsed.data.username ?? null,
          passwordEncrypted,
          region: parsed.data.region ?? null,
          status: parsed.data.status,
        });
        await refreshSnapshot();
        set.status = 201;
        return { proxy: toProxyDTO(created) };
      } catch (err) {
        return handleRouteError(err, set);
      }
    })
    .patch("/api/admin/proxies/:id", async ({ headers, params, body, set }) => {
      try {
        const claims = await authenticateRequest(headers, deps.jwtSecret);
        requireAdmin(claims);
        const id = assertUuid(params.id, "id");
        const parsed = UpdateProxySchema.safeParse(body);
        if (!parsed.success) {
          throw badRequest("Invalid proxy update payload", {
            issues: parsed.error.issues,
          });
        }
        const passwordEncrypted =
          parsed.data.password === undefined
            ? undefined
            : parsed.data.password === null || parsed.data.password === ""
              ? null
              : encryptSecret(parsed.data.password, deps.secretEncryptionKey);

        const updated = await deps.repo.updateProxy(id, {
          name: parsed.data.name?.trim(),
          protocol: parsed.data.protocol,
          host: parsed.data.host?.trim(),
          port: parsed.data.port,
          username: parsed.data.username,
          passwordEncrypted,
          region: parsed.data.region,
          status: parsed.data.status,
        });
        if (!updated) throw notFound("Proxy not found");
        await refreshSnapshot();
        return { proxy: toProxyDTO(updated) };
      } catch (err) {
        return handleRouteError(err, set);
      }
    })
    .delete("/api/admin/proxies/:id", async ({ headers, params, set }) => {
      try {
        const claims = await authenticateRequest(headers, deps.jwtSecret);
        requireAdmin(claims);
        const id = assertUuid(params.id, "id");
        const deleted = await deps.repo.deleteProxy(id);
        if (!deleted) throw notFound("Proxy not found");
        await refreshSnapshot();
        return { deleted: true, id };
      } catch (err) {
        return handleRouteError(err, set);
      }
    })

    // ── Turn-Guard Policies CRUD ────────────────────────────────────────────
    .get("/api/admin/turn-guard-policies", async ({ headers, set }) => {
      try {
        const claims = await authenticateRequest(headers, deps.jwtSecret);
        requireAdmin(claims);
        const rows = await deps.repo.listTurnGuardPolicies();
        return { items: rows.map(toTurnGuardPolicyDTO) };
      } catch (err) {
        return handleRouteError(err, set);
      }
    })
    .post("/api/admin/turn-guard-policies", async ({ headers, body, set }) => {
      try {
        const claims = await authenticateRequest(headers, deps.jwtSecret);
        requireAdmin(claims);
        const parsed = CreateTurnGuardPolicySchema.safeParse(body);
        if (!parsed.success) {
          throw badRequest("Invalid turn-guard policy payload", {
            issues: parsed.error.issues,
          });
        }
        const created = await deps.repo.createTurnGuardPolicy({
          name: parsed.data.name.trim(),
          description: parsed.data.description ?? null,
          enabled: parsed.data.enabled,
          maxTurns: parsed.data.max_turns,
          maxInputTokens: parsed.data.max_input_tokens,
          strategy: parsed.data.strategy,
          preserveSystemMessages: parsed.data.preserve_system_messages,
          preserveToolPairs: parsed.data.preserve_tool_pairs,
          keepHeadTurns: parsed.data.keep_head_turns,
          keepTailTurns: parsed.data.keep_tail_turns,
          isDefault: parsed.data.is_default,
        });
        await refreshSnapshot();
        set.status = 201;
        return { policy: toTurnGuardPolicyDTO(created) };
      } catch (err) {
        return handleRouteError(err, set);
      }
    })
    .patch(
      "/api/admin/turn-guard-policies/:id",
      async ({ headers, params, body, set }) => {
        try {
          const claims = await authenticateRequest(headers, deps.jwtSecret);
          requireAdmin(claims);
          const id = assertUuid(params.id, "id");
          const parsed = UpdateTurnGuardPolicySchema.safeParse(body);
          if (!parsed.success) {
            throw badRequest("Invalid turn-guard policy update payload", {
              issues: parsed.error.issues,
            });
          }
          const updated = await deps.repo.updateTurnGuardPolicy(id, {
            name: parsed.data.name?.trim(),
            description: parsed.data.description,
            enabled: parsed.data.enabled,
            maxTurns: parsed.data.max_turns,
            maxInputTokens: parsed.data.max_input_tokens,
            strategy: parsed.data.strategy,
            preserveSystemMessages: parsed.data.preserve_system_messages,
            preserveToolPairs: parsed.data.preserve_tool_pairs,
            keepHeadTurns: parsed.data.keep_head_turns,
            keepTailTurns: parsed.data.keep_tail_turns,
            isDefault: parsed.data.is_default,
          });
          if (!updated) throw notFound("Turn-guard policy not found");
          await refreshSnapshot();
          return { policy: toTurnGuardPolicyDTO(updated) };
        } catch (err) {
          return handleRouteError(err, set);
        }
      },
    )
    .delete(
      "/api/admin/turn-guard-policies/:id",
      async ({ headers, params, set }) => {
        try {
          const claims = await authenticateRequest(headers, deps.jwtSecret);
          requireAdmin(claims);
          const id = assertUuid(params.id, "id");
          const deleted = await deps.repo.deleteTurnGuardPolicy(id);
          if (!deleted) throw notFound("Turn-guard policy not found");
          await refreshSnapshot();
          return { deleted: true, id };
        } catch (err) {
          return handleRouteError(err, set);
        }
      },
    )

    // ── Observability: Logs & Analytics (team-scoped; admin sees all) ───────
    .get("/api/logs", async ({ headers, query, set }) => {
      try {
        const claims = await authenticateRequest(headers, deps.jwtSecret);
        requireRole(claims, "viewer");
        const { limit, offset } = parsePagination({
          limit: typeof query.limit === "string" ? query.limit : undefined,
          offset: typeof query.offset === "string" ? query.offset : undefined,
        });

        const isAdmin = hasRole(claims.role, "admin");
        const requestedTeamId =
          typeof query.team_id === "string" && query.team_id.length > 0
            ? assertUuid(query.team_id, "team_id")
            : undefined;
        const effectiveTeamId = isAdmin ? requestedTeamId : claims.teamId;

        const statusCodeRaw =
          typeof query.status_code === "string" && query.status_code.length > 0
            ? query.status_code
            : undefined;
        if (statusCodeRaw && !/^\d+$/.test(statusCodeRaw)) {
          throw badRequest("status_code must be an integer");
        }
        const fromMsRaw =
          typeof query.from_ms === "string" && query.from_ms.length > 0
            ? query.from_ms
            : undefined;
        const toMsRaw =
          typeof query.to_ms === "string" && query.to_ms.length > 0
            ? query.to_ms
            : undefined;
        if ((fromMsRaw && !/^\d+$/.test(fromMsRaw)) || (toMsRaw && !/^\d+$/.test(toMsRaw))) {
          throw badRequest("from_ms and to_ms must be epoch ms integers");
        }

        const virtualKeyId =
          typeof query.virtual_key_id === "string" &&
          query.virtual_key_id.length > 0
            ? assertUuid(query.virtual_key_id, "virtual_key_id")
            : undefined;

        const result = await deps.repo.listRequestLogs({
          teamId: effectiveTeamId,
          model:
            typeof query.model === "string" && query.model.length > 0
              ? query.model
              : undefined,
          statusCode: statusCodeRaw ? Number(statusCodeRaw) : undefined,
          virtualKeyId,
          fromMs: fromMsRaw ? Number(fromMsRaw) : undefined,
          toMs: toMsRaw ? Number(toMsRaw) : undefined,
          limit,
          offset,
        });

        return {
          items: result.items.map(toRequestLogDTO),
          total: result.total,
        };
      } catch (err) {
        return handleRouteError(err, set);
      }
    })
    .get("/api/analytics/summary", async ({ headers, query, set }) => {
      try {
        const claims = await authenticateRequest(headers, deps.jwtSecret);
        requireRole(claims, "viewer");
        const rawWindow =
          typeof query.window === "string" ? query.window : "24h";
        if (rawWindow !== "24h" && rawWindow !== "7d" && rawWindow !== "30d") {
          throw badRequest("window must be one of 24h, 7d, 30d");
        }
        const isAdmin = hasRole(claims.role, "admin");
        const requestedTeamId =
          typeof query.team_id === "string" && query.team_id.length > 0
            ? assertUuid(query.team_id, "team_id")
            : undefined;
        const effectiveTeamId = isAdmin ? requestedTeamId : claims.teamId;

        return await deps.repo.getAnalyticsSummary(rawWindow, effectiveTeamId);
      } catch (err) {
        return handleRouteError(err, set);
      }
    });
}
