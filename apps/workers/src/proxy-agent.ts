import http, { type Agent as HttpAgent } from "node:http";
import https from "node:https";
import { HttpProxyAgent } from "http-proxy-agent";
import { HttpsProxyAgent } from "https-proxy-agent";
import { SocksProxyAgent } from "socks-proxy-agent";

export type ProxyAgentInstance = HttpAgent;

export class ProxyConfigError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "ProxyConfigError";
    this.code = code;
  }
}

export interface ProxiedFetchInit {
  method?: string;
  headers?: Record<string, string>;
  body?: string | Uint8Array | Buffer;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface ProxiedResponse {
  ok: boolean;
  status: number;
  statusText: string;
  headers: Record<string, string>;
  text(): Promise<string>;
  json<T = unknown>(): Promise<T>;
}

export type ProxiedFetch = (
  url: string,
  init?: ProxiedFetchInit,
) => Promise<ProxiedResponse>;

export interface CreateProxiedFetchOptions {
  /** If true, reject null/undefined proxyUrl instead of making a direct connection. */
  requireProxy?: boolean;
  defaultTimeoutMs?: number;
  /** Optional custom agent factory for unit tests. */
  agentFactory?: (
    proxyUrl: string,
    targetProtocol?: "http:" | "https:",
  ) => ProxyAgentInstance;
}

const SUPPORTED_PROXY_PROTOCOLS = new Set([
  "http:",
  "https:",
  "socks:",
  "socks4:",
  "socks4a:",
  "socks5:",
  "socks5h:",
]);

/**
 * Strips credentials from a proxy URL so errors/logs never expose passwords.
 */
export function sanitizeProxyUrl(proxyUrl: string): string {
  try {
    const parsed = new URL(proxyUrl);
    if (parsed.username || parsed.password) {
      parsed.username = "***";
      parsed.password = "***";
    }
    return parsed.toString();
  } catch {
    return "<malformed-proxy-url>";
  }
}

interface ParsedProxyUrl {
  normalized: string;
  protocol: string;
  isSocks: boolean;
}

function parseAndValidateProxyUrl(proxyUrl: string): ParsedProxyUrl {
  if (typeof proxyUrl !== "string" || proxyUrl.trim().length === 0) {
    throw new ProxyConfigError(
      "EMPTY_PROXY_URL",
      "Proxy URL must be a non-empty string",
    );
  }

  let parsed: URL;
  try {
    parsed = new URL(proxyUrl.trim());
  } catch {
    throw new ProxyConfigError(
      "MALFORMED_PROXY_URL",
      "Malformed proxy URL (failed strict URL parse)",
    );
  }

  const protocol = parsed.protocol.toLowerCase();
  if (!SUPPORTED_PROXY_PROTOCOLS.has(protocol)) {
    throw new ProxyConfigError(
      "UNSUPPORTED_PROXY_PROTOCOL",
      `Unsupported proxy protocol: ${protocol}`,
    );
  }

  if (!parsed.hostname) {
    throw new ProxyConfigError(
      "MISSING_PROXY_HOST",
      "Proxy URL is missing a hostname",
    );
  }

  if (parsed.port) {
    const portNum = Number(parsed.port);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
      throw new ProxyConfigError(
        "INVALID_PROXY_PORT",
        `Invalid proxy port in ${sanitizeProxyUrl(proxyUrl)}`,
      );
    }
  }

  return {
    normalized: parsed.toString(),
    protocol,
    isSocks: protocol.startsWith("socks"),
  };
}

/**
 * Creates a strict per-account HTTP/HTTPS/SOCKS5/SOCKS5H proxy agent.
 * Uses HttpsProxyAgent (CONNECT tunnel) for HTTPS targets over HTTP/HTTPS proxies,
 * HttpProxyAgent for HTTP targets over HTTP/HTTPS proxies, and SocksProxyAgent for SOCKS*.
 * Fails closed on empty, malformed, or unsupported proxy URLs.
 */
export function createProxyAgent(
  proxyUrl: string,
  targetProtocol?: "http:" | "https:",
): ProxyAgentInstance {
  const { normalized, protocol, isSocks } = parseAndValidateProxyUrl(proxyUrl);

  if (isSocks) {
    // socks:, socks4:, socks4a:, socks5:, socks5h:
    return new SocksProxyAgent(normalized);
  }

  if (
    targetProtocol === "https:" ||
    (targetProtocol === undefined && protocol === "https:")
  ) {
    return new HttpsProxyAgent(normalized);
  }

  return new HttpProxyAgent(normalized);
}

/**
 * Creates a fetch-like function whose every HTTP/HTTPS request strictly binds
 * to the per-account proxy Agent via Node http.request / https.request.
 * Maintains per-target-protocol cached agents (or a single shared agent for SOCKS*).
 * Never silently falls back to a direct connection when proxyUrl is configured.
 */
export function createProxiedFetch(
  proxyUrl: string | null | undefined,
  options: CreateProxiedFetchOptions = {},
): {
  fetch: ProxiedFetch;
  agent: ProxyAgentInstance | null;
  proxyUrlSanitized: string | null;
} {
  const defaultTimeoutMs = options.defaultTimeoutMs ?? 15_000;
  const factory = options.agentFactory ?? createProxyAgent;

  let parsedProxy: ParsedProxyUrl | null = null;
  let proxyUrlSanitized: string | null = null;
  const agentsByProtocol = new Map<"http:" | "https:", ProxyAgentInstance>();
  let sharedSocksAgent: ProxyAgentInstance | null = null;

  if (proxyUrl === null || proxyUrl === undefined) {
    if (options.requireProxy) {
      throw new ProxyConfigError(
        "PROXY_REQUIRED",
        "Proxy URL is required for this account but none was configured",
      );
    }
  } else {
    // Eagerly validate any configured string (including whitespace/malformed) so we fail closed immediately.
    parsedProxy = parseAndValidateProxyUrl(proxyUrl);
    proxyUrlSanitized = sanitizeProxyUrl(proxyUrl);
  }

  const getAgentForTarget = (
    targetProtocol: "http:" | "https:",
  ): ProxyAgentInstance | false => {
    if (proxyUrl === null || proxyUrl === undefined || !parsedProxy) {
      return false;
    }
    if (parsedProxy.isSocks) {
      if (!sharedSocksAgent) {
        sharedSocksAgent = factory(proxyUrl, targetProtocol);
      }
      return sharedSocksAgent;
    }
    const cached = agentsByProtocol.get(targetProtocol);
    if (cached) {
      return cached;
    }
    const created = factory(proxyUrl, targetProtocol);
    agentsByProtocol.set(targetProtocol, created);
    return created;
  };

  const proxiedFetch: ProxiedFetch = (rawUrl, init = {}) => {
    let target: URL;
    try {
      target = new URL(rawUrl);
    } catch {
      return Promise.reject(
        new ProxyConfigError("INVALID_TARGET_URL", `Invalid target URL: ${rawUrl}`),
      );
    }

    if (target.protocol !== "http:" && target.protocol !== "https:") {
      return Promise.reject(
        new ProxyConfigError(
          "UNSUPPORTED_TARGET_PROTOCOL",
          `Unsupported target protocol: ${target.protocol}`,
        ),
      );
    }

    const targetProtocol = target.protocol as "http:" | "https:";
    const transport = targetProtocol === "https:" ? https : http;
    const method = (init.method ?? "GET").toUpperCase();
    const timeoutMs = init.timeoutMs ?? defaultTimeoutMs;
    const headers: Record<string, string> = { ...(init.headers ?? {}) };

    let bodyBuf: Buffer | undefined;
    if (init.body !== undefined) {
      bodyBuf =
        typeof init.body === "string"
          ? Buffer.from(init.body, "utf8")
          : Buffer.from(init.body);
      if (
        !Object.keys(headers).some((k) => k.toLowerCase() === "content-length")
      ) {
        headers["Content-Length"] = String(bodyBuf.byteLength);
      }
    }

    return new Promise<ProxiedResponse>((resolve, reject) => {
      const req = transport.request(
        {
          protocol: targetProtocol,
          hostname: target.hostname,
          port: target.port || (targetProtocol === "https:" ? 443 : 80),
          path: `${target.pathname}${target.search}`,
          method,
          headers,
          // Strictly bind the per-account proxy agent selected for target.protocol;
          // pass false when no proxy is configured so we never reuse a mutated global agent.
          agent: getAgentForTarget(targetProtocol),
          timeout: timeoutMs,
          signal: init.signal,
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (chunk: Buffer | string) => {
            chunks.push(
              typeof chunk === "string" ? Buffer.from(chunk) : chunk,
            );
          });
          res.on("end", () => {
            const rawText = Buffer.concat(chunks).toString("utf8");
            const status = res.statusCode ?? 0;
            const statusText = res.statusMessage ?? "";
            const resHeaders: Record<string, string> = {};
            for (const [k, v] of Object.entries(res.headers)) {
              if (typeof v === "string") {
                resHeaders[k.toLowerCase()] = v;
              } else if (Array.isArray(v)) {
                resHeaders[k.toLowerCase()] = v.join(", ");
              }
            }
            resolve({
              ok: status >= 200 && status < 300,
              status,
              statusText,
              headers: resHeaders,
              text: async () => rawText,
              json: async <T = unknown>() => JSON.parse(rawText) as T,
            });
          });
          res.on("error", reject);
        },
      );

      req.on("timeout", () => {
        req.destroy(
          new Error(
            `Upstream request timed out after ${timeoutMs}ms${proxyUrlSanitized ? ` via ${proxyUrlSanitized}` : ""}`,
          ),
        );
      });
      req.on("error", reject);

      if (bodyBuf !== undefined) {
        req.write(bodyBuf);
      }
      req.end();
    });
  };

  return {
    fetch: proxiedFetch,
    get agent() {
      return (
        sharedSocksAgent ??
        agentsByProtocol.get("https:") ??
        agentsByProtocol.get("http:") ??
        null
      );
    },
    proxyUrlSanitized,
  };
}
