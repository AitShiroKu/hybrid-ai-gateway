import type {
  AccountStatus,
  AnalyticsSummaryResponse,
  GuardrailAction,
  ModelPricingJson,
  Protocol,
  ProviderPluginConfig,
  ProviderType,
  RequestLogDTO,
  RoutingStrategy,
  TurnGuardStrategy,
} from "@gateway/shared-types";
import type { SnapshotSourceData } from "../../lib/redis-sync";
import { toIsoOrNull } from "../../lib/db-utils";
import type { PgClient } from "../auth/repository";

export interface PoolRecord {
  id: string;
  name: string;
  description: string | null;
  routingStrategy: RoutingStrategy;
  stickyTtlSeconds: number;
  turnGuardPolicyId: string | null;
  status: "active" | "disabled";
  metadata: Record<string, unknown>;
  createdAt: Date;
  updatedAt: Date;
}

export interface UpstreamAccountRecord {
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
  lastCheckinAt: Date | null;
  lastError: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface ProxyRecord {
  id: string;
  name: string;
  protocol: "http" | "https" | "socks5" | "socks5h";
  host: string;
  port: number;
  username: string | null;
  passwordEncrypted: string | null;
  region: string | null;
  status: "active" | "degraded" | "disabled";
  lastCheckedAt: Date | null;
  latencyMs: number | null;
  metadata: Record<string, unknown>;
  createdAt: Date;
  updatedAt: Date;
}

export interface TurnGuardPolicyRecord {
  id: string;
  name: string;
  description: string | null;
  enabled: boolean;
  maxTurns: number;
  maxInputTokens: number;
  strategy: TurnGuardStrategy;
  preserveSystemMessages: boolean;
  preserveToolPairs: boolean;
  keepHeadTurns: number;
  keepTailTurns: number;
  isDefault: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export interface RequestLogRecord {
  id: string;
  requestId: string;
  holdId: string | null;
  teamId: string;
  virtualKeyId: string;
  poolId: string | null;
  upstreamAccountId: string | null;
  clientProtocol: Protocol;
  upstreamProtocol: Protocol;
  modelRequested: string;
  modelServed: string | null;
  statusCode: number;
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
  estimatedHoldMicro: bigint;
  actualCostMicro: bigint;
  latencyMs: number;
  ttftMs: number | null;
  turnGuardTriggered: boolean;
  turnGuardTurnsBefore: number;
  turnGuardTurnsAfter: number;
  guardrailAction: GuardrailAction;
  errorCode: string | null;
  createdAt: Date;
}

export interface LogsFilter {
  teamId?: string;
  model?: string;
  statusCode?: number;
  virtualKeyId?: string;
  fromMs?: number;
  toMs?: number;
  limit: number;
  offset: number;
}

export interface PoolsRepository {
  listPools(): Promise<PoolRecord[]>;
  findPoolById(id: string): Promise<PoolRecord | null>;
  createPool(input: {
    name: string;
    description: string | null;
    routingStrategy: RoutingStrategy;
    stickyTtlSeconds: number;
    turnGuardPolicyId: string | null;
    status: "active" | "disabled";
  }): Promise<PoolRecord>;
  updatePool(
    id: string,
    patch: Partial<{
      name: string;
      description: string | null;
      routingStrategy: RoutingStrategy;
      stickyTtlSeconds: number;
      turnGuardPolicyId: string | null;
      status: "active" | "disabled";
    }>,
  ): Promise<PoolRecord | null>;
  deletePool(id: string): Promise<boolean>;

  listAccounts(): Promise<UpstreamAccountRecord[]>;
  findAccountById(id: string): Promise<UpstreamAccountRecord | null>;
  createAccount(input: {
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
    lowBalanceThresholdMicro: bigint | null;
  }): Promise<UpstreamAccountRecord>;
  updateAccount(
    id: string,
    patch: Partial<{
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
      lastCheckinAt: Date | null;
      lastError: string | null;
    }>,
  ): Promise<UpstreamAccountRecord | null>;
  deleteAccount(id: string): Promise<boolean>;

  listProxies(): Promise<ProxyRecord[]>;
  findProxyById(id: string): Promise<ProxyRecord | null>;
  createProxy(input: {
    name: string;
    protocol: "http" | "https" | "socks5" | "socks5h";
    host: string;
    port: number;
    username: string | null;
    passwordEncrypted: string | null;
    region: string | null;
    status: "active" | "degraded" | "disabled";
  }): Promise<ProxyRecord>;
  updateProxy(
    id: string,
    patch: Partial<{
      name: string;
      protocol: "http" | "https" | "socks5" | "socks5h";
      host: string;
      port: number;
      username: string | null;
      passwordEncrypted: string | null;
      region: string | null;
      status: "active" | "degraded" | "disabled";
    }>,
  ): Promise<ProxyRecord | null>;
  deleteProxy(id: string): Promise<boolean>;

  listTurnGuardPolicies(): Promise<TurnGuardPolicyRecord[]>;
  findTurnGuardPolicyById(id: string): Promise<TurnGuardPolicyRecord | null>;
  createTurnGuardPolicy(input: {
    name: string;
    description: string | null;
    enabled: boolean;
    maxTurns: number;
    maxInputTokens: number;
    strategy: TurnGuardStrategy;
    preserveSystemMessages: boolean;
    preserveToolPairs: boolean;
    keepHeadTurns: number;
    keepTailTurns: number;
    isDefault: boolean;
  }): Promise<TurnGuardPolicyRecord>;
  updateTurnGuardPolicy(
    id: string,
    patch: Partial<{
      name: string;
      description: string | null;
      enabled: boolean;
      maxTurns: number;
      maxInputTokens: number;
      strategy: TurnGuardStrategy;
      preserveSystemMessages: boolean;
      preserveToolPairs: boolean;
      keepHeadTurns: number;
      keepTailTurns: number;
      isDefault: boolean;
    }>,
  ): Promise<TurnGuardPolicyRecord | null>;
  deleteTurnGuardPolicy(id: string): Promise<boolean>;

  loadSnapshotData(): Promise<SnapshotSourceData>;

  listRequestLogs(
    filter: LogsFilter,
  ): Promise<{ items: RequestLogRecord[]; total: number }>;
  getAnalyticsSummary(
    window: "24h" | "7d" | "30d",
    teamId?: string,
  ): Promise<AnalyticsSummaryResponse>;
}

export function toRequestLogDTO(row: RequestLogRecord): RequestLogDTO {
  return {
    id: row.id,
    request_id: row.requestId,
    hold_id: row.holdId,
    team_id: row.teamId,
    virtual_key_id: row.virtualKeyId,
    pool_id: row.poolId,
    upstream_account_id: row.upstreamAccountId,
    client_protocol: row.clientProtocol,
    upstream_protocol: row.upstreamProtocol,
    model_requested: row.modelRequested,
    model_served: row.modelServed,
    status_code: row.statusCode,
    input_tokens: row.inputTokens,
    cached_tokens: row.cachedTokens,
    output_tokens: row.outputTokens,
    estimated_hold_micro: row.estimatedHoldMicro.toString(),
    actual_cost_micro: row.actualCostMicro.toString(),
    latency_ms: row.latencyMs,
    ttft_ms: row.ttftMs,
    turn_guard_triggered: row.turnGuardTriggered,
    turn_guard_turns_before: row.turnGuardTurnsBefore,
    turn_guard_turns_after: row.turnGuardTurnsAfter,
    guardrail_action: row.guardrailAction,
    error_code: row.errorCode,
    created_at: row.createdAt.toISOString(),
  };
}

/**
 * Pure integer analytics aggregation helper (zero IEEE-754 floats).
 */
export function computeAnalyticsSummary(
  window: "24h" | "7d" | "30d",
  logs: Pick<
    RequestLogRecord,
    | "modelRequested"
    | "statusCode"
    | "inputTokens"
    | "cachedTokens"
    | "outputTokens"
    | "actualCostMicro"
    | "latencyMs"
    | "turnGuardTriggered"
  >[],
): AnalyticsSummaryResponse {
  let totalRequests = 0;
  let successCount = 0;
  let totalInput = 0n;
  let totalCached = 0n;
  let totalOutput = 0n;
  let totalCost = 0n;
  let totalLatency = 0n;
  let turnGuardTriggers = 0;

  const byModelMap = new Map<
    string,
    { requests: number; input: bigint; output: bigint; cost: bigint }
  >();

  for (const row of logs) {
    totalRequests += 1;
    if (row.statusCode >= 200 && row.statusCode < 400) {
      successCount += 1;
    }
    const input = BigInt(row.inputTokens);
    const cached = BigInt(row.cachedTokens);
    const output = BigInt(row.outputTokens);
    totalInput += input;
    totalCached += cached;
    totalOutput += output;
    totalCost += row.actualCostMicro;
    totalLatency += BigInt(row.latencyMs);
    if (row.turnGuardTriggered) turnGuardTriggers += 1;

    const bucket = byModelMap.get(row.modelRequested) ?? {
      requests: 0,
      input: 0n,
      output: 0n,
      cost: 0n,
    };
    bucket.requests += 1;
    bucket.input += input;
    bucket.output += output;
    bucket.cost += row.actualCostMicro;
    byModelMap.set(row.modelRequested, bucket);
  }

  const successRateBps =
    totalRequests === 0
      ? 0
      : Number((BigInt(successCount) * 10_000n) / BigInt(totalRequests));
  const avgLatencyMs =
    totalRequests === 0 ? 0 : Number(totalLatency / BigInt(totalRequests));

  const byModel = [...byModelMap.entries()]
    .map(([model, agg]) => ({
      model,
      requests: agg.requests,
      input_tokens: agg.input.toString(),
      output_tokens: agg.output.toString(),
      cost_micro: agg.cost.toString(),
    }))
    .sort((a, b) => {
      const ca = BigInt(a.cost_micro);
      const cb = BigInt(b.cost_micro);
      if (cb > ca) return 1;
      if (cb < ca) return -1;
      return b.requests - a.requests;
    });

  return {
    window,
    total_requests: totalRequests,
    success_rate_bps: successRateBps,
    total_input_tokens: totalInput.toString(),
    total_cached_tokens: totalCached.toString(),
    total_output_tokens: totalOutput.toString(),
    total_cost_micro: totalCost.toString(),
    avg_latency_ms: avgLatencyMs,
    turn_guard_triggers: turnGuardTriggers,
    by_model: byModel,
  };
}

export function windowStartDate(
  window: "24h" | "7d" | "30d",
  nowMs: number = Date.now(),
): Date {
  const hours = window === "24h" ? 24 : window === "7d" ? 24 * 7 : 24 * 30;
  return new Date(nowMs - hours * 3_600_000);
}

function parseJsonCol<T>(val: T | string): T {
  return typeof val === "string" ? (JSON.parse(val) as T) : val;
}

function toDateOrNull(val: Date | string | null): Date | null {
  if (!val) return null;
  return val instanceof Date ? val : new Date(val);
}

function mapPool(r: Record<string, unknown>): PoolRecord {
  return {
    id: r.id as string,
    name: r.name as string,
    description: (r.description as string | null) ?? null,
    routingStrategy: r.routing_strategy as RoutingStrategy,
    stickyTtlSeconds: Number(r.sticky_ttl_seconds),
    turnGuardPolicyId: (r.turn_guard_policy_id as string | null) ?? null,
    status: r.status as "active" | "disabled",
    metadata: parseJsonCol<Record<string, unknown>>(
      (r.metadata as Record<string, unknown> | string) ?? {},
    ),
    createdAt: toDateOrNull(r.created_at as Date | string) ?? new Date(),
    updatedAt: toDateOrNull(r.updated_at as Date | string) ?? new Date(),
  };
}

function mapAccount(r: Record<string, unknown>): UpstreamAccountRecord {
  return {
    id: r.id as string,
    poolId: r.pool_id as string,
    name: r.name as string,
    providerType: r.provider_type as ProviderType,
    protocol: r.protocol as Protocol,
    baseUrl: r.base_url as string,
    apiKeyEncrypted: r.api_key_encrypted as string,
    proxyId: (r.proxy_id as string | null) ?? null,
    supportedModels: parseJsonCol<string[]>(r.supported_models as string[] | string),
    modelAliases: parseJsonCol<Record<string, string>>(
      r.model_aliases as Record<string, string> | string,
    ),
    pricingPer1mMicro: parseJsonCol<Record<string, ModelPricingJson>>(
      r.pricing_per_1m_micro as Record<string, ModelPricingJson> | string,
    ),
    extraHeaders: parseJsonCol<Record<string, string>>(
      r.extra_headers as Record<string, string> | string,
    ),
    pluginConfig: parseJsonCol<ProviderPluginConfig>(
      r.plugin_config as ProviderPluginConfig | string,
    ),
    weight: Number(r.weight),
    priority: Number(r.priority),
    status: r.status as AccountStatus,
    balanceMicro:
      r.balance_micro === null || r.balance_micro === undefined
        ? null
        : BigInt(r.balance_micro as string | bigint),
    lowBalanceThresholdMicro:
      r.low_balance_threshold_micro === null ||
      r.low_balance_threshold_micro === undefined
        ? null
        : BigInt(r.low_balance_threshold_micro as string | bigint),
    circuitOpenUntil: toDateOrNull(r.circuit_open_until as Date | string | null),
    lastCheckinAt: toDateOrNull(r.last_checkin_at as Date | string | null),
    lastError: (r.last_error as string | null) ?? null,
    createdAt: toDateOrNull(r.created_at as Date | string) ?? new Date(),
    updatedAt: toDateOrNull(r.updated_at as Date | string) ?? new Date(),
  };
}

function mapProxy(r: Record<string, unknown>): ProxyRecord {
  return {
    id: r.id as string,
    name: r.name as string,
    protocol: r.protocol as "http" | "https" | "socks5" | "socks5h",
    host: r.host as string,
    port: Number(r.port),
    username: (r.username as string | null) ?? null,
    passwordEncrypted: (r.password_encrypted as string | null) ?? null,
    region: (r.region as string | null) ?? null,
    status: r.status as "active" | "degraded" | "disabled",
    lastCheckedAt: toDateOrNull(r.last_checked_at as Date | string | null),
    latencyMs:
      r.latency_ms === null || r.latency_ms === undefined
        ? null
        : Number(r.latency_ms),
    metadata: parseJsonCol<Record<string, unknown>>(
      (r.metadata as Record<string, unknown> | string) ?? {},
    ),
    createdAt: toDateOrNull(r.created_at as Date | string) ?? new Date(),
    updatedAt: toDateOrNull(r.updated_at as Date | string) ?? new Date(),
  };
}

function mapPolicy(r: Record<string, unknown>): TurnGuardPolicyRecord {
  return {
    id: r.id as string,
    name: r.name as string,
    description: (r.description as string | null) ?? null,
    enabled: Boolean(r.enabled),
    maxTurns: Number(r.max_turns),
    maxInputTokens: Number(r.max_input_tokens),
    strategy: r.strategy as TurnGuardStrategy,
    preserveSystemMessages: Boolean(r.preserve_system_messages),
    preserveToolPairs: Boolean(r.preserve_tool_pairs),
    keepHeadTurns: Number(r.keep_head_turns),
    keepTailTurns: Number(r.keep_tail_turns),
    isDefault: Boolean(r.is_default),
    createdAt: toDateOrNull(r.created_at as Date | string) ?? new Date(),
    updatedAt: toDateOrNull(r.updated_at as Date | string) ?? new Date(),
  };
}

function mapRequestLog(r: Record<string, unknown>): RequestLogRecord {
  return {
    id: r.id as string,
    requestId: r.request_id as string,
    holdId: (r.hold_id as string | null) ?? null,
    teamId: r.team_id as string,
    virtualKeyId: r.virtual_key_id as string,
    poolId: (r.pool_id as string | null) ?? null,
    upstreamAccountId: (r.upstream_account_id as string | null) ?? null,
    clientProtocol: r.client_protocol as Protocol,
    upstreamProtocol: r.upstream_protocol as Protocol,
    modelRequested: r.model_requested as string,
    modelServed: (r.model_served as string | null) ?? null,
    statusCode: Number(r.status_code),
    inputTokens: Number(r.input_tokens),
    cachedTokens: Number(r.cached_tokens),
    outputTokens: Number(r.output_tokens),
    estimatedHoldMicro: BigInt(r.estimated_hold_micro as string | bigint),
    actualCostMicro: BigInt(r.actual_cost_micro as string | bigint),
    latencyMs: Number(r.latency_ms),
    ttftMs:
      r.ttft_ms === null || r.ttft_ms === undefined ? null : Number(r.ttft_ms),
    turnGuardTriggered: Boolean(r.turn_guard_triggered),
    turnGuardTurnsBefore: Number(r.turn_guard_turns_before),
    turnGuardTurnsAfter: Number(r.turn_guard_turns_after),
    guardrailAction: r.guardrail_action as GuardrailAction,
    errorCode: (r.error_code as string | null) ?? null,
    createdAt: toDateOrNull(r.created_at as Date | string) ?? new Date(),
  };
}

export class PostgresPoolsRepository implements PoolsRepository {
  constructor(private readonly sql: PgClient) {}

  async listPools(): Promise<PoolRecord[]> {
    const rows = await this.sql<Record<string, unknown>[]>`
      SELECT * FROM upstream_pools ORDER BY name ASC
    `;
    return rows.map(mapPool);
  }

  async findPoolById(id: string): Promise<PoolRecord | null> {
    const rows = await this.sql<Record<string, unknown>[]>`
      SELECT * FROM upstream_pools WHERE id = ${id} LIMIT 1
    `;
    return rows[0] ? mapPool(rows[0]) : null;
  }

  async createPool(input: {
    name: string;
    description: string | null;
    routingStrategy: RoutingStrategy;
    stickyTtlSeconds: number;
    turnGuardPolicyId: string | null;
    status: "active" | "disabled";
  }): Promise<PoolRecord> {
    const rows = await this.sql<Record<string, unknown>[]>`
      INSERT INTO upstream_pools (
        name, description, routing_strategy, sticky_ttl_seconds, turn_guard_policy_id, status
      ) VALUES (
        ${input.name},
        ${input.description},
        ${input.routingStrategy},
        ${input.stickyTtlSeconds},
        ${input.turnGuardPolicyId},
        ${input.status}
      )
      RETURNING *
    `;
    if (!rows[0]) throw new Error("Failed to insert pool");
    return mapPool(rows[0]);
  }

  async updatePool(
    id: string,
    patch: Partial<{
      name: string;
      description: string | null;
      routingStrategy: RoutingStrategy;
      stickyTtlSeconds: number;
      turnGuardPolicyId: string | null;
      status: "active" | "disabled";
    }>,
  ): Promise<PoolRecord | null> {
    const existing = await this.findPoolById(id);
    if (!existing) return null;
    const rows = await this.sql<Record<string, unknown>[]>`
      UPDATE upstream_pools
      SET
        name = ${patch.name ?? existing.name},
        description = ${patch.description !== undefined ? patch.description : existing.description},
        routing_strategy = ${patch.routingStrategy ?? existing.routingStrategy},
        sticky_ttl_seconds = ${patch.stickyTtlSeconds ?? existing.stickyTtlSeconds},
        turn_guard_policy_id = ${patch.turnGuardPolicyId !== undefined ? patch.turnGuardPolicyId : existing.turnGuardPolicyId},
        status = ${patch.status ?? existing.status},
        updated_at = NOW()
      WHERE id = ${id}
      RETURNING *
    `;
    return rows[0] ? mapPool(rows[0]) : null;
  }

  async deletePool(id: string): Promise<boolean> {
    const rows = await this.sql<{ id: string }[]>`
      DELETE FROM upstream_pools WHERE id = ${id} RETURNING id
    `;
    return rows.length > 0;
  }

  async listAccounts(): Promise<UpstreamAccountRecord[]> {
    const rows = await this.sql<Record<string, unknown>[]>`
      SELECT * FROM upstream_accounts ORDER BY priority DESC, name ASC
    `;
    return rows.map(mapAccount);
  }

  async findAccountById(id: string): Promise<UpstreamAccountRecord | null> {
    const rows = await this.sql<Record<string, unknown>[]>`
      SELECT * FROM upstream_accounts WHERE id = ${id} LIMIT 1
    `;
    return rows[0] ? mapAccount(rows[0]) : null;
  }

  async createAccount(input: {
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
    lowBalanceThresholdMicro: bigint | null;
  }): Promise<UpstreamAccountRecord> {
    const rows = await this.sql<Record<string, unknown>[]>`
      INSERT INTO upstream_accounts (
        pool_id, name, provider_type, protocol, base_url, api_key_encrypted,
        proxy_id, supported_models, model_aliases, pricing_per_1m_micro,
        extra_headers, plugin_config, weight, priority, status, low_balance_threshold_micro
      ) VALUES (
        ${input.poolId},
        ${input.name},
        ${input.providerType},
        ${input.protocol},
        ${input.baseUrl},
        ${input.apiKeyEncrypted},
        ${input.proxyId},
        ${JSON.stringify(input.supportedModels)}::jsonb,
        ${JSON.stringify(input.modelAliases)}::jsonb,
        ${JSON.stringify(input.pricingPer1mMicro)}::jsonb,
        ${JSON.stringify(input.extraHeaders)}::jsonb,
        ${JSON.stringify(input.pluginConfig)}::jsonb,
        ${input.weight},
        ${input.priority},
        ${input.status},
        ${input.lowBalanceThresholdMicro === null ? null : input.lowBalanceThresholdMicro.toString()}
      )
      RETURNING *
    `;
    if (!rows[0]) throw new Error("Failed to insert upstream account");
    return mapAccount(rows[0]);
  }

  async updateAccount(
    id: string,
    patch: Partial<{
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
      lastCheckinAt: Date | null;
      lastError: string | null;
    }>,
  ): Promise<UpstreamAccountRecord | null> {
    const existing = await this.findAccountById(id);
    if (!existing) return null;

    const nextBalance =
      patch.balanceMicro !== undefined
        ? patch.balanceMicro
        : existing.balanceMicro;
    const nextLow =
      patch.lowBalanceThresholdMicro !== undefined
        ? patch.lowBalanceThresholdMicro
        : existing.lowBalanceThresholdMicro;

    const rows = await this.sql<Record<string, unknown>[]>`
      UPDATE upstream_accounts
      SET
        pool_id = ${patch.poolId ?? existing.poolId},
        name = ${patch.name ?? existing.name},
        provider_type = ${patch.providerType ?? existing.providerType},
        protocol = ${patch.protocol ?? existing.protocol},
        base_url = ${patch.baseUrl ?? existing.baseUrl},
        api_key_encrypted = ${patch.apiKeyEncrypted ?? existing.apiKeyEncrypted},
        proxy_id = ${patch.proxyId !== undefined ? patch.proxyId : existing.proxyId},
        supported_models = ${JSON.stringify(patch.supportedModels ?? existing.supportedModels)}::jsonb,
        model_aliases = ${JSON.stringify(patch.modelAliases ?? existing.modelAliases)}::jsonb,
        pricing_per_1m_micro = ${JSON.stringify(patch.pricingPer1mMicro ?? existing.pricingPer1mMicro)}::jsonb,
        extra_headers = ${JSON.stringify(patch.extraHeaders ?? existing.extraHeaders)}::jsonb,
        plugin_config = ${JSON.stringify(patch.pluginConfig ?? existing.pluginConfig)}::jsonb,
        weight = ${patch.weight ?? existing.weight},
        priority = ${patch.priority ?? existing.priority},
        status = ${patch.status ?? existing.status},
        balance_micro = ${nextBalance === null ? null : nextBalance.toString()},
        low_balance_threshold_micro = ${nextLow === null ? null : nextLow.toString()},
        circuit_open_until = ${patch.circuitOpenUntil !== undefined ? patch.circuitOpenUntil : existing.circuitOpenUntil},
        last_checkin_at = ${patch.lastCheckinAt !== undefined ? patch.lastCheckinAt : existing.lastCheckinAt},
        last_error = ${patch.lastError !== undefined ? patch.lastError : existing.lastError},
        updated_at = NOW()
      WHERE id = ${id}
      RETURNING *
    `;
    return rows[0] ? mapAccount(rows[0]) : null;
  }

  async deleteAccount(id: string): Promise<boolean> {
    const rows = await this.sql<{ id: string }[]>`
      DELETE FROM upstream_accounts WHERE id = ${id} RETURNING id
    `;
    return rows.length > 0;
  }

  async listProxies(): Promise<ProxyRecord[]> {
    const rows = await this.sql<Record<string, unknown>[]>`
      SELECT * FROM proxies ORDER BY name ASC
    `;
    return rows.map(mapProxy);
  }

  async findProxyById(id: string): Promise<ProxyRecord | null> {
    const rows = await this.sql<Record<string, unknown>[]>`
      SELECT * FROM proxies WHERE id = ${id} LIMIT 1
    `;
    return rows[0] ? mapProxy(rows[0]) : null;
  }

  async createProxy(input: {
    name: string;
    protocol: "http" | "https" | "socks5" | "socks5h";
    host: string;
    port: number;
    username: string | null;
    passwordEncrypted: string | null;
    region: string | null;
    status: "active" | "degraded" | "disabled";
  }): Promise<ProxyRecord> {
    const rows = await this.sql<Record<string, unknown>[]>`
      INSERT INTO proxies (
        name, protocol, host, port, username, password_encrypted, region, status
      ) VALUES (
        ${input.name},
        ${input.protocol},
        ${input.host},
        ${input.port},
        ${input.username},
        ${input.passwordEncrypted},
        ${input.region},
        ${input.status}
      )
      RETURNING *
    `;
    if (!rows[0]) throw new Error("Failed to insert proxy");
    return mapProxy(rows[0]);
  }

  async updateProxy(
    id: string,
    patch: Partial<{
      name: string;
      protocol: "http" | "https" | "socks5" | "socks5h";
      host: string;
      port: number;
      username: string | null;
      passwordEncrypted: string | null;
      region: string | null;
      status: "active" | "degraded" | "disabled";
    }>,
  ): Promise<ProxyRecord | null> {
    const existing = await this.findProxyById(id);
    if (!existing) return null;
    const rows = await this.sql<Record<string, unknown>[]>`
      UPDATE proxies
      SET
        name = ${patch.name ?? existing.name},
        protocol = ${patch.protocol ?? existing.protocol},
        host = ${patch.host ?? existing.host},
        port = ${patch.port ?? existing.port},
        username = ${patch.username !== undefined ? patch.username : existing.username},
        password_encrypted = ${patch.passwordEncrypted !== undefined ? patch.passwordEncrypted : existing.passwordEncrypted},
        region = ${patch.region !== undefined ? patch.region : existing.region},
        status = ${patch.status ?? existing.status},
        updated_at = NOW()
      WHERE id = ${id}
      RETURNING *
    `;
    return rows[0] ? mapProxy(rows[0]) : null;
  }

  async deleteProxy(id: string): Promise<boolean> {
    const rows = await this.sql<{ id: string }[]>`
      DELETE FROM proxies WHERE id = ${id} RETURNING id
    `;
    return rows.length > 0;
  }

  async listTurnGuardPolicies(): Promise<TurnGuardPolicyRecord[]> {
    const rows = await this.sql<Record<string, unknown>[]>`
      SELECT * FROM turn_guard_policies ORDER BY name ASC
    `;
    return rows.map(mapPolicy);
  }

  async findTurnGuardPolicyById(
    id: string,
  ): Promise<TurnGuardPolicyRecord | null> {
    const rows = await this.sql<Record<string, unknown>[]>`
      SELECT * FROM turn_guard_policies WHERE id = ${id} LIMIT 1
    `;
    return rows[0] ? mapPolicy(rows[0]) : null;
  }

  async createTurnGuardPolicy(input: {
    name: string;
    description: string | null;
    enabled: boolean;
    maxTurns: number;
    maxInputTokens: number;
    strategy: TurnGuardStrategy;
    preserveSystemMessages: boolean;
    preserveToolPairs: boolean;
    keepHeadTurns: number;
    keepTailTurns: number;
    isDefault: boolean;
  }): Promise<TurnGuardPolicyRecord> {
    const rows = await this.sql<Record<string, unknown>[]>`
      INSERT INTO turn_guard_policies (
        name, description, enabled, max_turns, max_input_tokens, strategy,
        preserve_system_messages, preserve_tool_pairs, keep_head_turns, keep_tail_turns, is_default
      ) VALUES (
        ${input.name},
        ${input.description},
        ${input.enabled},
        ${input.maxTurns},
        ${input.maxInputTokens},
        ${input.strategy},
        ${input.preserveSystemMessages},
        ${input.preserveToolPairs},
        ${input.keepHeadTurns},
        ${input.keepTailTurns},
        ${input.isDefault}
      )
      RETURNING *
    `;
    if (!rows[0]) throw new Error("Failed to insert turn-guard policy");
    return mapPolicy(rows[0]);
  }

  async updateTurnGuardPolicy(
    id: string,
    patch: Partial<{
      name: string;
      description: string | null;
      enabled: boolean;
      maxTurns: number;
      maxInputTokens: number;
      strategy: TurnGuardStrategy;
      preserveSystemMessages: boolean;
      preserveToolPairs: boolean;
      keepHeadTurns: number;
      keepTailTurns: number;
      isDefault: boolean;
    }>,
  ): Promise<TurnGuardPolicyRecord | null> {
    const existing = await this.findTurnGuardPolicyById(id);
    if (!existing) return null;
    const rows = await this.sql<Record<string, unknown>[]>`
      UPDATE turn_guard_policies
      SET
        name = ${patch.name ?? existing.name},
        description = ${patch.description !== undefined ? patch.description : existing.description},
        enabled = ${patch.enabled ?? existing.enabled},
        max_turns = ${patch.maxTurns ?? existing.maxTurns},
        max_input_tokens = ${patch.maxInputTokens ?? existing.maxInputTokens},
        strategy = ${patch.strategy ?? existing.strategy},
        preserve_system_messages = ${patch.preserveSystemMessages ?? existing.preserveSystemMessages},
        preserve_tool_pairs = ${patch.preserveToolPairs ?? existing.preserveToolPairs},
        keep_head_turns = ${patch.keepHeadTurns ?? existing.keepHeadTurns},
        keep_tail_turns = ${patch.keepTailTurns ?? existing.keepTailTurns},
        is_default = ${patch.isDefault ?? existing.isDefault},
        updated_at = NOW()
      WHERE id = ${id}
      RETURNING *
    `;
    return rows[0] ? mapPolicy(rows[0]) : null;
  }

  async deleteTurnGuardPolicy(id: string): Promise<boolean> {
    const rows = await this.sql<{ id: string }[]>`
      DELETE FROM turn_guard_policies WHERE id = ${id} RETURNING id
    `;
    return rows.length > 0;
  }

  async loadSnapshotData(): Promise<SnapshotSourceData> {
    const [poolsRows, accountsRows, proxiesRows, policiesRows] =
      await Promise.all([
        this.listPools(),
        this.listAccounts(),
        this.listProxies(),
        this.listTurnGuardPolicies(),
      ]);
    return {
      pools: poolsRows,
      accounts: accountsRows,
      proxies: proxiesRows,
      turnGuardPolicies: policiesRows,
    };
  }

  async listRequestLogs(
    filter: LogsFilter,
  ): Promise<{ items: RequestLogRecord[]; total: number }> {
    const fromDate = filter.fromMs !== undefined ? new Date(filter.fromMs) : null;
    const toDate = filter.toMs !== undefined ? new Date(filter.toMs) : null;

    const [rows, countRows] = await Promise.all([
      this.sql<Record<string, unknown>[]>`
        SELECT *
        FROM request_logs
        WHERE (${filter.teamId ?? null}::uuid IS NULL OR team_id = ${filter.teamId ?? null}::uuid)
          AND (${filter.model ?? null}::text IS NULL OR model_requested = ${filter.model ?? null}::text)
          AND (${filter.statusCode ?? null}::int IS NULL OR status_code = ${filter.statusCode ?? null}::int)
          AND (${filter.virtualKeyId ?? null}::uuid IS NULL OR virtual_key_id = ${filter.virtualKeyId ?? null}::uuid)
          AND (${fromDate}::timestamptz IS NULL OR created_at >= ${fromDate}::timestamptz)
          AND (${toDate}::timestamptz IS NULL OR created_at <= ${toDate}::timestamptz)
        ORDER BY created_at DESC
        LIMIT ${filter.limit}
        OFFSET ${filter.offset}
      `,
      this.sql<{ total: number }[]>`
        SELECT count(*)::int AS total
        FROM request_logs
        WHERE (${filter.teamId ?? null}::uuid IS NULL OR team_id = ${filter.teamId ?? null}::uuid)
          AND (${filter.model ?? null}::text IS NULL OR model_requested = ${filter.model ?? null}::text)
          AND (${filter.statusCode ?? null}::int IS NULL OR status_code = ${filter.statusCode ?? null}::int)
          AND (${filter.virtualKeyId ?? null}::uuid IS NULL OR virtual_key_id = ${filter.virtualKeyId ?? null}::uuid)
          AND (${fromDate}::timestamptz IS NULL OR created_at >= ${fromDate}::timestamptz)
          AND (${toDate}::timestamptz IS NULL OR created_at <= ${toDate}::timestamptz)
      `,
    ]);

    return {
      items: rows.map(mapRequestLog),
      total: countRows[0]?.total ?? 0,
    };
  }

  async getAnalyticsSummary(
    window: "24h" | "7d" | "30d",
    teamId?: string,
  ): Promise<AnalyticsSummaryResponse> {
    const since = windowStartDate(window);
    const rows = await this.sql<Record<string, unknown>[]>`
      SELECT
        model_requested,
        status_code,
        input_tokens,
        cached_tokens,
        output_tokens,
        actual_cost_micro,
        latency_ms,
        turn_guard_triggered
      FROM request_logs
      WHERE created_at >= ${since}
        AND (${teamId ?? null}::uuid IS NULL OR team_id = ${teamId ?? null}::uuid)
    `;

    return computeAnalyticsSummary(
      window,
      rows.map((r) => ({
        modelRequested: r.model_requested as string,
        statusCode: Number(r.status_code),
        inputTokens: Number(r.input_tokens),
        cachedTokens: Number(r.cached_tokens),
        outputTokens: Number(r.output_tokens),
        actualCostMicro: BigInt(r.actual_cost_micro as string | bigint),
        latencyMs: Number(r.latency_ms),
        turnGuardTriggered: Boolean(r.turn_guard_triggered),
      })),
    );
  }
}

export function formatIsoDate(date: Date | null): string | null {
  return toIsoOrNull(date);
}
