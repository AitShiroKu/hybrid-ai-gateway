import type {
  AccountStatus,
  Protocol,
  ProviderPluginConfig,
  ProviderType,
} from "@gateway/shared-types";
import { maskSecret } from "@gateway/db";
import type { ProxyAgentInstance, ProxiedFetch } from "../proxy-agent";

export interface PluginLogger {
  debug(message: string, meta?: Record<string, unknown>): void;
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  error(message: string, meta?: Record<string, unknown>): void;
}

export interface PluginAccountRecord {
  id: string;
  name: string;
  providerType: ProviderType;
  protocol: Protocol;
  baseUrl: string;
  /** Decrypted official API key for upstream requests (never logged). */
  apiKey: string;
  /** Full proxy URL including decrypted credentials if configured (never logged). */
  proxyUrl: string | null;
  pluginConfig: ProviderPluginConfig;
  balanceMicro: bigint | null;
  lowBalanceThresholdMicro: bigint | null;
  status: AccountStatus;
  lastCheckinAt?: Date | null;
}

export interface PluginContext {
  proxiedFetch: ProxiedFetch;
  proxyAgent: ProxyAgentInstance | null;
  proxyUrlSanitized: string | null;
  now: () => number;
  logger: PluginLogger;
}

export interface CheckInResult {
  ok: boolean;
  checkedIn: boolean;
  alreadyCheckedIn?: boolean;
  message: string;
  balanceMicro?: bigint | null;
  raw?: Record<string, unknown>;
}

export interface BalanceResult {
  ok: boolean;
  balanceMicro: bigint | null;
  currency: "USD";
  source: string;
  message?: string;
}

export interface HealthResult {
  ok: boolean;
  statusCode: number;
  latencyMs: number;
  message?: string;
}

export interface ProviderPlugin {
  readonly name: string;
  checkIn(account: PluginAccountRecord, ctx: PluginContext): Promise<CheckInResult>;
  fetchBalance(account: PluginAccountRecord, ctx: PluginContext): Promise<BalanceResult>;
  healthCheck(account: PluginAccountRecord, ctx: PluginContext): Promise<HealthResult>;
}

const SECRET_PATTERNS: RegExp[] = [
  /Bearer\s+[A-Za-z0-9._\-+/=]{8,}/gi,
  /\bsk-[A-Za-z0-9._\-]{8,}\b/g,
  /\bgw_(?:live|test)_[A-Za-z0-9._\-]{8,}\b/g,
  /\beyJ[A-Za-z0-9_\-]{10,}\.[A-Za-z0-9_\-]{10,}\.[A-Za-z0-9_\-]{10,}\b/g,
];

const SENSITIVE_META_KEY_RE =
  /(key|token|secret|password|auth|credential|proxy_url|proxyurl)/i;

export function redactSecretsInText(input: string, extraSecrets: string[] = []): string {
  let out = input;
  for (const secret of extraSecrets) {
    if (secret && secret.length >= 6 && out.includes(secret)) {
      out = out.split(secret).join(maskSecret(secret));
    }
  }
  for (const pattern of SECRET_PATTERNS) {
    out = out.replace(pattern, (match) => {
      if (match.toLowerCase().startsWith("bearer ")) {
        const token = match.slice(7);
        return `Bearer ${maskSecret(token)}`;
      }
      return maskSecret(match);
    });
  }
  return out;
}

function redactMeta(
  meta: Record<string, unknown> | undefined,
  extraSecrets: string[],
): Record<string, unknown> | undefined {
  if (!meta) {
    return undefined;
  }
  const clean: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(meta)) {
    if (SENSITIVE_META_KEY_RE.test(k) && typeof v === "string") {
      clean[k] = maskSecret(v);
    } else if (typeof v === "string") {
      clean[k] = redactSecretsInText(v, extraSecrets);
    } else {
      clean[k] = v;
    }
  }
  return clean;
}

export function createMaskedLogger(
  sink?: Partial<PluginLogger>,
  extraSecrets: string[] = [],
): PluginLogger {
  const emit = (
    level: keyof PluginLogger,
    message: string,
    meta?: Record<string, unknown>,
  ) => {
    const safeMsg = redactSecretsInText(message, extraSecrets);
    const safeMeta = redactMeta(meta, extraSecrets);
    const target = sink?.[level];
    if (target) {
      target(safeMsg, safeMeta);
      return;
    }
    const line = safeMeta ? `${safeMsg} ${JSON.stringify(safeMeta)}` : safeMsg;
    if (level === "error") {
      console.error(`[worker:${level}] ${line}`);
    } else if (level === "warn") {
      console.warn(`[worker:${level}] ${line}`);
    } else {
      console.log(`[worker:${level}] ${line}`);
    }
  };

  return {
    debug: (m, meta) => emit("debug", m, meta),
    info: (m, meta) => emit("info", m, meta),
    warn: (m, meta) => emit("warn", m, meta),
    error: (m, meta) => emit("error", m, meta),
  };
}

/**
 * Converts a USD integer/decimal string (or bigint/number) into exact bigint micro_usd
 * using pure string/BigInt math (zero IEEE-754 float arithmetic).
 * Truncates beyond 6 decimal places toward zero (conservative for balance reads).
 */
export function parseUsdToMicroUsd(value: unknown): bigint {
  if (typeof value === "bigint") {
    return value * 1_000_000n;
  }
  let raw: string;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new RangeError(`Non-finite USD number: ${value}`);
    }
    raw = String(value);
  } else if (typeof value === "string") {
    raw = value.trim();
  } else {
    throw new RangeError(`Unsupported USD value type: ${typeof value}`);
  }

  // Handle scientific notation strings produced by JS String(1e-7) cleanly.
  if (/^-?\d+(\.\d+)?[eE][+-]?\d+$/.test(raw)) {
    const match = raw.match(/^(-?)(\d+)(?:\.(\d+))?[eE]([+-]?\d+)$/)!;
    const sign = match[1]!;
    const intPart = match[2]!;
    const fracPart = match[3] ?? "";
    const exp = Number.parseInt(match[4]!, 10);
    const digits = intPart + fracPart;
    const decPos = intPart.length + exp;
    if (decPos <= 0) {
      raw = `${sign}0.${"0".repeat(-decPos)}${digits}`;
    } else if (decPos >= digits.length) {
      raw = `${sign}${digits}${"0".repeat(decPos - digits.length)}`;
    } else {
      raw = `${sign}${digits.slice(0, decPos)}.${digits.slice(decPos)}`;
    }
  }

  const m = raw.match(/^(-?)(\d+)(?:\.(\d+))?$/);
  if (!m) {
    throw new RangeError(`Invalid USD decimal value: "${raw}"`);
  }
  const negative = m[1] === "-";
  const whole = BigInt(m[2]!);
  const fracRaw = m[3] ?? "";
  const fracPadded = fracRaw.slice(0, 6).padEnd(6, "0");
  const frac = BigInt(fracPadded);
  const magnitude = whole * 1_000_000n + frac;
  return negative ? -magnitude : magnitude;
}

/**
 * Parses an exact integer micro_usd value (bigint, integer number, or integer string).
 */
export function parseExactMicroUsd(value: unknown): bigint {
  if (typeof value === "bigint") {
    return value;
  }
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) {
      throw new RangeError(`Non-safe-integer micro_usd number: ${value}`);
    }
    return BigInt(value);
  }
  if (typeof value === "string" && /^-?\d+$/.test(value.trim())) {
    return BigInt(value.trim());
  }
  throw new RangeError(`Invalid integer micro_usd value: ${String(value)}`);
}
