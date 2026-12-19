import { describe, expect, spyOn, test } from "bun:test";
import { randomUUID } from "node:crypto";
import http, { type ClientRequest } from "node:http";
import https from "node:https";
import { EventEmitter } from "node:events";
import type Redis from "ioredis";
import { HttpProxyAgent } from "http-proxy-agent";
import { HttpsProxyAgent } from "https-proxy-agent";
import { SocksProxyAgent } from "socks-proxy-agent";
import {
  loadLuaScript,
  type AccountAvailability,
  type ConfigInvalidateEvent,
  type ModelPricingMicro,
} from "@gateway/shared-types";
import { encryptSecret, validateJournalLines, type createDb } from "@gateway/db";
import {
  createProxyAgent,
  createProxiedFetch,
  ProxyConfigError,
  sanitizeProxyUrl,
  type ProxiedFetch,
  type ProxiedResponse,
} from "./proxy-agent";

function mockJsonResponse(status: number, body: unknown): ProxiedResponse {
  const text = JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 200 ? "OK" : "ERR",
    headers: {},
    text: async () => text,
    json: async <T = unknown>() => JSON.parse(text) as T,
  };
}

function mockRawResponse(status: number, text: string): ProxiedResponse {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 200 ? "OK" : "ERR",
    headers: {},
    text: async () => text,
    json: async <T = unknown>() => JSON.parse(text) as T,
  };
}
import {
  createMaskedLogger,
  parseUsdToMicroUsd,
  type PluginAccountRecord,
  type PluginContext,
} from "./plugins/types";
import { extractBalanceMicro, xingchiPlugin } from "./plugins/xingchi";
import {
  computeJitterMs,
  createPostgresAccountRepository,
  createRedisVersionCounter,
  decryptAccountPluginConfig,
  PluginRunner,
  type AccountRepository,
  type AccountStatePatch,
  type AvailabilityPublisher,
} from "./plugin-runner";
import {
  createRedisUsageStreamClient,
  isNonTransientPostgresError,
  UsageStreamConsumer,
  type RecordUsageInput,
  type RecordUsageResult,
  type StreamMessage,
  type UsageBillingRepository,
  type UsageStreamRedisClient,
} from "./usage-consumer";
import {
  ExpiredHoldReconciler,
  type ExpiredHoldRedisClient,
} from "./hold-reconciler";

function makeUsageEventFields(
  overrides: Partial<Record<string, string>> = {},
): Record<string, string> {
  return {
    request_id: randomUUID(),
    hold_id: randomUUID(),
    team_id: randomUUID(),
    virtual_key_id: randomUUID(),
    pool_id: randomUUID(),
    upstream_account_id: randomUUID(),
    client_protocol: "openai_chat",
    upstream_protocol: "openai_chat",
    model_requested: "gpt-4o",
    model_served: "gpt-4o",
    status_code: "200",
    input_tokens: "1000",
    cached_tokens: "200",
    output_tokens: "500",
    estimated_hold_micro: "50000",
    actual_cost_micro: "7250",
    latency_ms: "420",
    ttft_ms: "110",
    turn_guard_triggered: "false",
    turn_guard_turns_before: "4",
    turn_guard_turns_after: "4",
    guardrail_action: "allow",
    error_code: "",
    created_at_ms: String(Date.now()),
    ...overrides,
  };
}

function makeAccount(
  overrides: Partial<PluginAccountRecord> = {},
): PluginAccountRecord {
  return {
    id: randomUUID(),
    name: "xingchi-relay-1",
    providerType: "relay",
    protocol: "openai_chat",
    baseUrl: "https://relay.example.test",
    apiKey: "sk-official-secret-1234567890",
    proxyUrl: "socks5h://proxyuser:proxypass@127.0.0.1:1080",
    pluginConfig: {
      plugin: "xingchi",
      checkin_base_url: "https://relay.example.test",
      checkin_token: "eyJhbGciOiJIUzI1NiJ9.payloadtoken123456.signature",
      jitter_min_ms: 100,
      jitter_max_ms: 500,
    },
    balanceMicro: 50_000n,
    lowBalanceThresholdMicro: 1_000_000n,
    status: "low_balance",
    ...overrides,
  };
}

describe("proxy-agent strict isolation & fail-closed", () => {
  test("creates proper agents for http, https, socks5, socks5h and masks credentials", () => {
    expect(createProxyAgent("http://user:pass@127.0.0.1:8080")).toBeDefined();
    expect(createProxyAgent("https://user:pass@127.0.0.1:8443")).toBeDefined();
    expect(createProxyAgent("socks5://user:pass@127.0.0.1:1080")).toBeDefined();
    expect(createProxyAgent("socks5h://user:pass@127.0.0.1:1080")).toBeDefined();

    const sanitized = sanitizeProxyUrl("socks5h://alice:supersecret@proxy.local:1080");
    expect(sanitized).not.toContain("supersecret");
    expect(sanitized).not.toContain("alice");
    expect(sanitized).toContain("proxy.local:1080");
  });

  test("selects HttpsProxyAgent for HTTPS targets over HTTP proxies and HttpProxyAgent for HTTP targets", () => {
    expect(createProxyAgent("http://127.0.0.1:8080", "https:")).toBeInstanceOf(
      HttpsProxyAgent,
    );
    expect(createProxyAgent("http://127.0.0.1:8080", "http:")).toBeInstanceOf(
      HttpProxyAgent,
    );
    expect(createProxyAgent("https://127.0.0.1:8443")).toBeInstanceOf(
      HttpsProxyAgent,
    );
    expect(createProxyAgent("http://127.0.0.1:8080")).toBeInstanceOf(
      HttpProxyAgent,
    );
    expect(createProxyAgent("socks5://127.0.0.1:1080", "https:")).toBeInstanceOf(
      SocksProxyAgent,
    );
    expect(createProxyAgent("socks5://127.0.0.1:1080", "http:")).toBeInstanceOf(
      SocksProxyAgent,
    );
  });

  test("createProxiedFetch binds and caches per-target-protocol agents (and shares one agent for socks5)", async () => {
    const capturedHttpsAgents: unknown[] = [];
    const capturedHttpAgents: unknown[] = [];

    const makeStubRequest = (
      _opts: unknown,
      cb?: (res: EventEmitter & { statusCode?: number; statusMessage?: string; headers: Record<string, string> }) => void,
    ) => {
      const req = new EventEmitter() as ClientRequest;
      req.write = () => true;
      req.end = () => {
        const res = new EventEmitter() as EventEmitter & {
          statusCode?: number;
          statusMessage?: string;
          headers: Record<string, string>;
        };
        res.statusCode = 200;
        res.statusMessage = "OK";
        res.headers = {};
        queueMicrotask(() => {
          cb?.(res);
          res.emit("data", Buffer.from("{}"));
          res.emit("end");
        });
        return req;
      };
      req.destroy = () => req;
      return req;
    };

    const httpsSpy = spyOn(https, "request").mockImplementation(((opts: unknown, cb: unknown) => {
      capturedHttpsAgents.push((opts as { agent?: unknown }).agent);
      return makeStubRequest(opts, cb as Parameters<typeof makeStubRequest>[1]);
    }) as typeof https.request);
    const httpSpy = spyOn(http, "request").mockImplementation(((opts: unknown, cb: unknown) => {
      capturedHttpAgents.push((opts as { agent?: unknown }).agent);
      return makeStubRequest(opts, cb as Parameters<typeof makeStubRequest>[1]);
    }) as typeof http.request);

    try {
      const factoryCalls: Array<string | undefined> = [];
      const proxiedHttp = createProxiedFetch("http://127.0.0.1:8080", {
        agentFactory: (url, proto) => {
          factoryCalls.push(proto);
          return createProxyAgent(url, proto);
        },
      });
      await proxiedHttp.fetch("https://api.xingchiapi.com/v1/models");
      await proxiedHttp.fetch("https://api.xingchiapi.com/api/v1/user/quota");
      await proxiedHttp.fetch("http://internal.example.test/health");
      await proxiedHttp.fetch("http://internal.example.test/models");

      expect(factoryCalls).toEqual(["https:", "http:"]);
      expect(capturedHttpsAgents).toHaveLength(2);
      expect(capturedHttpsAgents[0]).toBeInstanceOf(HttpsProxyAgent);
      expect(capturedHttpsAgents[0]).toBe(capturedHttpsAgents[1]);
      expect(capturedHttpAgents).toHaveLength(2);
      expect(capturedHttpAgents[0]).toBeInstanceOf(HttpProxyAgent);
      expect(capturedHttpAgents[0]).toBe(capturedHttpAgents[1]);

      const socksCalls: Array<string | undefined> = [];
      const proxiedSocks = createProxiedFetch("socks5://127.0.0.1:1080", {
        agentFactory: (url, proto) => {
          socksCalls.push(proto);
          return createProxyAgent(url, proto);
        },
      });
      await proxiedSocks.fetch("https://api.xingchiapi.com/v1/models");
      await proxiedSocks.fetch("http://internal.example.test/health");
      expect(socksCalls).toHaveLength(1);
      expect(capturedHttpsAgents[2]).toBeInstanceOf(SocksProxyAgent);
      expect(capturedHttpAgents[2]).toBe(capturedHttpsAgents[2]);
    } finally {
      httpsSpy.mockRestore();
      httpSpy.mockRestore();
    }
  });

  test("fails closed on empty, malformed, unsupported proxy URLs and requireProxy=true", () => {
    for (const bad of ["", "   ", "not-a-url", "ftp://proxy:21", "file:///etc/passwd"]) {
      expect(() => createProxyAgent(bad)).toThrow(ProxyConfigError);
      expect(() => createProxiedFetch(bad)).toThrow(ProxyConfigError);
    }

    expect(() =>
      createProxiedFetch("ftp://proxy:21", {
        agentFactory: () => new HttpProxyAgent("http://127.0.0.1:8080"),
      }),
    ).toThrow(ProxyConfigError);

    expect(() => createProxiedFetch(null, { requireProxy: true })).toThrow(
      ProxyConfigError,
    );
  });
});

describe("xingchi plugin (compliant API/token mode over proxiedFetch)", () => {
  test("extracts exact integer bigint balance_micro with zero float drift", () => {
    expect(parseUsdToMicroUsd("12.345678")).toBe(12_345_678n);
    expect(parseUsdToMicroUsd("0.1")).toBe(100_000n);
    expect(parseUsdToMicroUsd("100.009999999")).toBe(100_009_999n);
    expect(extractBalanceMicro({ data: { balance_micro: "987654321" } })).toBe(
      987_654_321n,
    );
    expect(extractBalanceMicro({ total_available: "5.25" })).toBe(5_250_000n);
    // NewAPI scale: 500,000 quota units = $1.00 (1,000,000 micro_usd)
    expect(extractBalanceMicro({ data: { quota: 2_500_000 } }, 500_000n)).toBe(
      5_000_000n,
    );
  });

  test("routes checkIn, fetchBalance, and healthCheck strictly through ctx.proxiedFetch", async () => {
    const calls: Array<{ url: string; method: string; auth?: string }> = [];
    const logs: string[] = [];
    const proxiedFetch: ProxiedFetch = async (url, init) => {
      calls.push({
        url,
        method: init?.method ?? "GET",
        auth: init?.headers?.Authorization,
      });
      if (url.endsWith("/api/v1/user/checkin")) {
        return mockJsonResponse(200, { success: true, data: { balance_micro: "2500000" } });
      }
      if (url.endsWith("/api/v1/user/quota")) {
        return mockJsonResponse(200, { data: { quota: 1_250_000 } });
      }
      return mockJsonResponse(200, { data: [] });
    };

    const account = makeAccount();
    const ctx: PluginContext = {
      proxiedFetch,
      proxyAgent: null,
      proxyUrlSanitized: "socks5h://***:***@127.0.0.1:1080",
      now: () => 1_700_000_000_000,
      logger: createMaskedLogger(
        { info: (m, meta) => logs.push(`${m} ${JSON.stringify(meta ?? {})}`) },
        [account.apiKey, String(account.pluginConfig.checkin_token)],
      ),
    };

    const ci = await xingchiPlugin.checkIn(account, ctx);
    expect(ci.ok).toBe(true);
    expect(ci.checkedIn).toBe(true);
    expect(ci.balanceMicro).toBe(2_500_000n);

    const bal = await xingchiPlugin.fetchBalance(account, ctx);
    expect(bal.ok).toBe(true);
    expect(bal.balanceMicro).toBe(2_500_000n);

    const health = await xingchiPlugin.healthCheck(account, ctx);
    expect(health.ok).toBe(true);
    expect(health.statusCode).toBe(200);

    expect(calls.length).toBe(3);
    expect(calls[0]!.url).toBe("https://relay.example.test/api/v1/user/checkin");
    expect(calls[0]!.method).toBe("POST");
    expect(calls[1]!.url).toBe("https://relay.example.test/api/v1/user/quota");
    expect(calls[2]!.url).toBe("https://relay.example.test/v1/models");

    // Ensure no raw secret leaked into logs
    const joined = logs.join("\n");
    expect(joined).not.toContain(account.apiKey);
    expect(joined).not.toContain(String(account.pluginConfig.checkin_token));
  });

  test("handles already-checked-in gracefully, skips checkIn without token, and falls back to credit_grants", async () => {
    const proxiedFetch: ProxiedFetch = async (url) => {
      if (url.endsWith("/api/v1/user/checkin")) {
        return mockJsonResponse(409, { message: "Already checked in today" });
      }
      if (url.endsWith("/api/v1/user/quota")) {
        return mockJsonResponse(404, { error: "not found" });
      }
      return mockJsonResponse(200, { total_available: "14.50" });
    };
    const ctx: PluginContext = {
      proxiedFetch,
      proxyAgent: null,
      proxyUrlSanitized: null,
      now: () => 1_700_000_000_000,
      logger: createMaskedLogger({ info: () => {}, warn: () => {}, error: () => {} }),
    };

    const withToken = makeAccount();
    const already = await xingchiPlugin.checkIn(withToken, ctx);
    expect(already.ok).toBe(true);
    expect(already.checkedIn).toBe(false);
    expect(already.alreadyCheckedIn).toBe(true);

    const apiKeyOnly = makeAccount({
      pluginConfig: { plugin: "xingchi", checkin_base_url: "https://relay.example.test" },
    });
    const skipped = await xingchiPlugin.checkIn(apiKeyOnly, ctx);
    expect(skipped.ok).toBe(true);
    expect(skipped.checkedIn).toBe(false);

    const fbBal = await xingchiPlugin.fetchBalance(apiKeyOnly, ctx);
    expect(fbBal.ok).toBe(true);
    expect(fbBal.balanceMicro).toBe(14_500_000n);
    expect(fbBal.source).toBe("/v1/dashboard/billing/credit_grants");
  });

  test("forwards extra_headers on checkIn/fetchBalance(primary+fallback)/healthCheck and handles HTML 200 or malformed balance cleanly", async () => {
    const capturedHeaders: Array<{ url: string; headers: Record<string, string> }> = [];
    let quotaStatus = 200;
    let mode: "html" | "bad_balance" | "fallback" = "html";

    const proxiedFetch: ProxiedFetch = async (url, init) => {
      capturedHeaders.push({ url, headers: { ...(init?.headers ?? {}) } });
      if (mode === "html") {
        return mockRawResponse(200, "<!DOCTYPE html><html>Just a moment...</html>");
      }
      if (mode === "bad_balance") {
        return mockJsonResponse(200, { success: true, data: { balance_usd: "not-a-usd" } });
      }
      if (url.endsWith("/api/v1/user/quota")) {
        return mockJsonResponse(quotaStatus, { error: "unauthorized" });
      }
      return mockRawResponse(200, "<html>Cloudflare fallback</html>");
    };

    const account = makeAccount({
      pluginConfig: {
        plugin: "xingchi",
        checkin_base_url: "https://relay.example.test",
        checkin_token: "eyJhbGciOiJIUzI1NiJ9.payloadtoken123456.signature",
        extra_headers: {
          "New-Api-User": "42",
          "Rix-Api-User": "99",
          "": "should-ignore",
          "Invalid-Num": 123,
        } as unknown as Record<string, unknown>,
      },
    });
    const ctx: PluginContext = {
      proxiedFetch,
      proxyAgent: null,
      proxyUrlSanitized: null,
      now: () => 1_700_000_000_000,
      logger: createMaskedLogger({ info: () => {}, warn: () => {}, error: () => {} }),
    };

    // HTML 200 Cloudflare page returns ok: false without throwing
    const ciHtml = await xingchiPlugin.checkIn(account, ctx);
    expect(ciHtml.ok).toBe(false);
    expect(ciHtml.checkedIn).toBe(false);

    const balHtml = await xingchiPlugin.fetchBalance(account, ctx);
    expect(balHtml.ok).toBe(false);

    await xingchiPlugin.healthCheck(account, ctx);

    // Malformed balance returns ok: false without throwing
    mode = "bad_balance";
    const ciBad = await xingchiPlugin.checkIn(account, ctx);
    expect(ciBad.ok).toBe(false);
    expect(ciBad.checkedIn).toBe(false);
    const balBad = await xingchiPlugin.fetchBalance(account, ctx);
    expect(balBad.ok).toBe(false);

    // Fallback billing HTML 200 returns ok: false without throwing and carries extra_headers
    mode = "fallback";
    quotaStatus = 403;
    const fbHtml = await xingchiPlugin.fetchBalance(account, ctx);
    expect(fbHtml.ok).toBe(false);
    expect(fbHtml.source).toBe("/v1/dashboard/billing/credit_grants");

    expect(capturedHeaders.length).toBe(7);
    for (const call of capturedHeaders) {
      expect(call.headers["New-Api-User"]).toBe("42");
      expect(call.headers["Rix-Api-User"]).toBe("99");
      expect(call.headers[""]).toBeUndefined();
      expect(call.headers["Invalid-Num"]).toBeUndefined();
    }
  });
});

describe("PluginRunner jitter, fail-closed proxy, and Redis availability toggles", () => {
  test("computes bounded randomized jitter", () => {
    expect(computeJitterMs(100, 500, () => 0)).toBe(100);
    expect(computeJitterMs(100, 500, () => 0.9999)).toBe(500);
    const mid = computeJitterMs(100, 500, () => 0.5);
    expect(mid).toBeGreaterThanOrEqual(100);
    expect(mid).toBeLessThanOrEqual(500);
  });

  test("toggles low_balance <-> active in DB, Redis gw:account:avail:{id}, and Pub/Sub", async () => {
    let remoteBalanceMicro = 200_000n;
    const stateUpdates: Array<{ id: string; balanceMicro?: bigint | null; status?: string }> = [];
    const redisAvail = new Map<string, AccountAvailability>();
    const pubEvents: ConfigInvalidateEvent[] = [];
    const sleptMs: number[] = [];

    const account = makeAccount({
      status: "active",
      balanceMicro: 2_000_000n,
      lowBalanceThresholdMicro: 1_000_000n,
    });

    const repo: AccountRepository = {
      listAccounts: async () => [account],
      updateAccountState: async (id, patch) => {
        stateUpdates.push({ id, balanceMicro: patch.balanceMicro, status: patch.status });
        if (patch.status) account.status = patch.status;
        if (patch.balanceMicro !== undefined) account.balanceMicro = patch.balanceMicro;
      },
    };
    const publisher: AvailabilityPublisher = {
      setAccountAvailability: async (id, avail) => {
        redisAvail.set(id, avail);
      },
      publishInvalidate: async (event) => {
        pubEvents.push(event);
      },
    };
    const mockFetch: ProxiedFetch = async (url) => {
      if (url.endsWith("/api/v1/user/checkin")) {
        return mockJsonResponse(200, { success: true });
      }
      if (url.endsWith("/api/v1/user/quota")) {
        return mockJsonResponse(200, { balance_micro: remoteBalanceMicro.toString() });
      }
      return mockJsonResponse(200, {});
    };

    const runner = new PluginRunner({
      repo,
      publisher,
      random: () => 0.5,
      sleep: async (ms) => {
        sleptMs.push(ms);
      },
      createFetch: () => ({ fetch: mockFetch, agent: null, proxyUrlSanitized: "socks5h://***:***@127.0.0.1:1080" }),
      now: () => 1_700_000_100_000,
      logger: createMaskedLogger({ info: () => {}, warn: () => {}, error: () => {} }),
    });

    // Drop below threshold -> low_balance
    const lowOutcome = await runner.runAccountCycle(account);
    expect(lowOutcome.nextStatus).toBe("low_balance");
    expect(lowOutcome.jitterMs).toBeGreaterThanOrEqual(100);
    expect(lowOutcome.jitterMs).toBeLessThanOrEqual(500);
    expect(sleptMs[0]).toBe(lowOutcome.jitterMs);
    expect(redisAvail.get(account.id)?.status).toBe("low_balance");
    expect(pubEvents[0]).toMatchObject({
      event: "account_availability",
      entity_id: account.id,
    });

    // Recover above threshold after check-in -> active
    remoteBalanceMicro = 2_500_000n;
    const recOutcome = await runner.runAccountCycle(account);
    expect(recOutcome.nextStatus).toBe("active");
    expect(redisAvail.get(account.id)?.status).toBe("active");
    expect(redisAvail.get(account.id)?.balance_micro).toBe(2_500_000);
    expect(redisAvail.get(account.id)?.reason).toBe("Balance recovered after check-in");
    expect(pubEvents.length).toBe(2);
    expect(stateUpdates.length).toBe(2);
  });

  test("decrypts control-plane checkin_token_encrypted cleanly while preserving plain checkin_token fixtures", async () => {
    const key = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
    const rawToken = "eyJhbGciOiJIUzI1NiJ9.xingchi-secret-token.sig";
    const encrypted = encryptSecret(rawToken, key);

    const decrypted = decryptAccountPluginConfig(
      { plugin: "xingchi", checkin_token_encrypted: encrypted, extra: "keep" },
      key,
    );
    expect(decrypted.checkin_token).toBe(rawToken);
    expect(decrypted.checkin_token_encrypted).toBeUndefined();
    expect(decrypted.extra).toBe("keep");

    const plain = decryptAccountPluginConfig(
      { plugin: "xingchi", checkin_token: "plain-fixture-token" },
      key,
    );
    expect(plain.checkin_token).toBe("plain-fixture-token");

    const emptyEnc = decryptAccountPluginConfig(
      { plugin: "xingchi", checkin_token_encrypted: "" },
      key,
    );
    expect(emptyEnc.checkin_token).toBeUndefined();

    let capturedAuth = "";
    const proxiedFetch: ProxiedFetch = async (_url, init) => {
      capturedAuth = init?.headers?.Authorization ?? "";
      return mockJsonResponse(200, { success: true, data: { balance_micro: "3000000" } });
    };
    const account = makeAccount({ pluginConfig: decrypted });
    const res = await xingchiPlugin.checkIn(account, {
      proxiedFetch,
      proxyAgent: null,
      proxyUrlSanitized: "socks5h://***:***@127.0.0.1:1080",
      now: () => 1_700_000_000_000,
      logger: createMaskedLogger({ info: () => {}, warn: () => {}, error: () => {} }, [rawToken]),
    });
    expect(res.ok).toBe(true);
    expect(res.checkedIn).toBe(true);
    expect(capturedAuth).toBe(`Bearer ${rawToken}`);
  });

  test("fails closed when account has malformed proxy URL (never calls plugin HTTP)", async () => {
    const errors: string[] = [];
    const repo: AccountRepository = {
      listAccounts: async () => [],
      updateAccountState: async (_id, patch) => {
        if (patch.lastError) errors.push(patch.lastError);
      },
    };
    const publisher: AvailabilityPublisher = {
      setAccountAvailability: async () => {},
      publishInvalidate: async () => {},
    };
    const runner = new PluginRunner({
      repo,
      publisher,
      sleep: async () => {},
      logger: createMaskedLogger({ info: () => {}, warn: () => {}, error: () => {} }),
    });

    const badAccount = makeAccount({ proxyUrl: "ftp://bad-proxy:21" });
    const outcome = await runner.runAccountCycle(badAccount);
    expect(outcome.error).toContain("UNSUPPORTED_PROXY_PROTOCOL");
    expect(outcome.healthy).toBe(false);
    expect(errors.length).toBe(1);
  });

  test("respects check-in cooldown and updates lastCheckinAt ONLY when checkedIn or alreadyCheckedIn", async () => {
    let checkInCalls = 0;
    let checkInMode: "checked_in" | "already" | "failed" | "no_token" = "checked_in";
    const patches: AccountStatePatch[] = [];
    const baseTime = 1_700_000_000_000;
    let nowMs = baseTime;

    const account = makeAccount({
      status: "active",
      balanceMicro: 2_000_000n,
      lowBalanceThresholdMicro: 1_000_000n,
      lastCheckinAt: new Date(baseTime - 60_000), // 1 min ago (within 24h cooldown)
      pluginConfig: {
        plugin: "xingchi",
        checkin_base_url: "https://relay.example.test",
        checkin_token: "token-1234567890",
        jitter_min_ms: 0,
        jitter_max_ms: 0,
      },
    });

    const repo: AccountRepository = {
      listAccounts: async () => [account],
      updateAccountState: async (_id, patch) => {
        patches.push(patch);
        if (patch.lastCheckinAt) {
          account.lastCheckinAt = patch.lastCheckinAt;
        }
      },
    };
    const publisher: AvailabilityPublisher = {
      setAccountAvailability: async () => {},
      publishInvalidate: async () => {},
    };
    const mockFetch: ProxiedFetch = async (url) => {
      if (url.endsWith("/api/v1/user/checkin")) {
        checkInCalls += 1;
        if (checkInMode === "already") {
          return mockJsonResponse(409, { message: "Already checked in" });
        }
        if (checkInMode === "failed") {
          return mockJsonResponse(500, { message: "upstream error" });
        }
        return mockJsonResponse(200, { success: true });
      }
      if (url.endsWith("/api/v1/user/quota")) {
        return mockJsonResponse(200, { balance_micro: "2000000" });
      }
      return mockJsonResponse(200, {});
    };

    const runner = new PluginRunner({
      repo,
      publisher,
      checkinCooldownMs: 3_600_000, // 1h
      sleep: async () => {},
      createFetch: () => ({ fetch: mockFetch, agent: null, proxyUrlSanitized: null }),
      now: () => nowMs,
      logger: createMaskedLogger({ info: () => {}, warn: () => {}, error: () => {} }),
    });

    // Within cooldown -> skips checkIn, still fetches balance & health, does NOT update lastCheckinAt
    await runner.runAccountCycle(account);
    expect(checkInCalls).toBe(0);
    expect(patches[0]!.lastCheckinAt).toBeUndefined();

    // After cooldown with failure -> calls checkIn, does NOT update lastCheckinAt
    nowMs = baseTime + 3_600_001;
    checkInMode = "failed";
    await runner.runAccountCycle(account);
    expect(checkInCalls).toBe(1);
    expect(patches[1]!.lastCheckinAt).toBeUndefined();

    // After cooldown with alreadyCheckedIn -> updates lastCheckinAt
    checkInMode = "already";
    await runner.runAccountCycle(account);
    expect(checkInCalls).toBe(2);
    expect(patches[2]!.lastCheckinAt?.getTime()).toBe(nowMs);

    // After cooldown with checkedIn -> updates lastCheckinAt
    nowMs += 3_600_001;
    checkInMode = "checked_in";
    await runner.runAccountCycle(account);
    expect(checkInCalls).toBe(3);
    expect(patches[3]!.lastCheckinAt?.getTime()).toBe(nowMs);

    // No token -> skipped, does NOT update lastCheckinAt
    nowMs += 3_600_001;
    account.pluginConfig = {
      plugin: "xingchi",
      checkin_base_url: "https://relay.example.test",
      jitter_min_ms: 0,
      jitter_max_ms: 0,
    };
    await runner.runAccountCycle(account);
    expect(checkInCalls).toBe(3);
    expect(patches[4]!.lastCheckinAt).toBeUndefined();
  });

  test("listAccounts skips rows with corrupted secrets without failing healthy siblings", async () => {
    const key = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
    const goodCheckinAt = new Date("2026-01-02T03:04:05.000Z");
    const errorLogs: string[] = [];

    const mockSql = (async () => [
      {
        id: "acct-corrupt",
        name: "corrupt-account",
        provider_type: "relay",
        protocol: "openai_chat",
        base_url: "https://bad.example.test",
        api_key_encrypted: "not-valid-ciphertext-blob",
        plugin_config: {},
        balance_micro: "1000",
        low_balance_threshold_micro: "500",
        status: "active",
        last_checkin_at: null,
        proxy_protocol: null,
        proxy_host: null,
        proxy_port: null,
        proxy_username: null,
        proxy_password_encrypted: null,
      },
      {
        id: "acct-good",
        name: "good-account",
        provider_type: "relay",
        protocol: "openai_chat",
        base_url: "https://good.example.test",
        api_key_encrypted: encryptSecret("sk-healthy-account-secret-123456", key),
        plugin_config: { plugin: "xingchi" },
        balance_micro: "5000000",
        low_balance_threshold_micro: "1000000",
        status: "active",
        last_checkin_at: goodCheckinAt.toISOString(),
        proxy_protocol: "http",
        proxy_host: "127.0.0.1",
        proxy_port: 8080,
        proxy_username: null,
        proxy_password_encrypted: null,
      },
    ]) as unknown as ReturnType<typeof createDb>["client"];

    const repo = createPostgresAccountRepository(
      mockSql,
      key,
      createMaskedLogger({
        info: () => {},
        warn: () => {},
        error: (msg, meta) => errorLogs.push(`${msg} ${JSON.stringify(meta ?? {})}`),
      }),
    );

    const accounts = await repo.listAccounts();
    expect(accounts).toHaveLength(1);
    expect(accounts[0]!.id).toBe("acct-good");
    expect(accounts[0]!.apiKey).toBe("sk-healthy-account-secret-123456");
    expect(accounts[0]!.proxyUrl).toBe("http://127.0.0.1:8080");
    expect(accounts[0]!.lastCheckinAt?.toISOString()).toBe(goodCheckinAt.toISOString());
    expect(errorLogs).toHaveLength(1);
    expect(errorLogs[0]).toContain("acct-corrupt");
    expect(errorLogs[0]).not.toContain("not-valid-ciphertext-blob");
  });

  test("awaits async shared versionCounter, reflects healthCheck failure in reason, and bounds runOnce concurrency", async () => {
    const incrKeys: string[] = [];
    const mockRedis = {
      incr: async (key: string) => {
        incrKeys.push(key);
        return 40 + incrKeys.length;
      },
    } as unknown as Redis;
    const versionCounter = createRedisVersionCounter(mockRedis);

    const availabilityMap = new Map<string, AccountAvailability>();
    const pubEvents: ConfigInvalidateEvent[] = [];
    let inFlight = 0;
    let maxInFlight = 0;

    const accounts: PluginAccountRecord[] = Array.from({ length: 5 }, (_, idx) =>
      makeAccount({
        id: `acct-${idx}`,
        name: `acct-${idx}`,
        status: idx === 4 ? "disabled" : idx === 0 ? "low_balance" : "active",
        balanceMicro: idx === 0 ? 100n : 2_000_000n,
        lowBalanceThresholdMicro: 1_000_000n,
        pluginConfig: {
          plugin: "xingchi",
          checkin_base_url: `https://acct-${idx}.example.test`,
          jitter_min_ms: 0,
          jitter_max_ms: 0,
        },
      }),
    );

    const repo: AccountRepository = {
      listAccounts: async () => accounts,
      updateAccountState: async () => {},
    };
    const publisher: AvailabilityPublisher = {
      setAccountAvailability: async (id, avail) => {
        availabilityMap.set(id, avail);
      },
      publishInvalidate: async (event) => {
        pubEvents.push(event);
      },
    };
    const balanceAwareFetch: ProxiedFetch = async (url) => {
      if (url.endsWith("/api/v1/user/quota")) {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((r) => setTimeout(r, 25));
        inFlight -= 1;
        return mockJsonResponse(200, {
          balance_micro: url.includes("acct-0.example.test") ? "500" : "2000000",
        });
      }
      if (url.endsWith("/v1/models")) {
        return mockJsonResponse(503, { error: "down" });
      }
      return mockJsonResponse(200, { success: true });
    };

    const runner = new PluginRunner({
      repo,
      publisher,
      versionCounter,
      concurrency: 2,
      sleep: async () => {},
      createFetch: () => ({ fetch: balanceAwareFetch, agent: null, proxyUrlSanitized: null }),
      now: () => 1_700_000_200_000,
      logger: createMaskedLogger({ info: () => {}, warn: () => {}, error: () => {} }),
    });

    const outcomes = await runner.runOnce();
    expect(outcomes.map((o) => o.accountId)).toEqual([
      "acct-0",
      "acct-1",
      "acct-2",
      "acct-3",
    ]);
    expect(maxInFlight).toBe(2);
    expect(incrKeys).toEqual([
      "gw:config:version",
      "gw:config:version",
      "gw:config:version",
      "gw:config:version",
    ]);
    expect(pubEvents.map((e) => e.version).sort((a, b) => a - b)).toEqual([
      41, 42, 43, 44,
    ]);
    // acct-0 had low_balance reason + appended health_check_failed
    expect(availabilityMap.get("acct-0")?.reason).toBe(
      "Balance 500 < threshold 1000000; health_check_failed: Health probe returned HTTP 503",
    );
    // acct-1 had null balance reason -> uses health error message directly
    expect(availabilityMap.get("acct-1")?.reason).toBe(
      "Health probe returned HTTP 503",
    );
  });
});

describe("UsageStreamConsumer idempotency, double-entry ledger, and DLQ", () => {
  test("deduplicates duplicate request_id, computes exact bigint cost, settles hold, and syncs balance", async () => {
    const seenRequestIds = new Set<string>();
    const postedJournals: Array<{ idempotencyKey: string; amount: bigint }> = [];
    const teamBalances = new Map<string, bigint>();
    const acked: string[] = [];
    const settledHolds: Array<{ holdId: string; actualCostMicro: bigint }> = [];
    const syncedBalances: Array<{ teamId: string; balance: bigint }> = [];

    const pricing: ModelPricingMicro = {
      input: 2_500_000n,
      cachedInput: 1_250_000n,
      output: 10_000_000n,
    };

    const repo: UsageBillingRepository = {
      getPricingForModel: async () => pricing,
      recordUsageAndBill: async (input: RecordUsageInput): Promise<RecordUsageResult> => {
        const isDup = seenRequestIds.has(input.event.request_id);
        seenRequestIds.add(input.event.request_id);

        if (isDup) {
          return {
            requestLogInserted: false,
            ledgerDuplicate: true,
            journalId: "j-dup",
            teamBalanceMicro: teamBalances.get(input.event.team_id) ?? null,
          };
        }

        // Validate balanced double-entry journal invariant explicitly
        validateJournalLines({
          idempotencyKey: `usage:${input.event.request_id}`,
          lines: [
            {
              creditAccountId: "acct-team-liability",
              teamId: input.event.team_id,
              direction: "debit",
              amountMicro: input.actualCostMicro,
              entryType: "usage_charge",
            },
            {
              creditAccountId: "acct-usage-revenue",
              teamId: null,
              direction: "credit",
              amountMicro: input.actualCostMicro,
              entryType: "usage_charge",
            },
          ],
        });

        postedJournals.push({
          idempotencyKey: `usage:${input.event.request_id}`,
          amount: input.actualCostMicro,
        });
        const nextBal = (teamBalances.get(input.event.team_id) ?? 10_000_000n) - input.actualCostMicro;
        teamBalances.set(input.event.team_id, nextBal);
        return {
          requestLogInserted: true,
          ledgerDuplicate: false,
          journalId: "j-1",
          teamBalanceMicro: nextBal,
        };
      },
    };

    const pendingQueue: StreamMessage[] = [];
    const redis: UsageStreamRedisClient = {
      ensureGroup: async () => {},
      readGroup: async () => [],
      claimStalePending: async () => pendingQueue.splice(0),
      ack: async (_s, _g, id) => {
        acked.push(id);
      },
      settleHold: async (params) => {
        settledHolds.push({
          holdId: params.holdId,
          actualCostMicro: params.actualCostMicro,
        });
        return {
          ok: settledHolds.length === 1,
          code: settledHolds.length === 1 ? "OK" : "HOLD_NOT_FOUND",
        };
      },
      syncTeamBalance: async (teamId, balance) => {
        syncedBalances.push({ teamId, balance });
      },
    };

    const consumer = new UsageStreamConsumer({
      redis,
      repo,
      logger: createMaskedLogger({ info: () => {}, warn: () => {}, error: () => {} }),
    });

    // 800 uncached * 2_500_000 + 200 cached * 1_250_000 + 500 output * 10_000_000
    // = 2_000_000_000 + 250_000_000 + 5_000_000_000 = 7_250_000_000 / 1_000_000 = 7_250n
    const sharedFields = makeUsageEventFields({
      actual_cost_micro: "999999", // should be recomputed from pricing!
      input_tokens: "1000",
      cached_tokens: "200",
      output_tokens: "500",
    });

    const first = await consumer.processMessage({ id: "1-0", fields: sharedFields });
    expect(first.status).toBe("processed");
    expect(first.actualCostMicro).toBe(7_250n);
    expect(first.ledgerPosted).toBe(true);
    expect(first.holdSettleCode).toBe("OK");

    // Replay duplicate request_id via stale pending recovery
    pendingQueue.push({ id: "2-0", fields: sharedFields });
    const reclaimed = await consumer.processBatch();
    expect(reclaimed.length).toBe(1);
    expect(reclaimed[0]!.status).toBe("duplicate");
    expect(reclaimed[0]!.ledgerPosted).toBe(false);
    expect(reclaimed[0]!.holdSettleCode).toBe("HOLD_NOT_FOUND");

    // Exactly ONE ledger journal posted and ONE balance sync performed
    expect(postedJournals.length).toBe(1);
    expect(syncedBalances.length).toBe(1);
    expect(syncedBalances[0]!.balance).toBe(10_000_000n - 7_250n);
    expect(acked).toEqual(["1-0", "2-0"]);
  });

  test("routes malformed events to DLQ and leaves transient DB errors pending for retry", async () => {
    const dlq: Array<Record<string, string>> = [];
    const acked: string[] = [];
    let shouldFail = true;

    const redis: UsageStreamRedisClient = {
      ensureGroup: async () => {},
      readGroup: async () => [],
      claimStalePending: async () => [],
      ack: async (_s, _g, id) => {
        acked.push(id);
      },
      sendToDlq: async (_s, fields) => {
        dlq.push(fields);
      },
      settleHold: async () => ({ ok: true, code: "OK" }),
      syncTeamBalance: async () => {},
    };

    const repo: UsageBillingRepository = {
      recordUsageAndBill: async () => {
        if (shouldFail) {
          throw new Error("postgres connection reset");
        }
        return {
          requestLogInserted: true,
          ledgerDuplicate: false,
          journalId: null,
          teamBalanceMicro: null,
        };
      },
    };

    const consumer = new UsageStreamConsumer({
      redis,
      repo,
      logger: createMaskedLogger({ info: () => {}, warn: () => {}, error: () => {} }),
    });

    const bad = await consumer.processMessage({
      id: "bad-1",
      fields: { request_id: "not-a-uuid" },
    });
    expect(bad.status).toBe("dlq");
    expect(dlq.length).toBe(1);
    expect(acked).toEqual(["bad-1"]);

    const transient = await consumer.processMessage({
      id: "retry-1",
      fields: makeUsageEventFields({ actual_cost_micro: "0" }),
    });
    expect(transient.status).toBe("retry");
    expect(acked).toEqual(["bad-1"]); // NOT acked!

    shouldFail = false;
    const recovered = await consumer.processMessage({
      id: "retry-1",
      fields: makeUsageEventFields({ actual_cost_micro: "0" }),
    });
    expect(recovered.status).toBe("processed");
    expect(acked).toEqual(["bad-1", "retry-1"]);
  });

  test("syncTeamBalance uses budget_credit.lua (delta 0, no CLAMPED_DOWN) and claimStalePending records deliveryCount", async () => {
    const evalCalls: Array<{ script: string; numKeys: number; args: string[] }> = [];
    const mockRedis = {
      eval: async (script: string, numKeys: number, ...args: string[]) => {
        evalCalls.push({ script, numKeys, args });
        if (args[1] === "0") {
          return [1, "EXISTS", "999999", "3"];
        }
        return [1, "ADJUSTED", "1002000", "4"];
      },
      call: async (cmd: string) => {
        if (cmd === "XPENDING") {
          return [["9-0", "worker-1", 45_000, 6]];
        }
        if (cmd === "XCLAIM") {
          return [["9-0", ["request_id", randomUUID()]]];
        }
        return null;
      },
    } as unknown as Redis;

    const client = createRedisUsageStreamClient(mockRedis);
    await client.syncTeamBalance("team-123", 500_000n);
    expect(evalCalls).toHaveLength(1);
    expect(evalCalls[0]!.script).toBe(loadLuaScript("budget_credit"));
    expect(evalCalls[0]!.script).not.toContain("CLAMPED_DOWN");
    expect(evalCalls[0]!.numKeys).toBe(1);
    expect(evalCalls[0]!.args).toEqual(["gw:bal:team-123", "0", "500000"]);

    // delta === 0n skips eval; non-zero runs safe 53-bit Lua script
    await client.adjustTeamBalanceDelta?.("team-123", 0n);
    expect(evalCalls).toHaveLength(1);
    await client.adjustTeamBalanceDelta?.("team-123", 2_000n);
    expect(evalCalls).toHaveLength(2);
    expect(evalCalls[1]!.script).toContain("9007199254740991");
    expect(evalCalls[1]!.args).toEqual(["gw:bal:team-123", "2000"]);

    const claimed = await client.claimStalePending("s", "g", "c", 30_000, 10);
    expect(claimed).toHaveLength(1);
    expect(claimed[0]!.id).toBe("9-0");
    expect(claimed[0]!.deliveryCount).toBe(6);
  });

  test("adjusts balance delta on HOLD_NOT_FOUND + pricing mismatch (without double-adjusting duplicates)", async () => {
    const deltas: Array<{ teamId: string; delta: bigint }> = [];
    const pricing: ModelPricingMicro = {
      input: 2_500_000n,
      cachedInput: 1_250_000n,
      output: 10_000_000n,
    };

    const repo: UsageBillingRepository = {
      getPricingForModel: async () => pricing,
      recordUsageAndBill: async (input) => ({
        requestLogInserted: input.event.error_code !== "dup",
        ledgerDuplicate: input.event.error_code === "dup",
        journalId: "j-delta",
        teamBalanceMicro: 1_000_000n,
      }),
    };
    const redis: UsageStreamRedisClient = {
      ensureGroup: async () => {},
      readGroup: async () => [],
      claimStalePending: async () => [],
      ack: async () => {},
      settleHold: async () => ({ ok: false, code: "HOLD_NOT_FOUND" }),
      syncTeamBalance: async () => {},
      adjustTeamBalanceDelta: async (teamId, delta) => {
        deltas.push({ teamId, delta });
      },
    };
    const consumer = new UsageStreamConsumer({
      redis,
      repo,
      logger: createMaskedLogger({ info: () => {}, warn: () => {}, error: () => {} }),
    });

    // Computed cost = 7_250n; Rust settled 10_000n -> refund +2_750n
    const overcharged = makeUsageEventFields({
      actual_cost_micro: "10000",
      input_tokens: "1000",
      cached_tokens: "200",
      output_tokens: "500",
    });
    await consumer.processMessage({ id: "d-1", fields: overcharged });

    // Computed cost = 7_250n; Rust settled 5_000n -> deduct -2_250n
    const undercharged = makeUsageEventFields({
      actual_cost_micro: "5000",
      input_tokens: "1000",
      cached_tokens: "200",
      output_tokens: "500",
    });
    await consumer.processMessage({ id: "d-2", fields: undercharged });

    // Duplicate replay -> must NOT adjust delta again
    const dup = makeUsageEventFields({
      actual_cost_micro: "10000",
      input_tokens: "1000",
      cached_tokens: "200",
      output_tokens: "500",
      error_code: "dup",
    });
    await consumer.processMessage({ id: "d-3", fields: dup });

    expect(deltas).toEqual([
      { teamId: overcharged.team_id!, delta: 2_750n },
      { teamId: undercharged.team_id!, delta: -2_250n },
    ]);
  });

  test("routes deliveryCount >= 5 and non-transient DB errors (22P02, 23503) to DLQ while keeping 23505 and ECONNRESET retryable", async () => {
    expect(isNonTransientPostgresError({ code: "22P02" })).toBe(true);
    expect(isNonTransientPostgresError({ cause: { code: "23503" } })).toBe(true);
    expect(
      isNonTransientPostgresError({
        cause: { cause: { cause: { cause: { code: "22003" } } } },
      }),
    ).toBe(true);
    expect(isNonTransientPostgresError({ code: "23505" })).toBe(false);
    expect(isNonTransientPostgresError({ code: "ECONNRESET" })).toBe(false);

    const dlq: Array<Record<string, string>> = [];
    const acked: string[] = [];
    let nextErr: unknown = null;

    const redis: UsageStreamRedisClient = {
      ensureGroup: async () => {},
      readGroup: async () => [],
      claimStalePending: async () => [],
      ack: async (_s, _g, id) => {
        acked.push(id);
      },
      sendToDlq: async (_s, fields) => {
        dlq.push(fields);
      },
      settleHold: async () => ({ ok: true, code: "OK" }),
      syncTeamBalance: async () => {},
    };
    const repo: UsageBillingRepository = {
      recordUsageAndBill: async () => {
        throw nextErr;
      },
    };
    const consumer = new UsageStreamConsumer({
      redis,
      repo,
      logger: createMaskedLogger({ info: () => {}, warn: () => {}, error: () => {} }),
    });

    const maxAttempts = await consumer.processMessage({
      id: "poison-1",
      fields: makeUsageEventFields(),
      deliveryCount: 5,
    });
    expect(maxAttempts.status).toBe("dlq");
    expect(dlq[0]!._dlq_reason).toBe("MAX_DELIVERY_ATTEMPTS_EXCEEDED");
    expect(dlq[0]!._dlq_delivery_count).toBe("5");

    nextErr = Object.assign(new Error("invalid input syntax"), { code: "22P02" });
    const badSyntax = await consumer.processMessage({
      id: "pg-22p02",
      fields: makeUsageEventFields(),
    });
    expect(badSyntax.status).toBe("dlq");
    expect(dlq[1]!._dlq_reason).toBe("NON_TRANSIENT_DB_ERROR");

    nextErr = new Error("wrapped", {
      cause: Object.assign(new Error("fk violation"), { code: "23503" }),
    });
    const fkErr = await consumer.processMessage({
      id: "pg-23503",
      fields: makeUsageEventFields(),
    });
    expect(fkErr.status).toBe("dlq");
    expect(dlq[2]!._dlq_reason).toBe("NON_TRANSIENT_DB_ERROR");

    nextErr = Object.assign(new Error("duplicate key"), { code: "23505" });
    const uniqueErr = await consumer.processMessage({
      id: "pg-23505",
      fields: makeUsageEventFields(),
    });
    expect(uniqueErr.status).toBe("retry");

    nextErr = Object.assign(new Error("connection reset"), { code: "ECONNRESET" });
    const connErr = await consumer.processMessage({
      id: "net-econnreset",
      fields: makeUsageEventFields(),
    });
    expect(connErr.status).toBe("retry");

    expect(acked).toEqual(["poison-1", "pg-22p02", "pg-23503"]);
  });
});

describe("ExpiredHoldReconciler", () => {
  test("releases expired holds, cleans stale ZSET members, skips non-expired holds, and isolates per-hold errors", async () => {
    const releasedCalls: Array<{
      holdId: string;
      nowMs: number;
      teamId: string;
      virtualKeyId: string;
    }> = [];
    const loggedErrors: string[] = [];
    const loggedWarnings: string[] = [];

    const owners = new Map<
      string,
      { teamId: string | null; virtualKeyId: string | null }
    >([
      ["hold-expired-1", { teamId: "team-1", virtualKeyId: "vk-1" }],
      ["hold-stale", { teamId: null, virtualKeyId: null }],
      ["hold-active", { teamId: "team-2", virtualKeyId: "vk-2" }],
      ["hold-throw", { teamId: "team-3", virtualKeyId: "vk-3" }],
      ["hold-mismatch", { teamId: "team-4", virtualKeyId: "vk-4" }],
      ["hold-expired-2", { teamId: "team-5", virtualKeyId: "vk-5" }],
    ]);

    const redis: ExpiredHoldRedisClient = {
      listExpiredHoldIds: async (nowMs, batchSize) => {
        expect(nowMs).toBe(1_700_000_500_000);
        expect(batchSize).toBe(10);
        return [
          "hold-expired-1",
          "hold-stale",
          "hold-active",
          "hold-throw",
          "hold-mismatch",
          "hold-expired-2",
        ];
      },
      getHoldOwner: async (holdId) =>
        owners.get(holdId) ?? { teamId: null, virtualKeyId: null },
      releaseExpiredHold: async (params) => {
        releasedCalls.push(params);
        switch (params.holdId) {
          case "hold-expired-1":
            return {
              ok: true,
              code: "RELEASED",
              releasedMicro: 12_500n,
              newAvailableMicro: 500_000n,
            };
          case "hold-stale":
            return {
              ok: false,
              code: "HOLD_NOT_FOUND",
              detail: "cleaned stale expiring member",
            };
          case "hold-active":
            return {
              ok: false,
              code: "NOT_EXPIRED",
              detail: "1700000900000",
            };
          case "hold-throw":
            throw new Error("redis timeout");
          case "hold-mismatch":
            return {
              ok: false,
              code: "HOLD_MISMATCH",
              detail: "hold owner mismatch",
            };
          case "hold-expired-2":
            return {
              ok: true,
              code: "RELEASED",
              releasedMicro: 7_500n,
              newAvailableMicro: 100_000n,
            };
          default:
            throw new Error(`unexpected holdId: ${params.holdId}`);
        }
      },
    };

    const reconciler = new ExpiredHoldReconciler({
      redis,
      batchSize: 10,
      now: () => 1_700_000_500_000,
      logger: createMaskedLogger({
        info: () => {},
        warn: (msg) => loggedWarnings.push(msg),
        error: (msg) => loggedErrors.push(msg),
      }),
    });

    const summary = await reconciler.reconcileOnce();
    expect(summary).toEqual({
      scanned: 6,
      released: 2,
      staleCleaned: 1,
      notExpired: 1,
      errors: 2,
      totalRefundedMicro: 20_000n,
    });
    expect(releasedCalls).toHaveLength(6);
    expect(releasedCalls[1]).toEqual({
      holdId: "hold-stale",
      nowMs: 1_700_000_500_000,
      teamId: "",
      virtualKeyId: "",
    });
    expect(loggedErrors).toHaveLength(1);
    expect(loggedWarnings).toHaveLength(1);
  });

  test("scheduler prevents overlapping ticks and stops cleanly", async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    let ticks = 0;

    const redis: ExpiredHoldRedisClient = {
      listExpiredHoldIds: async () => {
        ticks += 1;
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((r) => setTimeout(r, 40));
        inFlight -= 1;
        return [];
      },
      getHoldOwner: async () => ({ teamId: null, virtualKeyId: null }),
      releaseExpiredHold: async () => ({
        ok: false,
        code: "HOLD_NOT_FOUND",
        detail: "none",
      }),
    };

    const reconciler = new ExpiredHoldReconciler({
      redis,
      intervalMs: 10,
      logger: createMaskedLogger({ info: () => {}, warn: () => {}, error: () => {} }),
    });

    reconciler.startScheduler();
    await new Promise((r) => setTimeout(r, 75));
    reconciler.stop();

    expect(ticks).toBeGreaterThanOrEqual(1);
    expect(maxInFlight).toBe(1);
  });
});
