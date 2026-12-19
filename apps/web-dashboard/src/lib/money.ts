import {
  CENTS_PER_USD,
  MICRO_USD_PER_USD,
  SATANG_PER_THB,
} from "@gateway/shared-types/constants";
import {
  formatMicroUsd as sharedFormatMicroUsd,
  parseMicroUsd,
  thbSatangToMicroUsd,
  usdCentsToMicroUsd,
} from "@gateway/shared-types/money";

export { parseMicroUsd, thbSatangToMicroUsd, usdCentsToMicroUsd };

/** Adds ASCII thousands separators to an unsigned integer digit string (zero floats). */
function groupIntegerDigits(digits: string): string {
  return digits.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

/**
 * Coerces a strict decimal integer string or bigint to bigint.
 * Never uses parseFloat or Number().
 */
export function toBigIntStrict(value: bigint | string): bigint {
  if (typeof value === "bigint") {
    return value;
  }
  return parseMicroUsd(value.trim());
}

/**
 * Formats integer micro_usd (1 USD = 1_000_000 micro_usd) using pure BigInt div/mod.
 * Supports thousands grouping and optional trailing-zero trimming.
 */
export function formatMicroUsd(
  amountMicro: bigint | string,
  options?: {
    includeSymbol?: boolean;
    trimTrailingZeros?: boolean;
    minDecimals?: number;
    groupThousands?: boolean;
    showPlusSign?: boolean;
  },
): string {
  const value = toBigIntStrict(amountMicro);
  const includeSymbol = options?.includeSymbol ?? true;
  const trimTrailingZeros = options?.trimTrailingZeros ?? false;
  const minDecimals = options?.minDecimals ?? 2;
  const groupThousands = options?.groupThousands ?? true;
  const showPlusSign = options?.showPlusSign ?? false;

  if (!groupThousands && !showPlusSign) {
    return sharedFormatMicroUsd(value, {
      includeSymbol,
      trimTrailingZeros,
      minDecimals,
    });
  }

  const isNegative = value < 0n;
  const abs = isNegative ? -value : value;
  const wholeRaw = (abs / MICRO_USD_PER_USD).toString();
  const whole = groupThousands ? groupIntegerDigits(wholeRaw) : wholeRaw;
  let frac = (abs % MICRO_USD_PER_USD).toString().padStart(6, "0");

  if (trimTrailingZeros) {
    frac = frac.replace(/0+$/, "");
    if (frac.length < minDecimals) {
      frac = frac.padEnd(minDecimals, "0");
    }
  }

  const sign = isNegative ? "-" : showPlusSign && value > 0n ? "+" : "";
  const symbol = includeSymbol ? "$" : "";
  return frac.length > 0 ? `${sign}${symbol}${whole}.${frac}` : `${sign}${symbol}${whole}`;
}

/**
 * Strictly parses a USD decimal string (e.g. "12.50", "0.000001", "$1,250.25")
 * into exact bigint micro_usd with ZERO floating-point arithmetic.
 */
export function parseUsdToMicro(
  rawInput: string,
  options?: { allowNegative?: boolean },
): bigint {
  const allowNegative = options?.allowNegative ?? false;
  const cleaned = rawInput.trim().replaceAll(",", "").replace(/^\$/, "").trim();
  if (cleaned.length === 0) {
    throw new RangeError("USD amount is required");
  }

  const match = /^([+-]?)(\d+)(?:\.(\d*))?$/.exec(cleaned);
  if (!match) {
    throw new RangeError(`Invalid USD amount: "${rawInput}"`);
  }

  const signChar = match[1] ?? "";
  const wholeStr = match[2] ?? "0";
  const fracRaw = match[3] ?? "";

  if (signChar === "-" && !allowNegative) {
    throw new RangeError("USD amount cannot be negative");
  }
  if (fracRaw.length > 6) {
    throw new RangeError("USD amount supports at most 6 decimal places");
  }

  const whole = BigInt(wholeStr);
  const frac = BigInt(fracRaw.padEnd(6, "0"));
  const total = whole * MICRO_USD_PER_USD + frac;

  return signChar === "-" && total > 0n ? -total : total;
}

/**
 * Strictly parses a decimal minor-unit string (max 2 decimals) into integer minor units.
 * Shared by USD cents and THB satang parsers with zero IEEE-754 float math.
 */
function parseTwoDecimalMinorUnits(rawInput: string, label: string): bigint {
  const cleaned = rawInput
    .trim()
    .replaceAll(",", "")
    .replace(/^[$฿]/, "")
    .trim();
  if (cleaned.length === 0) {
    throw new RangeError(`${label} amount is required`);
  }
  const match = /^(\d+)(?:\.(\d*))?$/.exec(cleaned);
  if (!match) {
    throw new RangeError(`Invalid ${label} amount: "${rawInput}"`);
  }
  const wholeStr = match[1] ?? "0";
  const fracRaw = match[2] ?? "";
  if (fracRaw.length > 2) {
    throw new RangeError(`${label} amount supports at most 2 decimal places`);
  }
  const whole = BigInt(wholeStr);
  const frac = BigInt(fracRaw.padEnd(2, "0"));
  return whole * 100n + frac;
}

/** Parses a USD string (e.g. "25.50") to exact integer cents (2550n). */
export function parseUsdToCents(rawInput: string): bigint {
  return parseTwoDecimalMinorUnits(rawInput, "USD");
}

/** Parses a THB string (e.g. "350.00") to exact integer satang (35000n). */
export function parseThbToSatang(rawInput: string): bigint {
  return parseTwoDecimalMinorUnits(rawInput, "THB");
}

/** Formats integer THB satang (1 THB = 100 satang) using pure BigInt div/mod. */
export function formatSatangToThb(
  amountSatang: bigint | string,
  options?: { includeSymbol?: boolean; groupThousands?: boolean },
): string {
  const value = toBigIntStrict(amountSatang);
  const includeSymbol = options?.includeSymbol ?? true;
  const groupThousands = options?.groupThousands ?? true;
  const isNegative = value < 0n;
  const abs = isNegative ? -value : value;
  const wholeRaw = (abs / SATANG_PER_THB).toString();
  const whole = groupThousands ? groupIntegerDigits(wholeRaw) : wholeRaw;
  const frac = (abs % SATANG_PER_THB).toString().padStart(2, "0");
  const sign = isNegative ? "-" : "";
  const symbol = includeSymbol ? "฿" : "";
  return `${sign}${symbol}${whole}.${frac}`;
}

/** Formats integer USD cents (1 USD = 100 cents) using pure BigInt div/mod. */
export function formatCentsToUsd(
  amountCents: bigint | string,
  options?: { includeSymbol?: boolean; groupThousands?: boolean },
): string {
  const value = toBigIntStrict(amountCents);
  const includeSymbol = options?.includeSymbol ?? true;
  const groupThousands = options?.groupThousands ?? true;
  const isNegative = value < 0n;
  const abs = isNegative ? -value : value;
  const wholeRaw = (abs / CENTS_PER_USD).toString();
  const whole = groupThousands ? groupIntegerDigits(wholeRaw) : wholeRaw;
  const frac = (abs % CENTS_PER_USD).toString().padStart(2, "0");
  const sign = isNegative ? "-" : "";
  const symbol = includeSymbol ? "$" : "";
  return `${sign}${symbol}${whole}.${frac}`;
}

/** Formats integer basis points (0..10000) to percentage string (e.g. 9950 -> "99.50%"). */
export function formatBpsPercent(bps: number): string {
  const safe = Math.trunc(bps);
  const clamped = safe < 0 ? 0 : safe > 10_000 ? 10_000 : safe;
  const whole = Math.floor(clamped / 100);
  const frac = String(clamped % 100).padStart(2, "0");
  return `${whole}.${frac}%`;
}

/** Computes floor integer basis points (0..10000) from bigint part/total. */
export function computePercentBps(part: bigint, total: bigint): number {
  if (total <= 0n || part <= 0n) return 0;
  if (part >= total) return 10_000;
  return Number((part * 10_000n) / total);
}

/** Formats an integer token counter with ASCII commas using BigInt. */
export function formatTokenCount(value: bigint | string | number): string {
  const n = typeof value === "bigint" ? value : typeof value === "number" ? BigInt(Math.trunc(value)) : toBigIntStrict(value);
  const isNegative = n < 0n;
  const abs = isNegative ? -n : n;
  return `${isNegative ? "-" : ""}${groupIntegerDigits(abs.toString())}`;
}

/** Formats compact token count (e.g. 12500 -> "12.5k", 2400000 -> "2.40M") using BigInt math. */
export function formatTokenCompact(value: bigint | string | number): string {
  const n = typeof value === "bigint" ? value : typeof value === "number" ? BigInt(Math.trunc(value)) : toBigIntStrict(value);
  const isNegative = n < 0n;
  const abs = isNegative ? -n : n;
  const sign = isNegative ? "-" : "";

  if (abs >= 1_000_000_000n) {
    const whole = abs / 1_000_000_000n;
    const dec = ((abs % 1_000_000_000n) / 10_000_000n).toString().padStart(2, "0");
    return `${sign}${whole}.${dec}B`;
  }
  if (abs >= 1_000_000n) {
    const whole = abs / 1_000_000n;
    const dec = ((abs % 1_000_000n) / 10_000n).toString().padStart(2, "0");
    return `${sign}${whole}.${dec}M`;
  }
  if (abs >= 1_000n) {
    const whole = abs / 1_000n;
    const dec = ((abs % 1_000n) / 100n).toString();
    return `${sign}${whole}.${dec}k`;
  }
  return `${sign}${abs.toString()}`;
}

/** Formats an integer micro_usd-per-1M-tokens rate cleanly. */
export function formatMicroPer1M(rateMicro: bigint | string | number): string {
  const n =
    typeof rateMicro === "bigint"
      ? rateMicro
      : typeof rateMicro === "number"
        ? BigInt(Math.trunc(rateMicro))
        : toBigIntStrict(rateMicro);
  return `${formatMicroUsd(n, { trimTrailingZeros: true, minDecimals: 2 })}/1M`;
}
