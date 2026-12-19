import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export type LuaScriptName =
  | "budget_hold"
  | "budget_settle"
  | "budget_release_expired"
  | "budget_credit";

const LUA_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "../lua");
const scriptCache = new Map<LuaScriptName, string>();

/**
 * Loads and caches a canonical Redis Lua script from packages/shared-types/lua/.
 */
export function loadLuaScript(name: LuaScriptName): string {
  const cached = scriptCache.get(name);
  if (cached !== undefined) {
    return cached;
  }
  const filePath = resolve(LUA_DIR, `${name}.lua`);
  const source = readFileSync(filePath, "utf8");
  scriptCache.set(name, source);
  return source;
}

export type BudgetHoldResult =
  | { ok: true; code: "OK"; remainingAvailableMicro: bigint }
  | { ok: false; code: string; detail: string };

export type BudgetSettleResult =
  | {
      ok: true;
      code: "OK";
      newAvailableMicro: bigint;
      deltaMicro: bigint;
      overshootMicro: bigint;
    }
  | { ok: false; code: string; detail: string };

export type BudgetReleaseExpiredResult =
  | {
      ok: true;
      code: "RELEASED";
      releasedMicro: bigint;
      newAvailableMicro: bigint;
    }
  | { ok: false; code: string; detail: string };

export type BudgetCreditResult =
  | {
      ok: true;
      code: "CREDITED" | "INITIALIZED" | "EXISTS";
      availableMicro: bigint;
      version: number;
    }
  | { ok: false; code: string; detail: string };

export function parseBudgetHoldResult(raw: unknown): BudgetHoldResult {
  if (!Array.isArray(raw) || raw.length < 3) {
    return { ok: false, code: "INVALID_RESPONSE", detail: String(raw) };
  }
  const status = Number(raw[0]);
  const code = String(raw[1]);
  const detail = String(raw[2]);
  if (status === 1) {
    return {
      ok: true,
      code: "OK",
      remainingAvailableMicro: BigInt(detail),
    };
  }
  return { ok: false, code, detail };
}

export function parseBudgetSettleResult(raw: unknown): BudgetSettleResult {
  if (!Array.isArray(raw) || raw.length < 3) {
    return { ok: false, code: "INVALID_RESPONSE", detail: String(raw) };
  }
  const status = Number(raw[0]);
  const code = String(raw[1]);
  if (status === 1 && raw.length >= 5) {
    return {
      ok: true,
      code: "OK",
      newAvailableMicro: BigInt(String(raw[2])),
      deltaMicro: BigInt(String(raw[3])),
      overshootMicro: BigInt(String(raw[4])),
    };
  }
  return { ok: false, code, detail: String(raw[2]) };
}

export function parseBudgetReleaseExpiredResult(
  raw: unknown,
): BudgetReleaseExpiredResult {
  if (!Array.isArray(raw) || raw.length < 3) {
    return { ok: false, code: "INVALID_RESPONSE", detail: String(raw) };
  }
  const status = Number(raw[0]);
  const code = String(raw[1]);
  if (status === 1 && raw.length >= 4) {
    return {
      ok: true,
      code: "RELEASED",
      releasedMicro: BigInt(String(raw[2])),
      newAvailableMicro: BigInt(String(raw[3])),
    };
  }
  return { ok: false, code, detail: String(raw[2]) };
}

export function parseBudgetCreditResult(raw: unknown): BudgetCreditResult {
  if (!Array.isArray(raw) || raw.length < 3) {
    return { ok: false, code: "INVALID_RESPONSE", detail: String(raw) };
  }
  const status = Number(raw[0]);
  const code = String(raw[1]);
  if (
    status === 1 &&
    raw.length >= 4 &&
    (code === "CREDITED" || code === "INITIALIZED" || code === "EXISTS")
  ) {
    return {
      ok: true,
      code,
      availableMicro: BigInt(String(raw[2])),
      version: Number(raw[3]),
    };
  }
  return { ok: false, code, detail: String(raw[2]) };
}
