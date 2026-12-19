import {
  parseExactMicroUsd,
  parseUsdToMicroUsd,
  type BalanceResult,
  type CheckInResult,
  type HealthResult,
  type PluginAccountRecord,
  type PluginContext,
  type ProviderPlugin,
} from "./types";

export const DEFAULT_XINGCHI_BASE_URL = "https://api.xingchiapi.com";
export const DEFAULT_XINGCHI_CHECKIN_PATH = "/api/v1/user/checkin";
export const DEFAULT_XINGCHI_QUOTA_PATH = "/api/v1/user/quota";
export const DEFAULT_XINGCHI_FALLBACK_BILLING_PATH =
  "/v1/dashboard/billing/credit_grants";
export const DEFAULT_XINGCHI_HEALTH_PATH = "/v1/models";
/** Standard NewAPI/OneAPI/relay quota unit scale: 500,000 quota units = $1.00 USD. */
export const DEFAULT_QUOTA_PER_USD = 500_000n;

interface XingchiPluginConfig {
  checkinBaseUrl: string;
  checkinToken: string | null;
  checkinPath: string;
  quotaPath: string;
  fallbackBillingPath: string;
  healthPath: string;
  quotaPerUsd: bigint;
  extraHeaders: Record<string, string>;
}

function getString(
  obj: Record<string, unknown>,
  key: string,
): string | undefined {
  const val = obj[key];
  return typeof val === "string" && val.trim().length > 0
    ? val.trim()
    : undefined;
}

function joinUrl(baseUrl: string, path: string): string {
  const cleanBase = baseUrl.replace(/\/+$/, "");
  const cleanPath = path.startsWith("/") ? path : `/${path}`;
  return `${cleanBase}${cleanPath}`;
}

function readConfig(account: PluginAccountRecord): XingchiPluginConfig {
  const cfg = account.pluginConfig ?? {};
  const checkinBaseUrl =
    getString(cfg, "checkin_base_url") ??
    (account.baseUrl ? account.baseUrl : DEFAULT_XINGCHI_BASE_URL);
  const checkinToken = getString(cfg, "checkin_token") ?? null;
  const checkinPath = getString(cfg, "checkin_path") ?? DEFAULT_XINGCHI_CHECKIN_PATH;
  const quotaPath = getString(cfg, "quota_path") ?? DEFAULT_XINGCHI_QUOTA_PATH;
  const fallbackBillingPath =
    getString(cfg, "fallback_billing_path") ??
    DEFAULT_XINGCHI_FALLBACK_BILLING_PATH;
  const healthPath = getString(cfg, "health_path") ?? DEFAULT_XINGCHI_HEALTH_PATH;

  let quotaPerUsd = DEFAULT_QUOTA_PER_USD;
  const rawQuotaScale = cfg.quota_per_usd;
  if (rawQuotaScale !== undefined && rawQuotaScale !== null) {
    const parsed = parseExactMicroUsd(rawQuotaScale);
    if (parsed > 0n) {
      quotaPerUsd = parsed;
    }
  }

  const extraHeaders: Record<string, string> = {};
  if (isRecord(cfg.extra_headers)) {
    for (const [key, value] of Object.entries(cfg.extra_headers)) {
      const trimmedKey = key.trim();
      if (trimmedKey.length > 0 && typeof value === "string") {
        extraHeaders[trimmedKey] = value;
      }
    }
  }

  return {
    checkinBaseUrl,
    checkinToken,
    checkinPath,
    quotaPath,
    fallbackBillingPath,
    healthPath,
    quotaPerUsd,
    extraHeaders,
  };
}

function safeExtractBalanceMicro(
  payload: unknown,
  quotaPerUsd: bigint,
): { ok: true; balanceMicro: bigint | null } | { ok: false; error: string } {
  try {
    return { ok: true, balanceMicro: extractBalanceMicro(payload, quotaPerUsd) };
  } catch (err) {
    return {
      ok: false,
      error:
        err instanceof Error
          ? err.message
          : "Malformed balance value in response",
    };
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Extracts exact integer bigint balance_micro from common Xingchi/relay payloads.
 * Uses pure BigInt integer math — zero IEEE-754 float arithmetic.
 */
export function extractBalanceMicro(
  payload: unknown,
  quotaPerUsd: bigint = DEFAULT_QUOTA_PER_USD,
): bigint | null {
  if (!isRecord(payload)) {
    return null;
  }
  const candidates: Record<string, unknown>[] = [];
  if (isRecord(payload.data)) {
    candidates.push(payload.data);
  }
  candidates.push(payload);

  for (const obj of candidates) {
    if (obj.balance_micro !== undefined && obj.balance_micro !== null) {
      return parseExactMicroUsd(obj.balance_micro);
    }
    if (obj.remaining_micro !== undefined && obj.remaining_micro !== null) {
      return parseExactMicroUsd(obj.remaining_micro);
    }
  }

  for (const obj of candidates) {
    for (const usdKey of [
      "balance_usd",
      "total_available",
      "remaining_usd",
      "credit_balance",
      "balance",
    ]) {
      const v = obj[usdKey];
      if (v !== undefined && v !== null && v !== "") {
        return parseUsdToMicroUsd(v);
      }
    }
  }

  for (const obj of candidates) {
    if (obj.quota !== undefined && obj.quota !== null && obj.quota !== "") {
      const quotaUnits = parseExactMicroUsd(obj.quota);
      return (quotaUnits * 1_000_000n) / quotaPerUsd;
    }
  }

  return null;
}

function looksAlreadyCheckedIn(status: number, bodyText: string): boolean {
  if (status === 409) {
    return true;
  }
  return /(already\s*checked|already\s*signed|duplicate\s*check|已签到|重复签到)/i.test(
    bodyText,
  );
}

/**
 * Official/compliant reference `xingchi` plugin (modeled after magpie-plugin-xingchi).
 *
 * Strictly uses official API keys or user-configured check-in Bearer tokens routed
 * exclusively through the account's assigned HTTP/SOCKS5 proxy (`ctx.proxiedFetch`).
 * NO browser automation, NO CDP session hijacking, NO CAPTCHA/Turnstile bypass.
 */
export const xingchiPlugin: ProviderPlugin = {
  name: "xingchi",

  async checkIn(
    account: PluginAccountRecord,
    ctx: PluginContext,
  ): Promise<CheckInResult> {
    const cfg = readConfig(account);

    if (!cfg.checkinToken) {
      ctx.logger.info(
        `[xingchi] Skipping check-in for account "${account.name}": only API key configured (no checkin_token; browser/Turnstile flows are disabled)`,
        { account_id: account.id, proxy: ctx.proxyUrlSanitized },
      );
      return {
        ok: true,
        checkedIn: false,
        message:
          "Skipped check-in: no checkin_token configured (official API key mode)",
      };
    }

    const url = joinUrl(cfg.checkinBaseUrl, cfg.checkinPath);
    const response = await ctx.proxiedFetch(url, {
      method: "POST",
      headers: {
        ...cfg.extraHeaders,
        Authorization: `Bearer ${cfg.checkinToken}`,
        Accept: "application/json",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({}),
    });

    const rawText = await response.text();
    let parsed: Record<string, unknown> | undefined;
    try {
      const json: unknown = JSON.parse(rawText);
      if (isRecord(json)) {
        parsed = json;
      }
    } catch {
      parsed = undefined;
    }

    if (looksAlreadyCheckedIn(response.status, rawText)) {
      const extracted = parsed
        ? safeExtractBalanceMicro(parsed, cfg.quotaPerUsd)
        : { ok: true as const, balanceMicro: null };
      const balanceMicro = extracted.ok ? extracted.balanceMicro : null;
      ctx.logger.info(
        `[xingchi] Account "${account.name}" already checked in today`,
        { account_id: account.id, status: response.status },
      );
      return {
        ok: true,
        checkedIn: false,
        alreadyCheckedIn: true,
        message: "Already checked in",
        balanceMicro,
        raw: parsed,
      };
    }

    if (!response.ok) {
      ctx.logger.warn(
        `[xingchi] Check-in failed for account "${account.name}" (HTTP ${response.status})`,
        { account_id: account.id, status: response.status },
      );
      return {
        ok: false,
        checkedIn: false,
        message: `Check-in returned HTTP ${response.status}`,
        raw: parsed,
      };
    }

    if (!parsed) {
      ctx.logger.warn(
        `[xingchi] Check-in returned non-JSON HTTP ${response.status} body for account "${account.name}"`,
        { account_id: account.id, status: response.status },
      );
      return {
        ok: false,
        checkedIn: false,
        message: `Check-in returned non-JSON response (HTTP ${response.status})`,
      };
    }

    // Some relay APIs return HTTP 200 with { success: false, message: "already checked in" }.
    if (parsed.success === false) {
      const msg = String(parsed.message ?? parsed.error ?? "Check-in rejected");
      const extracted = safeExtractBalanceMicro(parsed, cfg.quotaPerUsd);
      if (looksAlreadyCheckedIn(response.status, msg)) {
        return {
          ok: true,
          checkedIn: false,
          alreadyCheckedIn: true,
          message: msg,
          balanceMicro: extracted.ok ? extracted.balanceMicro : null,
          raw: parsed,
        };
      }
      return {
        ok: false,
        checkedIn: false,
        message: msg,
        raw: parsed,
      };
    }

    const extracted = safeExtractBalanceMicro(parsed, cfg.quotaPerUsd);
    if (!extracted.ok) {
      return {
        ok: false,
        checkedIn: false,
        message: `Check-in returned malformed balance value: ${extracted.error}`,
        raw: parsed,
      };
    }
    const balanceMicro = extracted.balanceMicro;

    ctx.logger.info(`[xingchi] Check-in succeeded for account "${account.name}"`, {
      account_id: account.id,
      balance_micro: balanceMicro !== null ? balanceMicro.toString() : null,
    });

    return {
      ok: true,
      checkedIn: true,
      alreadyCheckedIn: false,
      message: "Check-in succeeded",
      balanceMicro,
      raw: parsed,
    };
  },

  async fetchBalance(
    account: PluginAccountRecord,
    ctx: PluginContext,
  ): Promise<BalanceResult> {
    const cfg = readConfig(account);
    const primaryToken = cfg.checkinToken ?? account.apiKey;
    const quotaUrl = joinUrl(cfg.checkinBaseUrl, cfg.quotaPath);

    const quotaRes = await ctx.proxiedFetch(quotaUrl, {
      method: "GET",
      headers: {
        ...cfg.extraHeaders,
        Authorization: `Bearer ${primaryToken}`,
        Accept: "application/json",
      },
    });

    if (quotaRes.ok) {
      let body: unknown;
      try {
        body = await quotaRes.json<unknown>();
      } catch (err) {
        return {
          ok: false,
          balanceMicro: null,
          currency: "USD",
          source: cfg.quotaPath,
          message: `Quota endpoint returned invalid JSON: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
      const extracted = safeExtractBalanceMicro(body, cfg.quotaPerUsd);
      if (!extracted.ok) {
        return {
          ok: false,
          balanceMicro: null,
          currency: "USD",
          source: cfg.quotaPath,
          message: `Quota endpoint returned malformed balance value: ${extracted.error}`,
        };
      }
      if (extracted.balanceMicro !== null) {
        return {
          ok: true,
          balanceMicro: extracted.balanceMicro,
          currency: "USD",
          source: cfg.quotaPath,
        };
      }
      return {
        ok: false,
        balanceMicro: null,
        currency: "USD",
        source: cfg.quotaPath,
        message: "Quota endpoint returned no recognizable balance field",
      };
    }

    // Fallback to OpenAI-compatible billing endpoint using official API key.
    if (
      account.apiKey &&
      (quotaRes.status === 401 ||
        quotaRes.status === 403 ||
        quotaRes.status === 404)
    ) {
      const fallbackUrl = joinUrl(
        account.baseUrl || cfg.checkinBaseUrl,
        cfg.fallbackBillingPath,
      );
      const fbRes = await ctx.proxiedFetch(fallbackUrl, {
        method: "GET",
        headers: {
          ...cfg.extraHeaders,
          Authorization: `Bearer ${account.apiKey}`,
          Accept: "application/json",
        },
      });
      if (fbRes.ok) {
        let body: unknown;
        try {
          body = await fbRes.json<unknown>();
        } catch (err) {
          return {
            ok: false,
            balanceMicro: null,
            currency: "USD",
            source: cfg.fallbackBillingPath,
            message: `Fallback billing endpoint returned invalid JSON: ${err instanceof Error ? err.message : String(err)}`,
          };
        }
        const extracted = safeExtractBalanceMicro(body, cfg.quotaPerUsd);
        if (!extracted.ok) {
          return {
            ok: false,
            balanceMicro: null,
            currency: "USD",
            source: cfg.fallbackBillingPath,
            message: `Fallback billing endpoint returned malformed balance value: ${extracted.error}`,
          };
        }
        if (extracted.balanceMicro !== null) {
          return {
            ok: true,
            balanceMicro: extracted.balanceMicro,
            currency: "USD",
            source: cfg.fallbackBillingPath,
          };
        }
        return {
          ok: false,
          balanceMicro: null,
          currency: "USD",
          source: cfg.fallbackBillingPath,
          message: "Fallback billing endpoint returned no recognizable balance field",
        };
      }
      return {
        ok: false,
        balanceMicro: null,
        currency: "USD",
        source: cfg.fallbackBillingPath,
        message: `Balance probe failed (quota HTTP ${quotaRes.status}, fallback HTTP ${fbRes.status})`,
      };
    }

    return {
      ok: false,
      balanceMicro: null,
      currency: "USD",
      source: cfg.quotaPath,
      message: `Quota endpoint returned HTTP ${quotaRes.status}`,
    };
  },

  async healthCheck(
    account: PluginAccountRecord,
    ctx: PluginContext,
  ): Promise<HealthResult> {
    const cfg = readConfig(account);
    const url = joinUrl(account.baseUrl || cfg.checkinBaseUrl, cfg.healthPath);
    const started = ctx.now();

    try {
      const res = await ctx.proxiedFetch(url, {
        method: "GET",
        headers: {
          ...cfg.extraHeaders,
          Authorization: `Bearer ${account.apiKey}`,
          Accept: "application/json",
        },
      });
      const latencyMs = Math.max(0, ctx.now() - started);
      return {
        ok: res.ok,
        statusCode: res.status,
        latencyMs,
        message: res.ok ? "ok" : `Health probe returned HTTP ${res.status}`,
      };
    } catch (err) {
      const latencyMs = Math.max(0, ctx.now() - started);
      return {
        ok: false,
        statusCode: 0,
        latencyMs,
        message: err instanceof Error ? err.message : "Health probe failed",
      };
    }
  },
};
