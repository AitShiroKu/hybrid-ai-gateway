import { z } from "zod";
import {
  ACCOUNT_STATUSES,
  GUARDRAIL_ACTIONS,
  PROTOCOLS,
  PROVIDER_TYPES,
  ROUTING_STRATEGIES,
  VKEY_STATUSES,
} from "./constants";
import {
  GuardrailConfigSchema,
  ModelPricingJsonSchema,
  ProviderPluginConfigSchema,
  TurnGuardPolicySchema,
} from "./policies";

export const RedisKeys = {
  vkey: (sha256Hash: string): string => `gw:vkey:${sha256Hash}`,
  teamBalance: (teamId: string): string => `gw:bal:${teamId}`,
  keySpend: (virtualKeyId: string): string => `gw:key_spend:${virtualKeyId}`,
  hold: (holdId: string): string => `gw:hold:${holdId}`,
  holdsExpiring: (): string => "gw:holds:expiring",
  rateLimitRpm: (virtualKeyId: string, minuteBucket: number): string =>
    `gw:rl:rpm:${virtualKeyId}:${minuteBucket}`,
  rateLimitTpm: (virtualKeyId: string, minuteBucket: number): string =>
    `gw:rl:tpm:${virtualKeyId}:${minuteBucket}`,
  poolsSnapshot: (): string => `gw:pools:snapshot`,
  accountAvailability: (upstreamAccountId: string): string =>
    `gw:account:avail:${upstreamAccountId}`,
  sticky: (sessionHash: string): string => `gw:sticky:${sessionHash}`,
} as const;

export const minuteBucketFromMs = (nowMs: number): number =>
  Math.floor(nowMs / 60_000);

export const VirtualKeyCacheSchema = z
  .object({
    id: z.string().uuid(),
    team_id: z.string().uuid(),
    status: z.enum(VKEY_STATUSES),
    /** null or 0 means unlimited per-key spend cap. */
    spend_cap_micro: z.number().int().nonnegative().nullable(),
    allowed_models: z.array(z.string()),
    rpm_limit: z.number().int().nonnegative(),
    tpm_limit: z.number().int().nonnegative(),
    pool_override_id: z.string().uuid().nullable(),
    guardrail_config: GuardrailConfigSchema,
    turn_guard_override: TurnGuardPolicySchema.nullable(),
    expires_at_ms: z.number().int().nonnegative().nullable(),
  })
  .strict();

export type VirtualKeyCache = z.infer<typeof VirtualKeyCacheSchema>;

export const AccountAvailabilitySchema = z
  .object({
    status: z.enum(ACCOUNT_STATUSES),
    reason: z.string().nullable(),
    balance_micro: z.number().int().nullable(),
    circuit_open_until_ms: z.number().int().nonnegative().nullable(),
  })
  .strict();

export type AccountAvailability = z.infer<typeof AccountAvailabilitySchema>;

export const PoolAccountSnapshotSchema = z
  .object({
    id: z.string().uuid(),
    name: z.string().min(1),
    provider_type: z.enum(PROVIDER_TYPES),
    protocol: z.enum(PROTOCOLS),
    base_url: z.string().url(),
    /** Decrypted ONLY in private Redis gw:pools:snapshot; never logged or returned via HTTP. */
    api_key: z.string().min(1),
    proxy_url: z.string().nullable(),
    supported_models: z.array(z.string()),
    model_aliases: z.record(z.string(), z.string()),
    pricing_per_1m_micro: z.record(z.string(), ModelPricingJsonSchema),
    extra_headers: z.record(z.string(), z.string()),
    plugin_config: ProviderPluginConfigSchema,
    weight: z.number().int().nonnegative(),
    priority: z.number().int().nonnegative(),
    status: z.enum(ACCOUNT_STATUSES),
    balance_micro: z.number().int().nullable(),
    low_balance_threshold_micro: z.number().int().nonnegative().nullable(),
    circuit_open_until_ms: z.number().int().nonnegative().nullable(),
  })
  .strict();

export type PoolAccountSnapshot = z.infer<typeof PoolAccountSnapshotSchema>;

export const PoolSnapshotEntrySchema = z
  .object({
    id: z.string().uuid(),
    name: z.string().min(1),
    routing_strategy: z.enum(ROUTING_STRATEGIES),
    sticky_ttl_seconds: z.number().int().positive(),
    turn_guard_policy: TurnGuardPolicySchema.nullable(),
    accounts: z.array(PoolAccountSnapshotSchema),
  })
  .strict();

export type PoolSnapshotEntry = z.infer<typeof PoolSnapshotEntrySchema>;

export const PoolsSnapshotSchema = z
  .object({
    version: z.number().int().nonnegative(),
    generated_at_ms: z.number().int().nonnegative(),
    pools: z.array(PoolSnapshotEntrySchema),
  })
  .strict();

export type PoolsSnapshot = z.infer<typeof PoolsSnapshotSchema>;

export const ConfigInvalidateEventSchema = z
  .object({
    event: z.enum([
      "vkey_updated",
      "pool_updated",
      "account_availability",
      "balance_updated",
      "full_reload",
    ]),
    entity_id: z.string().optional(),
    version: z.number().int().nonnegative(),
    ts_ms: z.number().int().nonnegative(),
  })
  .strict();

export type ConfigInvalidateEvent = z.infer<typeof ConfigInvalidateEventSchema>;

const intString = z.string().regex(/^-?\d+$/);
const nonNegIntString = z.string().regex(/^\d+$/);
const optionalIntString = z.union([z.literal(""), nonNegIntString]);

export const UsageStreamEventSchema = z
  .object({
    request_id: z.string().uuid(),
    hold_id: z.string(),
    team_id: z.string().uuid(),
    virtual_key_id: z.string().uuid(),
    pool_id: z.string(),
    upstream_account_id: z.string(),
    client_protocol: z.enum(PROTOCOLS),
    upstream_protocol: z.enum(PROTOCOLS),
    model_requested: z.string().min(1),
    model_served: z.string(),
    status_code: nonNegIntString,
    input_tokens: nonNegIntString,
    cached_tokens: nonNegIntString,
    output_tokens: nonNegIntString,
    estimated_hold_micro: intString,
    actual_cost_micro: intString,
    latency_ms: nonNegIntString,
    ttft_ms: optionalIntString,
    turn_guard_triggered: z.enum(["true", "false"]),
    turn_guard_turns_before: nonNegIntString,
    turn_guard_turns_after: nonNegIntString,
    guardrail_action: z.enum(GUARDRAIL_ACTIONS),
    error_code: z.string(),
    created_at_ms: nonNegIntString,
  })
  .strict();

export type UsageStreamEvent = z.infer<typeof UsageStreamEventSchema>;
