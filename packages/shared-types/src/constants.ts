export const DEFAULT_PORTS = {
  GATEWAY_PORT: 8080,
  CONTROL_PLANE_PORT: 3001,
  DASHBOARD_PORT: 5173,
} as const;

export const MICRO_USD_PER_USD = 1_000_000n;
export const SATANG_PER_THB = 100n;
export const CENTS_PER_USD = 100n;
export const MICRO_USD_PER_CENT = 10_000n;
export const TOKENS_PER_PRICE_UNIT = 1_000_000n;

export const REDIS_TTLS = {
  VKEY_SECONDS: 86_400,
  HOLD_SECONDS: 300,
  RATE_LIMIT_SECONDS: 120,
  DEFAULT_STICKY_SECONDS: 3_600,
} as const;

export const REDIS_CHANNELS = {
  CONFIG_INVALIDATE: "gateway:config:invalidate",
} as const;

export const REDIS_STREAMS = {
  USAGE_EVENTS: "gateway:usage:events",
} as const;

export const REDIS_CONSUMER_GROUPS = {
  BILLING_WORKERS: "billing-workers",
} as const;

export const SYSTEM_ACCOUNT_CODES = {
  ASSET_CLEARING: "system:asset_clearing",
  USAGE_REVENUE: "system:usage_revenue",
  PROMO_EXPENSE: "system:promo_expense",
  ADJUSTMENT: "system:adjustment",
} as const;

export const teamLiabilityAccountCode = (teamId: string): string =>
  `team:${teamId}:liability`;

export const PROTOCOLS = [
  "openai_chat",
  "openai_responses",
  "anthropic_messages",
] as const;
export type Protocol = (typeof PROTOCOLS)[number];

export const PROVIDER_TYPES = [
  "openai",
  "anthropic",
  "openai_compatible",
  "relay",
] as const;
export type ProviderType = (typeof PROVIDER_TYPES)[number];

export const TEAM_ROLES = ["owner", "admin", "member", "viewer"] as const;
export type TeamRole = (typeof TEAM_ROLES)[number];

export const ROLE_RANK: Record<TeamRole, number> = {
  viewer: 1,
  member: 2,
  admin: 3,
  owner: 4,
};

export const VKEY_STATUSES = ["active", "disabled", "revoked"] as const;
export type VirtualKeyStatus = (typeof VKEY_STATUSES)[number];

export const ACCOUNT_STATUSES = [
  "active",
  "cooldown",
  "low_balance",
  "disabled",
] as const;
export type AccountStatus = (typeof ACCOUNT_STATUSES)[number];

export const ROUTING_STRATEGIES = [
  "weighted_rr",
  "least_latency",
  "priority_failover",
  "sticky_hash",
] as const;
export type RoutingStrategy = (typeof ROUTING_STRATEGIES)[number];

export const TURN_GUARD_STRATEGIES = [
  "sliding_window",
  "head_tail",
  "summarize_stub",
] as const;
export type TurnGuardStrategy = (typeof TURN_GUARD_STRATEGIES)[number];

export const GUARDRAIL_ACTIONS = ["allow", "block", "redact", "none"] as const;
export type GuardrailAction = (typeof GUARDRAIL_ACTIONS)[number];

export const BUDGET_HOLD_ERROR_CODES = [
  "KEY_NOT_FOUND",
  "KEY_INACTIVE",
  "KEY_EXPIRED",
  "KEY_MISMATCH",
  "MODEL_NOT_ALLOWED",
  "RPM_EXCEEDED",
  "TPM_EXCEEDED",
  "INSUFFICIENT_BALANCE",
  "KEY_SPEND_CAP_EXCEEDED",
  "HOLD_ALREADY_EXISTS",
  "INVALID_ARGUMENT",
] as const;
export type BudgetHoldErrorCode = (typeof BUDGET_HOLD_ERROR_CODES)[number];

export const BUDGET_SETTLE_ERROR_CODES = [
  "HOLD_NOT_FOUND",
  "HOLD_MISMATCH",
  "INVALID_ARGUMENT",
] as const;
export type BudgetSettleErrorCode = (typeof BUDGET_SETTLE_ERROR_CODES)[number];

export const BUDGET_RELEASE_EXPIRED_ERROR_CODES = [
  "NOT_EXPIRED",
  "HOLD_NOT_FOUND",
  "HOLD_MISMATCH",
  "INVALID_ARGUMENT",
] as const;
export type BudgetReleaseExpiredErrorCode =
  (typeof BUDGET_RELEASE_EXPIRED_ERROR_CODES)[number];

export const BUDGET_CREDIT_ERROR_CODES = [
  "INVALID_ARGUMENT",
  "OVERFLOW",
] as const;
export type BudgetCreditErrorCode =
  (typeof BUDGET_CREDIT_ERROR_CODES)[number];

export const SECRET_ENC_PREFIX = "enc:v1:";
