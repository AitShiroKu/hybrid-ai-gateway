import { z } from "zod";
import {
  ACCOUNT_STATUSES,
  GUARDRAIL_ACTIONS,
  PROTOCOLS,
  PROVIDER_TYPES,
  ROUTING_STRATEGIES,
  TEAM_ROLES,
  VKEY_STATUSES,
} from "./constants";
import {
  GuardrailConfigSchema,
  ModelPricingJsonSchema,
  TurnGuardPolicySchema,
} from "./policies";

export const ErrorEnvelopeSchema = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
    details: z.record(z.string(), z.unknown()).optional(),
  }),
  request_id: z.string(),
});
export type ErrorEnvelope = z.infer<typeof ErrorEnvelopeSchema>;

export const IntStringSchema = z.string().regex(/^-?\d+$/);
export const NonNegIntStringSchema = z.string().regex(/^\d+$/);

// Health
export const HealthResponseSchema = z.object({
  status: z.enum(["ok", "degraded"]),
  db: z.enum(["ok", "error"]),
  redis: z.enum(["ok", "error"]),
  ts_ms: z.number().int().nonnegative(),
});
export type HealthResponse = z.infer<typeof HealthResponseSchema>;

// Auth
export const RegisterRequestSchema = z.object({
  email: z.string().email(),
  password: z.string().min(8).max(256),
  name: z.string().min(1).max(128),
  team_name: z.string().min(1).max(128).optional(),
});
export type RegisterRequest = z.infer<typeof RegisterRequestSchema>;

export const LoginRequestSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1).max(256),
});
export type LoginRequest = z.infer<typeof LoginRequestSchema>;

export const UserSummarySchema = z.object({
  id: z.string().uuid(),
  email: z.string().email(),
  name: z.string(),
});

export const TeamMembershipSummarySchema = z.object({
  id: z.string().uuid(),
  name: z.string(),
  slug: z.string(),
  role: z.enum(TEAM_ROLES),
});

export const AuthMeResponseSchema = z.object({
  user: UserSummarySchema,
  active_team: TeamMembershipSummarySchema,
  teams: z.array(TeamMembershipSummarySchema),
});
export type AuthMeResponse = z.infer<typeof AuthMeResponseSchema>;

// Virtual Keys
export const VirtualKeyDTOSchema = z.object({
  id: z.string().uuid(),
  team_id: z.string().uuid(),
  name: z.string(),
  key_prefix: z.string(),
  status: z.enum(VKEY_STATUSES),
  spend_cap_micro: NonNegIntStringSchema.nullable(),
  spent_micro: NonNegIntStringSchema,
  allowed_models: z.array(z.string()),
  rpm_limit: z.number().int().nonnegative(),
  tpm_limit: z.number().int().nonnegative(),
  pool_override_id: z.string().uuid().nullable(),
  guardrail_config: GuardrailConfigSchema,
  turn_guard_override: TurnGuardPolicySchema.nullable(),
  expires_at: z.string().datetime().nullable(),
  last_used_at: z.string().datetime().nullable(),
  created_at: z.string().datetime(),
});
export type VirtualKeyDTO = z.infer<typeof VirtualKeyDTOSchema>;

export const CreateVirtualKeyRequestSchema = z.object({
  name: z.string().min(1).max(128),
  spend_cap_micro: NonNegIntStringSchema.nullable().optional(),
  allowed_models: z.array(z.string().min(1)).default([]),
  rpm_limit: z.number().int().nonnegative().default(60),
  tpm_limit: z.number().int().nonnegative().default(100_000),
  pool_override_id: z.string().uuid().nullable().optional(),
  guardrail_config: GuardrailConfigSchema.optional(),
  turn_guard_override: TurnGuardPolicySchema.nullable().optional(),
  expires_at: z.string().datetime().nullable().optional(),
});
export type CreateVirtualKeyRequest = z.infer<typeof CreateVirtualKeyRequestSchema>;

export const UpdateVirtualKeyRequestSchema = z.object({
  name: z.string().min(1).max(128).optional(),
  status: z.enum(VKEY_STATUSES).optional(),
  spend_cap_micro: NonNegIntStringSchema.nullable().optional(),
  allowed_models: z.array(z.string().min(1)).optional(),
  rpm_limit: z.number().int().nonnegative().optional(),
  tpm_limit: z.number().int().nonnegative().optional(),
  pool_override_id: z.string().uuid().nullable().optional(),
  guardrail_config: GuardrailConfigSchema.optional(),
  turn_guard_override: TurnGuardPolicySchema.nullable().optional(),
  expires_at: z.string().datetime().nullable().optional(),
});
export type UpdateVirtualKeyRequest = z.infer<typeof UpdateVirtualKeyRequestSchema>;

// Admin CRUD
export const CreatePoolRequestSchema = z.object({
  name: z.string().min(1).max(128),
  description: z.string().max(512).nullable().optional(),
  routing_strategy: z.enum(ROUTING_STRATEGIES).default("weighted_rr"),
  sticky_ttl_seconds: z.number().int().positive().default(3_600),
  turn_guard_policy_id: z.string().uuid().nullable().optional(),
  status: z.enum(["active", "disabled"]).default("active"),
});
export type CreatePoolRequest = z.infer<typeof CreatePoolRequestSchema>;

export const CreateUpstreamAccountRequestSchema = z.object({
  pool_id: z.string().uuid(),
  name: z.string().min(1).max(128),
  provider_type: z.enum(PROVIDER_TYPES),
  protocol: z.enum(PROTOCOLS),
  base_url: z.string().url(),
  api_key: z.string().min(1),
  proxy_id: z.string().uuid().nullable().optional(),
  supported_models: z.array(z.string().min(1)).default([]),
  model_aliases: z.record(z.string(), z.string()).default({}),
  pricing_per_1m_micro: z.record(z.string(), ModelPricingJsonSchema).default({}),
  extra_headers: z.record(z.string(), z.string()).default({}),
  plugin_config: z.record(z.string(), z.unknown()).default({}),
  weight: z.number().int().nonnegative().default(100),
  priority: z.number().int().nonnegative().default(100),
  status: z.enum(ACCOUNT_STATUSES).default("active"),
  low_balance_threshold_micro: NonNegIntStringSchema.nullable().optional(),
});
export type CreateUpstreamAccountRequest = z.infer<
  typeof CreateUpstreamAccountRequestSchema
>;

export const CreateProxyRequestSchema = z.object({
  name: z.string().min(1).max(128),
  protocol: z.enum(["http", "https", "socks5", "socks5h"]),
  host: z.string().min(1).max(255),
  port: z.number().int().min(1).max(65535),
  username: z.string().max(255).nullable().optional(),
  password: z.string().max(1024).nullable().optional(),
  region: z.string().max(64).nullable().optional(),
  status: z.enum(["active", "degraded", "disabled"]).default("active"),
});
export type CreateProxyRequest = z.infer<typeof CreateProxyRequestSchema>;

// Billing
export const BalanceResponseSchema = z.object({
  team_id: z.string().uuid(),
  available_micro: IntStringSchema,
  reserved_micro: NonNegIntStringSchema,
  currency: z.literal("USD"),
});
export type BalanceResponse = z.infer<typeof BalanceResponseSchema>;

export const LedgerEntryDTOSchema = z.object({
  id: z.string().uuid(),
  journal_id: z.string().uuid(),
  idempotency_key: z.string(),
  line_no: z.number().int().nonnegative(),
  credit_account_id: z.string().uuid(),
  direction: z.enum(["debit", "credit"]),
  amount_micro: NonNegIntStringSchema,
  entry_type: z.enum(["topup", "usage_charge", "refund", "adjustment", "promo"]),
  reference_type: z.string().nullable(),
  reference_id: z.string().nullable(),
  description: z.string().nullable(),
  created_at: z.string().datetime(),
});
export type LedgerEntryDTO = z.infer<typeof LedgerEntryDTOSchema>;

export const TopupOrderDTOSchema = z.object({
  id: z.string().uuid(),
  team_id: z.string().uuid(),
  provider: z.enum(["stripe", "promptpay"]),
  status: z.enum(["pending", "completed", "failed", "expired"]),
  amount_micro: NonNegIntStringSchema,
  fiat_currency: z.enum(["USD", "THB"]),
  fiat_amount_minor: NonNegIntStringSchema,
  fx_rate_micro_per_thb: NonNegIntStringSchema.nullable(),
  idempotency_key: z.string(),
  qr_payload: z.string().nullable(),
  checkout_url: z.string().nullable(),
  expires_at: z.string().datetime().nullable(),
  completed_at: z.string().datetime().nullable(),
  created_at: z.string().datetime(),
});
export type TopupOrderDTO = z.infer<typeof TopupOrderDTOSchema>;

export const StripeTopupRequestSchema = z.object({
  amount_cents: z.number().int().positive().max(10_000_000),
  idempotency_key: z.string().min(8).max(128),
  success_url: z.string().url().optional(),
  cancel_url: z.string().url().optional(),
});
export type StripeTopupRequest = z.infer<typeof StripeTopupRequestSchema>;

export const PromptPayTopupRequestSchema = z.object({
  amount_satang: z.number().int().positive().max(100_000_000),
  idempotency_key: z.string().min(8).max(128),
});
export type PromptPayTopupRequest = z.infer<typeof PromptPayTopupRequestSchema>;

export const PromptPayVerifySlipRequestSchema = z.object({
  slip_reference: z.string().min(4).max(128),
  slip_payload: z.string().max(4096).optional(),
});
export type PromptPayVerifySlipRequest = z.infer<
  typeof PromptPayVerifySlipRequestSchema
>;

// Client Sync
export const CLIENT_SYNC_TARGETS = ["claude-code", "codex", "vscode"] as const;
export type ClientSyncTarget = (typeof CLIENT_SYNC_TARGETS)[number];

export const ClientSyncGenerateRequestSchema = z.object({
  client: z.enum(CLIENT_SYNC_TARGETS),
  key_id: z.string().uuid(),
  model: z.string().min(1).optional(),
  base_url: z.string().url().optional(),
});
export type ClientSyncGenerateRequest = z.infer<
  typeof ClientSyncGenerateRequestSchema
>;

export const ClientSyncResponseSchema = z.object({
  client: z.enum(CLIENT_SYNC_TARGETS),
  filename: z.string(),
  content: z.string(),
  env_vars: z.record(z.string(), z.string()),
  instructions: z.string(),
});
export type ClientSyncResponse = z.infer<typeof ClientSyncResponseSchema>;

// Logs & Analytics
export const RequestLogDTOSchema = z.object({
  id: z.string().uuid(),
  request_id: z.string().uuid(),
  hold_id: z.string().nullable(),
  team_id: z.string().uuid(),
  virtual_key_id: z.string().uuid(),
  pool_id: z.string().uuid().nullable(),
  upstream_account_id: z.string().uuid().nullable(),
  client_protocol: z.enum(PROTOCOLS),
  upstream_protocol: z.enum(PROTOCOLS),
  model_requested: z.string(),
  model_served: z.string().nullable(),
  status_code: z.number().int(),
  input_tokens: z.number().int().nonnegative(),
  cached_tokens: z.number().int().nonnegative(),
  output_tokens: z.number().int().nonnegative(),
  estimated_hold_micro: IntStringSchema,
  actual_cost_micro: IntStringSchema,
  latency_ms: z.number().int().nonnegative(),
  ttft_ms: z.number().int().nonnegative().nullable(),
  turn_guard_triggered: z.boolean(),
  turn_guard_turns_before: z.number().int().nonnegative(),
  turn_guard_turns_after: z.number().int().nonnegative(),
  guardrail_action: z.enum(GUARDRAIL_ACTIONS),
  error_code: z.string().nullable(),
  created_at: z.string().datetime(),
});
export type RequestLogDTO = z.infer<typeof RequestLogDTOSchema>;

export const AnalyticsSummaryResponseSchema = z.object({
  window: z.enum(["24h", "7d", "30d"]),
  total_requests: z.number().int().nonnegative(),
  /** Integer basis points (0..10000), e.g., 9950 = 99.50%. Zero IEEE-754 floats. */
  success_rate_bps: z.number().int().min(0).max(10_000),
  total_input_tokens: NonNegIntStringSchema,
  total_cached_tokens: NonNegIntStringSchema,
  total_output_tokens: NonNegIntStringSchema,
  total_cost_micro: NonNegIntStringSchema,
  avg_latency_ms: z.number().int().nonnegative(),
  turn_guard_triggers: z.number().int().nonnegative(),
  by_model: z.array(
    z.object({
      model: z.string(),
      requests: z.number().int().nonnegative(),
      input_tokens: NonNegIntStringSchema,
      output_tokens: NonNegIntStringSchema,
      cost_micro: NonNegIntStringSchema,
    }),
  ),
});
export type AnalyticsSummaryResponse = z.infer<
  typeof AnalyticsSummaryResponseSchema
>;
