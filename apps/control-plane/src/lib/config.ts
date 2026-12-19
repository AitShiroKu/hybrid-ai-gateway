import { DEFAULT_PORTS } from "@gateway/shared-types";

export type PromptPayProviderName = "mock" | "slipok" | "omise" | "gbprime";

export interface ControlPlaneConfig {
  port: number;
  databaseUrl: string;
  redisUrl: string;
  jwtSecret: string;
  jwtExpiresIn: string;
  internalServiceSecret: string;
  secretEncryptionKey: string;
  gatewayPublicUrl: string;
  controlPlanePublicUrl: string;
  stripeSecretKey: string;
  stripeWebhookSecret: string;
  stripeApiBase: string;
  stripeWebhookToleranceSeconds: number;
  promptPayProvider: PromptPayProviderName;
  promptPayReceiverId: string;
  promptPayWebhookSecret: string;
  promptPayQrTtlSeconds: number;
  slipOkApiKey: string;
  slipOkBranchId: string;
  slipOkApiBase: string;
  omiseSecretKey: string;
  omiseApiBase: string;
  gbPrimeToken: string;
  gbPrimeApiBase: string;
  /** Integer micro_usd per 1 THB (100 satang). Zero IEEE-754 floats. */
  thbToMicroUsdRate: bigint;
  corsOrigins: string[] | true;
  allowMockBilling: boolean;
}

const HEX_64_RE = /^[0-9a-fA-F]{64}$/;
const POS_INT_RE = /^\d+$/;

function parsePort(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  if (!POS_INT_RE.test(raw)) {
    throw new Error(`Invalid CONTROL_PLANE_PORT: "${raw}"`);
  }
  const value = Number(raw);
  if (value < 1 || value > 65_535) {
    throw new Error(`CONTROL_PLANE_PORT out of range: ${value}`);
  }
  return value;
}

function parsePositiveBigInt(
  raw: string | undefined,
  fallback: bigint,
  name: string,
): bigint {
  if (!raw || raw.trim() === "") return fallback;
  if (!POS_INT_RE.test(raw.trim())) {
    throw new Error(`${name} must be a positive decimal integer string (got "${raw}")`);
  }
  const parsed = BigInt(raw.trim());
  if (parsed <= 0n) {
    throw new Error(`${name} must be strictly positive (got ${parsed})`);
  }
  return parsed;
}

function parsePositiveInt(
  raw: string | undefined,
  fallback: number,
  name: string,
): number {
  if (!raw || raw.trim() === "") return fallback;
  if (!POS_INT_RE.test(raw.trim())) {
    throw new Error(`${name} must be a positive integer (got "${raw}")`);
  }
  const value = Number(raw.trim());
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${name} must be a positive safe integer (got "${raw}")`);
  }
  return value;
}

function parsePromptPayProvider(raw: string | undefined): PromptPayProviderName {
  const normalized = (raw ?? "mock").trim().toLowerCase();
  if (
    normalized === "mock" ||
    normalized === "slipok" ||
    normalized === "omise" ||
    normalized === "gbprime"
  ) {
    return normalized;
  }
  throw new Error(
    `Invalid PROMPTPAY_PROVIDER: "${raw}" (expected mock|slipok|omise|gbprime)`,
  );
}

function parseCorsOrigins(raw: string | undefined): string[] | true {
  if (!raw || raw.trim() === "" || raw.trim() === "*") {
    return true;
  }
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

export function loadConfig(
  env: Record<string, string | undefined> = process.env,
): ControlPlaneConfig {
  const port = parsePort(env.CONTROL_PLANE_PORT, DEFAULT_PORTS.CONTROL_PLANE_PORT);
  const databaseUrl =
    env.DATABASE_URL ?? "postgres://gateway:gateway@localhost:5432/hybrid_gateway";
  const redisUrl = env.REDIS_URL ?? "redis://localhost:6379";

  const jwtSecret =
    env.JWT_SECRET ?? "dev-insecure-jwt-secret-change-in-production-32ch";
  const internalServiceSecret =
    env.INTERNAL_SERVICE_SECRET ??
    "dev-insecure-internal-secret-change-in-prod-32c";
  const secretEncryptionKey =
    env.SECRET_ENCRYPTION_KEY ??
    "0000000000000000000000000000000000000000000000000000000000000000";

  if (!HEX_64_RE.test(secretEncryptionKey)) {
    throw new Error(
      "SECRET_ENCRYPTION_KEY must be a 64-character hex string (32 bytes)",
    );
  }

  const nodeEnv = (env.NODE_ENV ?? "development").toLowerCase();
  if (nodeEnv === "production") {
    if (jwtSecret.length < 32 || jwtSecret.startsWith("dev-insecure-")) {
      throw new Error("JWT_SECRET must be set to >= 32 random chars in production");
    }
    if (
      internalServiceSecret.length < 32 ||
      internalServiceSecret.startsWith("dev-insecure-")
    ) {
      throw new Error(
        "INTERNAL_SERVICE_SECRET must be set to >= 32 random chars in production",
      );
    }
    if (/^0+$/.test(secretEncryptionKey)) {
      throw new Error(
        "SECRET_ENCRYPTION_KEY must not be all zeros in production",
      );
    }
  }

  const stripeSecretKey = env.STRIPE_SECRET_KEY ?? "";
  const stripeWebhookSecret = env.STRIPE_WEBHOOK_SECRET ?? "";
  const promptPayProvider = parsePromptPayProvider(env.PROMPTPAY_PROVIDER);
  const gatewayPublicUrl = (
    env.GATEWAY_PUBLIC_URL ?? `http://localhost:${DEFAULT_PORTS.GATEWAY_PORT}`
  ).replace(/\/+$/, "");
  const controlPlanePublicUrl = (
    env.CONTROL_PLANE_URL ?? `http://localhost:${port}`
  ).replace(/\/+$/, "");

  return {
    port,
    databaseUrl,
    redisUrl,
    jwtSecret,
    jwtExpiresIn: env.JWT_EXPIRES_IN ?? "24h",
    internalServiceSecret,
    secretEncryptionKey,
    gatewayPublicUrl,
    controlPlanePublicUrl,
    stripeSecretKey,
    stripeWebhookSecret,
    stripeApiBase: (env.STRIPE_API_BASE ?? "https://api.stripe.com").replace(
      /\/+$/,
      "",
    ),
    stripeWebhookToleranceSeconds: parsePositiveInt(
      env.STRIPE_WEBHOOK_TOLERANCE_SECONDS,
      300,
      "STRIPE_WEBHOOK_TOLERANCE_SECONDS",
    ),
    promptPayProvider,
    promptPayReceiverId: env.PROMPTPAY_RECEIVER_ID ?? "0812345678",
    promptPayWebhookSecret: env.PROMPTPAY_WEBHOOK_SECRET ?? "",
    promptPayQrTtlSeconds: parsePositiveInt(
      env.PROMPTPAY_QR_TTL_SECONDS,
      900,
      "PROMPTPAY_QR_TTL_SECONDS",
    ),
    slipOkApiKey: env.SLIPOK_API_KEY ?? "",
    slipOkBranchId: env.SLIPOK_BRANCH_ID ?? "",
    slipOkApiBase: (
      env.SLIPOK_API_BASE ?? "https://api.slipok.com/api/line/apikey"
    ).replace(/\/+$/, ""),
    omiseSecretKey: env.OMISE_SECRET_KEY ?? "",
    omiseApiBase: (env.OMISE_API_BASE ?? "https://api.omise.co").replace(
      /\/+$/,
      "",
    ),
    gbPrimeToken: env.GBPRIME_TOKEN ?? "",
    gbPrimeApiBase: (env.GBPRIME_API_BASE ?? "https://api.gbprimepay.com").replace(
      /\/+$/,
      "",
    ),
    thbToMicroUsdRate: parsePositiveBigInt(
      env.THB_TO_MICRO_USD_RATE,
      28_500n,
      "THB_TO_MICRO_USD_RATE",
    ),
    corsOrigins: parseCorsOrigins(env.CORS_ORIGINS),
    allowMockBilling: nodeEnv !== "production" || env.ALLOW_MOCK_BILLING === "true",
  };
}
