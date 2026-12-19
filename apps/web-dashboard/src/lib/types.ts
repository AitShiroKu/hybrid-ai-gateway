import type {
  AccountStatus,
  Protocol,
  ProviderType,
  RoutingStrategy,
  TeamRole,
  TurnGuardStrategy,
} from "@gateway/shared-types/constants";
import type {
  AnalyticsSummaryResponse,
  AuthMeResponse,
  BalanceResponse,
  ClientSyncResponse,
  ClientSyncTarget,
  CreatePoolRequest,
  CreateProxyRequest,
  CreateUpstreamAccountRequest,
  CreateVirtualKeyRequest,
  HealthResponse,
  LedgerEntryDTO,
  LoginRequest,
  PromptPayTopupRequest,
  PromptPayVerifySlipRequest,
  RegisterRequest,
  RequestLogDTO,
  StripeTopupRequest,
  TopupOrderDTO,
  UpdateVirtualKeyRequest,
  VirtualKeyDTO,
} from "@gateway/shared-types/api";
import type {
  GuardrailConfig,
  ModelPricingJson,
  ProviderPluginConfig,
  TurnGuardPolicy,
} from "@gateway/shared-types/policies";

export type {
  AccountStatus,
  AnalyticsSummaryResponse,
  AuthMeResponse,
  BalanceResponse,
  ClientSyncResponse,
  ClientSyncTarget,
  CreatePoolRequest,
  CreateProxyRequest,
  CreateUpstreamAccountRequest,
  CreateVirtualKeyRequest,
  GuardrailConfig,
  HealthResponse,
  LedgerEntryDTO,
  LoginRequest,
  ModelPricingJson,
  PromptPayTopupRequest,
  PromptPayVerifySlipRequest,
  Protocol,
  ProviderPluginConfig,
  ProviderType,
  RegisterRequest,
  RequestLogDTO,
  RoutingStrategy,
  StripeTopupRequest,
  TeamRole,
  TopupOrderDTO,
  TurnGuardPolicy,
  TurnGuardStrategy,
  UpdateVirtualKeyRequest,
  VirtualKeyDTO,
};

export interface UserSummary {
  id: string;
  email: string;
  name: string;
}

export interface TeamMembershipSummary {
  id: string;
  name: string;
  slug: string;
  role: TeamRole;
}

export interface RegisterResponse {
  token: string;
  user: UserSummary;
  team: TeamMembershipSummary;
}

export interface LoginResponse {
  token: string;
  user: UserSummary;
  teams: TeamMembershipSummary[];
}

export interface CreateVirtualKeyResponse {
  key: VirtualKeyDTO;
  plaintext_key: string;
}

export interface PoolDTO {
  id: string;
  name: string;
  description: string | null;
  routing_strategy: RoutingStrategy;
  sticky_ttl_seconds: number;
  turn_guard_policy_id: string | null;
  status: "active" | "disabled";
  metadata?: Record<string, unknown>;
  created_at: string;
  updated_at?: string;
}

export type UpdatePoolRequest = Partial<CreatePoolRequest>;

export interface UpstreamAccountDTO {
  id: string;
  pool_id: string;
  name: string;
  provider_type: ProviderType;
  protocol: Protocol;
  base_url: string;
  api_key_masked?: string;
  proxy_id: string | null;
  supported_models: string[];
  model_aliases: Record<string, string>;
  pricing_per_1m_micro: Record<string, ModelPricingJson>;
  extra_headers: Record<string, string>;
  plugin_config: ProviderPluginConfig;
  weight: number;
  priority: number;
  status: AccountStatus;
  balance_micro: string | null;
  low_balance_threshold_micro: string | null;
  circuit_open_until: string | null;
  last_checkin_at: string | null;
  last_error: string | null;
  created_at: string;
  updated_at?: string;
}

export type UpdateUpstreamAccountRequest = Partial<
  Omit<CreateUpstreamAccountRequest, "api_key">
> & {
  api_key?: string;
};

export interface AccountCheckinResponse {
  account_id: string;
  status: AccountStatus;
  balance_micro: string | null;
  latency_ms: number | null;
  reason: string | null;
}

export interface ProxyDTO {
  id: string;
  name: string;
  protocol: "http" | "https" | "socks5" | "socks5h";
  host: string;
  port: number;
  username: string | null;
  password_masked?: string | null;
  has_password?: boolean;
  region: string | null;
  status: "active" | "degraded" | "disabled";
  last_checked_at: string | null;
  latency_ms: number | null;
  created_at: string;
  updated_at?: string;
}

export type UpdateProxyRequest = Partial<CreateProxyRequest>;

export interface TurnGuardPolicyDTO {
  id: string;
  name: string;
  description: string | null;
  enabled: boolean;
  max_turns: number;
  max_input_tokens: number;
  strategy: TurnGuardStrategy;
  preserve_system_messages: boolean;
  preserve_tool_pairs: boolean;
  keep_head_turns: number;
  keep_tail_turns: number;
  is_default: boolean;
  created_at: string;
  updated_at?: string;
}

export interface CreateTurnGuardPolicyRequest {
  name: string;
  description?: string | null;
  enabled: boolean;
  max_turns: number;
  max_input_tokens: number;
  strategy: TurnGuardStrategy;
  preserve_system_messages: boolean;
  preserve_tool_pairs: boolean;
  keep_head_turns: number;
  keep_tail_turns: number;
  is_default?: boolean;
}

export type UpdateTurnGuardPolicyRequest = Partial<CreateTurnGuardPolicyRequest>;

export interface StripeTopupResponse {
  order: TopupOrderDTO;
  checkout_url: string;
}

export interface PromptPayTopupResponse {
  order: TopupOrderDTO;
  qr_payload: string;
  qr_svg_data_url?: string | null;
  expected_micro_usd: string;
  fx_rate_micro_per_thb: string;
}

export interface PromptPayVerifySlipResponse {
  order: TopupOrderDTO;
  credited_micro_usd: string;
}

export interface PaginatedResponse<T> {
  items: T[];
  total: number;
}

export interface ListResponse<T> {
  items: T[];
}

export interface LogsFilterParams {
  limit?: number;
  offset?: number;
  model?: string;
  status_code?: string;
  virtual_key_id?: string;
  from_ms?: string;
  to_ms?: string;
}

export interface ApiErrorPayload {
  error: {
    code: string;
    message: string;
    details?: Record<string, unknown>;
  };
  request_id?: string;
}
