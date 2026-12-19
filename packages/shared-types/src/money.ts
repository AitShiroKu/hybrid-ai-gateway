import {
  MICRO_USD_PER_CENT,
  MICRO_USD_PER_USD,
  SATANG_PER_THB,
  TOKENS_PER_PRICE_UNIT,
} from "./constants";

export interface ModelPricingMicro {
  /** Integer micro_usd per 1,000,000 uncached input tokens. */
  input: bigint;
  /** Integer micro_usd per 1,000,000 cached input tokens. */
  cachedInput: bigint;
  /** Integer micro_usd per 1,000,000 output tokens. */
  output: bigint;
}

export interface UsageTokensInput {
  /** Total prompt/input tokens INCLUDING cachedTokens. */
  inputTokens: bigint;
  /** Cached subset of inputTokens (0 <= cachedTokens <= inputTokens). */
  cachedTokens?: bigint;
  /** Generated output/completion tokens. */
  outputTokens: bigint;
}

export type CostRounding = "ceil" | "floor";

/**
 * Pure integer bigint usage cost calculation in micro_usd (zero IEEE-754 floats).
 * Defaults to ceiling rounding so non-zero token usage never silently bills 0 micro_usd.
 */
export function calculateUsageCostMicro(
  usage: UsageTokensInput,
  pricing: ModelPricingMicro,
  rounding: CostRounding = "ceil",
): bigint {
  const cachedTokens = usage.cachedTokens ?? 0n;
  if (usage.inputTokens < 0n || cachedTokens < 0n || usage.outputTokens < 0n) {
    throw new RangeError("Token counts must be non-negative bigints");
  }
  if (pricing.input < 0n || pricing.cachedInput < 0n || pricing.output < 0n) {
    throw new RangeError("Pricing rates must be non-negative bigints");
  }

  const boundedCached =
    cachedTokens > usage.inputTokens ? usage.inputTokens : cachedTokens;
  const uncachedInput = usage.inputTokens - boundedCached;

  const numerator =
    uncachedInput * pricing.input +
    boundedCached * pricing.cachedInput +
    usage.outputTokens * pricing.output;

  if (numerator === 0n) {
    return 0n;
  }

  if (rounding === "floor") {
    return numerator / TOKENS_PER_PRICE_UNIT;
  }
  return (numerator + (TOKENS_PER_PRICE_UNIT - 1n)) / TOKENS_PER_PRICE_UNIT;
}

/**
 * Converts integer THB satang (1 THB = 100 satang) to integer micro_usd using
 * THB_TO_MICRO_USD_RATE (integer micro_usd per 1 THB / 100 satang).
 * Uses floor integer division to prevent over-crediting.
 */
export function thbSatangToMicroUsd(
  amountSatang: bigint,
  microUsdPerThb: bigint,
): bigint {
  if (amountSatang < 0n) {
    throw new RangeError("amountSatang must be non-negative");
  }
  if (microUsdPerThb <= 0n) {
    throw new RangeError("microUsdPerThb must be strictly positive");
  }
  return (amountSatang * microUsdPerThb) / SATANG_PER_THB;
}

/**
 * Converts integer USD cents (1 USD = 100 cents) to exact integer micro_usd.
 */
export function usdCentsToMicroUsd(amountCents: bigint): bigint {
  if (amountCents < 0n) {
    throw new RangeError("amountCents must be non-negative");
  }
  return amountCents * MICRO_USD_PER_CENT;
}

/**
 * Formats integer micro_usd to a decimal USD string with zero floating point math.
 * Example: 1_234_567n -> "$1.234567", -500n -> "-$0.000500".
 */
export function formatMicroUsd(
  amountMicro: bigint,
  options?: { includeSymbol?: boolean; trimTrailingZeros?: boolean; minDecimals?: number },
): string {
  const includeSymbol = options?.includeSymbol ?? true;
  const trimTrailingZeros = options?.trimTrailingZeros ?? false;
  const minDecimals = options?.minDecimals ?? 2;

  const isNegative = amountMicro < 0n;
  const abs = isNegative ? -amountMicro : amountMicro;
  const whole = abs / MICRO_USD_PER_USD;
  let frac = (abs % MICRO_USD_PER_USD).toString().padStart(6, "0");

  if (trimTrailingZeros) {
    frac = frac.replace(/0+$/, "");
    if (frac.length < minDecimals) {
      frac = frac.padEnd(minDecimals, "0");
    }
  }

  const sign = isNegative ? "-" : "";
  const symbol = includeSymbol ? "$" : "";
  return frac.length > 0 ? `${sign}${symbol}${whole}.${frac}` : `${sign}${symbol}${whole}`;
}

/**
 * Parses a strict decimal integer string into bigint micro_usd.
 */
export function parseMicroUsd(value: string): bigint {
  if (!/^-?\d+$/.test(value)) {
    throw new RangeError(`Invalid integer micro_usd string: "${value}"`);
  }
  return BigInt(value);
}

/**
 * Safe conversion from bigint to JSON-serializable integer number for Redis JSON blobs.
 * Rejects values outside Number.MIN_SAFE_INTEGER..Number.MAX_SAFE_INTEGER.
 */
export function bigintToSafeInt(value: bigint): number {
  if (
    value > BigInt(Number.MAX_SAFE_INTEGER) ||
    value < BigInt(Number.MIN_SAFE_INTEGER)
  ) {
    throw new RangeError(`bigint ${value.toString()} exceeds JS safe integer range`);
  }
  return Number(value);
}
