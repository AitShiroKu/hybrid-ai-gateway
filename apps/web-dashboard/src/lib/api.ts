import type {
  AccountCheckinResponse,
  AnalyticsSummaryResponse,
  AuthMeResponse,
  BalanceResponse,
  ClientSyncResponse,
  ClientSyncTarget,
  CreatePoolRequest,
  CreateProxyRequest,
  CreateTurnGuardPolicyRequest,
  CreateUpstreamAccountRequest,
  CreateVirtualKeyRequest,
  CreateVirtualKeyResponse,
  HealthResponse,
  LedgerEntryDTO,
  ListResponse,
  LoginRequest,
  LoginResponse,
  LogsFilterParams,
  PaginatedResponse,
  PoolDTO,
  PromptPayTopupRequest,
  PromptPayTopupResponse,
  PromptPayVerifySlipRequest,
  PromptPayVerifySlipResponse,
  ProxyDTO,
  RegisterRequest,
  RegisterResponse,
  RequestLogDTO,
  StripeTopupRequest,
  StripeTopupResponse,
  TopupOrderDTO,
  TurnGuardPolicyDTO,
  UpdatePoolRequest,
  UpdateProxyRequest,
  UpdateTurnGuardPolicyRequest,
  UpdateUpstreamAccountRequest,
  UpdateVirtualKeyRequest,
  UpstreamAccountDTO,
  VirtualKeyDTO,
} from "./types";

const TOKEN_STORAGE_KEY = "gw_auth_token";
const API_BASE = (import.meta.env.VITE_CONTROL_PLANE_URL ?? "").replace(/\/+$/, "");

export function getStoredToken(): string | null {
  try {
    return localStorage.getItem(TOKEN_STORAGE_KEY);
  } catch {
    return null;
  }
}

export function setStoredToken(token: string | null): void {
  try {
    if (token) {
      localStorage.setItem(TOKEN_STORAGE_KEY, token);
    } else {
      localStorage.removeItem(TOKEN_STORAGE_KEY);
    }
  } catch {
    // Ignore storage quota or sandbox restrictions.
  }
}

export function getControlPlaneBaseUrl(): string {
  return API_BASE || (typeof window !== "undefined" ? window.location.origin : "");
}

export function getGatewayPublicUrl(): string {
  const configured = import.meta.env.VITE_GATEWAY_URL;
  if (configured && configured.trim().length > 0) {
    return configured.trim().replace(/\/+$/, "");
  }
  return typeof window !== "undefined" ? window.location.origin : "http://localhost:8080";
}

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly requestId?: string;
  readonly details?: Record<string, unknown>;
  readonly isNetworkError: boolean;

  constructor(params: {
    status: number;
    code: string;
    message: string;
    requestId?: string;
    details?: Record<string, unknown>;
    isNetworkError?: boolean;
  }) {
    super(params.message);
    this.name = "ApiError";
    this.status = params.status;
    this.code = params.code;
    this.requestId = params.requestId;
    this.details = params.details;
    this.isNetworkError = params.isNetworkError ?? false;
  }
}

type OfflineListener = (offline: boolean, message: string | null) => void;
const offlineListeners = new Set<OfflineListener>();
let lastOfflineState = false;

export function subscribeApiOffline(listener: OfflineListener): () => void {
  offlineListeners.add(listener);
  return () => {
    offlineListeners.delete(listener);
  };
}

function notifyOffline(offline: boolean, message: string | null): void {
  if (offline !== lastOfflineState || offline) {
    lastOfflineState = offline;
    for (const listener of offlineListeners) {
      listener(offline, message);
    }
  }
}

type UnauthorizedListener = () => void;
const unauthorizedListeners = new Set<UnauthorizedListener>();

export function subscribeUnauthorized(listener: UnauthorizedListener): () => void {
  unauthorizedListeners.add(listener);
  return () => {
    unauthorizedListeners.delete(listener);
  };
}

function buildQuery(params: Record<string, string | number | undefined>): string {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && String(v).trim().length > 0) {
      qs.set(k, String(v));
    }
  }
  const encoded = qs.toString();
  return encoded ? `?${encoded}` : "";
}

async function request<T>(
  path: string,
  options: RequestInit & { auth?: boolean } = {},
): Promise<T> {
  const { auth = true, headers: extraHeaders, ...init } = options;
  const headers = new Headers(extraHeaders);

  if (init.body !== undefined && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }
  if (!headers.has("Accept")) {
    headers.set("Accept", "application/json");
  }

  if (auth) {
    const token = getStoredToken();
    if (token) {
      headers.set("Authorization", `Bearer ${token}`);
    }
  }

  const url = `${API_BASE}${path}`;
  let response: Response;
  try {
    response = await fetch(url, { ...init, headers });
  } catch (err) {
    const msg =
      err instanceof Error
        ? err.message
        : "Unable to reach the Control Plane API.";
    notifyOffline(
      true,
      `Control Plane unreachable (${API_BASE || window.location.origin}). Ensure the backend is running on port 3001.`,
    );
    throw new ApiError({
      status: 0,
      code: "NETWORK_ERROR",
      message: `Control Plane is offline or unreachable: ${msg}`,
      isNetworkError: true,
    });
  }

  notifyOffline(false, null);

  if (response.status === 204) {
    return undefined as T;
  }

  const rawText = await response.text();
  let parsed: unknown = null;
  if (rawText.length > 0) {
    try {
      parsed = JSON.parse(rawText);
    } catch {
      parsed = null;
    }
  }

  if (!response.ok) {
    // Handle Vite/Nginx proxy returning 502/503/504 when backend is down
    if (response.status === 502 || response.status === 503 || response.status === 504) {
      notifyOffline(
        true,
        `Control Plane gateway error (HTTP ${response.status}). Check that control-plane is running.`,
      );
    }

    if (response.status === 401 && auth) {
      for (const listener of unauthorizedListeners) {
        listener();
      }
    }

    const envelope =
      parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
    const errObj =
      envelope && envelope.error && typeof envelope.error === "object"
        ? (envelope.error as Record<string, unknown>)
        : null;

    const code =
      typeof errObj?.code === "string"
        ? errObj.code
        : response.status === 401
          ? "UNAUTHORIZED"
          : `HTTP_${response.status}`;
    const message =
      typeof errObj?.message === "string"
        ? errObj.message
        : rawText.trim().slice(0, 240) || `Request failed with status ${response.status}`;
    const requestId =
      typeof envelope?.request_id === "string" ? envelope.request_id : undefined;
    const details =
      errObj?.details && typeof errObj.details === "object"
        ? (errObj.details as Record<string, unknown>)
        : undefined;

    throw new ApiError({
      status: response.status,
      code,
      message,
      requestId,
      details,
    });
  }

  return parsed as T;
}

/** Normalizes endpoints that return either `{ items: T[] }` or a bare `T[]`. */
function extractItems<T>(payload: ListResponse<T> | T[]): T[] {
  if (Array.isArray(payload)) return payload;
  if (payload && Array.isArray(payload.items)) return payload.items;
  return [];
}

/** Normalizes single-entity endpoints that may return `{ [key]: T }` or bare `T`. */
function extractEntity<T extends object>(payload: unknown, key: string): T {
  if (payload && typeof payload === "object" && key in payload) {
    const wrapped = (payload as Record<string, unknown>)[key];
    if (wrapped && typeof wrapped === "object") {
      return wrapped as T;
    }
  }
  return payload as T;
}

export const api = {
  health: () => request<HealthResponse>("/health", { auth: false }),

  auth: {
    register: (body: RegisterRequest) =>
      request<RegisterResponse>("/api/auth/register", {
        method: "POST",
        body: JSON.stringify(body),
        auth: false,
      }),
    login: (body: LoginRequest) =>
      request<LoginResponse>("/api/auth/login", {
        method: "POST",
        body: JSON.stringify(body),
        auth: false,
      }),
    me: () => request<AuthMeResponse>("/api/auth/me"),
  },

  keys: {
    list: () => request<ListResponse<VirtualKeyDTO>>("/api/keys"),
    create: (body: CreateVirtualKeyRequest) =>
      request<CreateVirtualKeyResponse>("/api/keys", {
        method: "POST",
        body: JSON.stringify(body),
      }),
    update: (id: string, body: UpdateVirtualKeyRequest) =>
      request<{ key: VirtualKeyDTO }>(`/api/keys/${encodeURIComponent(id)}`, {
        method: "PATCH",
        body: JSON.stringify(body),
      }),
    remove: (id: string) =>
      request<{ deleted: boolean; id: string }>(`/api/keys/${encodeURIComponent(id)}`, {
        method: "DELETE",
      }),
  },

  billing: {
    balance: () => request<BalanceResponse>("/api/billing/balance"),
    ledger: (limit = 50, offset = 0) =>
      request<PaginatedResponse<LedgerEntryDTO>>(
        `/api/billing/ledger${buildQuery({ limit, offset })}`,
      ),
    orders: (limit = 50, offset = 0) =>
      request<PaginatedResponse<TopupOrderDTO>>(
        `/api/billing/orders${buildQuery({ limit, offset })}`,
      ),
    topupStripe: (body: StripeTopupRequest) =>
      request<StripeTopupResponse>("/api/billing/topup/stripe", {
        method: "POST",
        body: JSON.stringify(body),
      }),
    topupPromptPay: (body: PromptPayTopupRequest) =>
      request<PromptPayTopupResponse>("/api/billing/topup/promptpay", {
        method: "POST",
        body: JSON.stringify(body),
      }),
    verifyPromptPaySlip: (orderId: string, body: PromptPayVerifySlipRequest) =>
      request<PromptPayVerifySlipResponse>(
        `/api/billing/topup/promptpay/${encodeURIComponent(orderId)}/verify-slip`,
        {
          method: "POST",
          body: JSON.stringify(body),
        },
      ),
  },

  clientSync: {
    getConfig: (client: ClientSyncTarget, keyId: string) =>
      request<ClientSyncResponse>(
        `/api/client-sync/config${buildQuery({ client, key_id: keyId })}`,
      ),
    generate: (body: {
      client: ClientSyncTarget;
      key_id: string;
      model?: string;
      base_url?: string;
    }) =>
      request<ClientSyncResponse>("/api/client-sync/generate", {
        method: "POST",
        body: JSON.stringify(body),
      }),
  },

  logs: {
    list: (filters: LogsFilterParams = {}) =>
      request<PaginatedResponse<RequestLogDTO>>(
        `/api/logs${buildQuery({
          limit: filters.limit ?? 50,
          offset: filters.offset ?? 0,
          model: filters.model,
          status_code: filters.status_code,
          virtual_key_id: filters.virtual_key_id,
          from_ms: filters.from_ms,
          to_ms: filters.to_ms,
        })}`,
      ),
    summary: (window: "24h" | "7d" | "30d" = "24h") =>
      request<AnalyticsSummaryResponse>(
        `/api/analytics/summary${buildQuery({ window })}`,
      ),
  },

  admin: {
    pools: {
      list: async () =>
        extractItems(await request<ListResponse<PoolDTO> | PoolDTO[]>("/api/admin/pools")),
      create: async (body: CreatePoolRequest) =>
        extractEntity<PoolDTO>(
          await request<unknown>("/api/admin/pools", {
            method: "POST",
            body: JSON.stringify(body),
          }),
          "pool",
        ),
      update: async (id: string, body: UpdatePoolRequest) =>
        extractEntity<PoolDTO>(
          await request<unknown>(`/api/admin/pools/${encodeURIComponent(id)}`, {
            method: "PATCH",
            body: JSON.stringify(body),
          }),
          "pool",
        ),
      remove: (id: string) =>
        request<{ deleted?: boolean; id?: string }>(
          `/api/admin/pools/${encodeURIComponent(id)}`,
          { method: "DELETE" },
        ),
    },
    accounts: {
      list: async () =>
        extractItems(
          await request<ListResponse<UpstreamAccountDTO> | UpstreamAccountDTO[]>(
            "/api/admin/accounts",
          ),
        ),
      create: async (body: CreateUpstreamAccountRequest) =>
        extractEntity<UpstreamAccountDTO>(
          await request<unknown>("/api/admin/accounts", {
            method: "POST",
            body: JSON.stringify(body),
          }),
          "account",
        ),
      update: async (id: string, body: UpdateUpstreamAccountRequest) =>
        extractEntity<UpstreamAccountDTO>(
          await request<unknown>(`/api/admin/accounts/${encodeURIComponent(id)}`, {
            method: "PATCH",
            body: JSON.stringify(body),
          }),
          "account",
        ),
      remove: (id: string) =>
        request<{ deleted?: boolean; id?: string }>(
          `/api/admin/accounts/${encodeURIComponent(id)}`,
          { method: "DELETE" },
        ),
      checkin: (id: string) =>
        request<AccountCheckinResponse>(
          `/api/admin/accounts/${encodeURIComponent(id)}/checkin`,
          { method: "POST" },
        ),
    },
    proxies: {
      list: async () =>
        extractItems(await request<ListResponse<ProxyDTO> | ProxyDTO[]>("/api/admin/proxies")),
      create: async (body: CreateProxyRequest) =>
        extractEntity<ProxyDTO>(
          await request<unknown>("/api/admin/proxies", {
            method: "POST",
            body: JSON.stringify(body),
          }),
          "proxy",
        ),
      update: async (id: string, body: UpdateProxyRequest) =>
        extractEntity<ProxyDTO>(
          await request<unknown>(`/api/admin/proxies/${encodeURIComponent(id)}`, {
            method: "PATCH",
            body: JSON.stringify(body),
          }),
          "proxy",
        ),
      remove: (id: string) =>
        request<{ deleted?: boolean; id?: string }>(
          `/api/admin/proxies/${encodeURIComponent(id)}`,
          { method: "DELETE" },
        ),
    },
    turnGuardPolicies: {
      list: async () =>
        extractItems(
          await request<ListResponse<TurnGuardPolicyDTO> | TurnGuardPolicyDTO[]>(
            "/api/admin/turn-guard-policies",
          ),
        ),
      create: async (body: CreateTurnGuardPolicyRequest) =>
        extractEntity<TurnGuardPolicyDTO>(
          await request<unknown>("/api/admin/turn-guard-policies", {
            method: "POST",
            body: JSON.stringify(body),
          }),
          "policy",
        ),
      update: async (id: string, body: UpdateTurnGuardPolicyRequest) =>
        extractEntity<TurnGuardPolicyDTO>(
          await request<unknown>(
            `/api/admin/turn-guard-policies/${encodeURIComponent(id)}`,
            {
              method: "PATCH",
              body: JSON.stringify(body),
            },
          ),
          "policy",
        ),
      remove: (id: string) =>
        request<{ deleted?: boolean; id?: string }>(
          `/api/admin/turn-guard-policies/${encodeURIComponent(id)}`,
          { method: "DELETE" },
        ),
    },
  },
};
