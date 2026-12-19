import { badRequest, isValidUuid } from "./errors";

export function parsePagination(query: {
  limit?: string;
  offset?: string;
}): { limit: number; offset: number } {
  const rawLimit = query.limit ?? "50";
  const rawOffset = query.offset ?? "0";
  if (!/^\d+$/.test(rawLimit) || !/^\d+$/.test(rawOffset)) {
    throw badRequest("limit and offset must be non-negative integers");
  }
  const limit = Math.min(Math.max(Number(rawLimit), 1), 200);
  const offset = Math.max(Number(rawOffset), 0);
  return { limit, offset };
}

export function assertUuid(id: string, field = "id"): string {
  if (!isValidUuid(id)) {
    throw badRequest(`Invalid UUID for ${field}`);
  }
  return id;
}

export function slugifyTeamName(name: string): string {
  const base = name
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  const suffix = crypto.randomUUID().slice(0, 6);
  return `${base || "team"}-${suffix}`;
}

export function toIsoOrNull(value: Date | null | undefined): string | null {
  return value ? value.toISOString() : null;
}

export function parseOptionalBigInt(
  value: string | null | undefined,
  field: string,
): bigint | null {
  if (value === undefined || value === null) return null;
  if (!/^\d+$/.test(value)) {
    throw badRequest(`${field} must be a non-negative integer string`);
  }
  return BigInt(value);
}

export function parseOptionalTimestamp(
  value: string | null | undefined,
  field: string,
): Date | null {
  if (value === undefined || value === null) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw badRequest(`${field} must be a valid ISO-8601 datetime`);
  }
  return date;
}

/**
 * Formats integer THB satang (1 THB = 100 satang) to decimal string with zero floats.
 * Example: 10050n -> "100.50", 5n -> "0.05".
 */
export function formatSatangDecimal(satang: bigint): string {
  if (satang < 0n) {
    throw new RangeError("satang must be non-negative");
  }
  const baht = satang / 100n;
  const frac = (satang % 100n).toString().padStart(2, "0");
  return `${baht}.${frac}`;
}
