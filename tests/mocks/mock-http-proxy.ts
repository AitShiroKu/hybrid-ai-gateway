import http from "node:http";
import net from "node:net";

export interface ProxiedRecord {
  kind: "http" | "connect";
  method: string;
  targetUrl: string;
  host: string;
  port: number;
  path: string;
  authorization: string | null;
  proxyAuthorization: string | null;
  proxyAuthValid: boolean;
  timestampMs: number;
}

export interface MockHttpProxyOptions {
  name?: string;
  expectedAuth?: {
    username: string;
    password: string;
  };
}

export class MockHttpProxy {
  readonly server: http.Server;
  readonly name: string;
  readonly records: ProxiedRecord[] = [];
  port = 0;
  url = "";
  private readonly expectedHeader: string | null;
  private readonly openSockets = new Set<net.Socket>();

  constructor(options: MockHttpProxyOptions = {}) {
    this.name = options.name ?? "mock-proxy";
    this.expectedHeader = options.expectedAuth
      ? `Basic ${Buffer.from(`${options.expectedAuth.username}:${options.expectedAuth.password}`).toString("base64")}`
      : null;

    this.server = http.createServer((clientReq, clientRes) => {
      this.handleHttpForward(clientReq, clientRes);
    });

    this.server.on("connection", (socket) => {
      this.openSockets.add(socket);
      socket.on("close", () => this.openSockets.delete(socket));
    });

    this.server.on("connect", (req, clientSocket, head) => {
      this.handleConnect(req, clientSocket as net.Socket, head);
    });
  }

  async start(): Promise<string> {
    await new Promise<void>((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(0, "127.0.0.1", () => {
        const addr = this.server.address();
        if (!addr || typeof addr === "string") {
          reject(new Error("Failed to bind mock HTTP proxy"));
          return;
        }
        this.port = addr.port;
        this.url = `http://127.0.0.1:${this.port}`;
        resolve();
      });
    });
    return this.url;
  }

  authenticatedUrl(username: string, password: string): string {
    return `http://${encodeURIComponent(username)}:${encodeURIComponent(password)}@127.0.0.1:${this.port}`;
  }

  reset(): void {
    this.records.length = 0;
  }

  async close(): Promise<void> {
    for (const sock of this.openSockets) {
      sock.destroy();
    }
    this.openSockets.clear();
    await new Promise<void>((resolve) => {
      this.server.close(() => resolve());
    });
  }

  private checkProxyAuth(headerValue: string | undefined): boolean {
    if (!this.expectedHeader) return true;
    return headerValue === this.expectedHeader;
  }

  private handleHttpForward(
    clientReq: http.IncomingMessage,
    clientRes: http.ServerResponse,
  ): void {
    const rawUrl = clientReq.url ?? "";
    const proxyAuth =
      typeof clientReq.headers["proxy-authorization"] === "string"
        ? clientReq.headers["proxy-authorization"]
        : null;
    const authValid = this.checkProxyAuth(proxyAuth ?? undefined);
    const authorization =
      typeof clientReq.headers["authorization"] === "string"
        ? clientReq.headers["authorization"]
        : typeof clientReq.headers["x-api-key"] === "string"
          ? `x-api-key:${clientReq.headers["x-api-key"]}`
          : null;

    let target: URL;
    try {
      target = new URL(rawUrl);
    } catch {
      clientRes.writeHead(400, { "Content-Type": "text/plain" });
      clientRes.end("MockHttpProxy expects absolute-URI HTTP request");
      return;
    }

    this.records.push({
      kind: "http",
      method: clientReq.method ?? "GET",
      targetUrl: target.toString(),
      host: target.hostname,
      port: Number(target.port || (target.protocol === "https:" ? 443 : 80)),
      path: `${target.pathname}${target.search}`,
      authorization,
      proxyAuthorization: proxyAuth,
      proxyAuthValid: authValid,
      timestampMs: Date.now(),
    });

    if (!authValid) {
      clientRes.writeHead(407, {
        "Proxy-Authenticate": 'Basic realm="mock-proxy"',
        "Content-Type": "text/plain",
      });
      clientRes.end("Proxy Authentication Required");
      return;
    }

    const forwardHeaders: http.OutgoingHttpHeaders = {};
    for (const [k, v] of Object.entries(clientReq.headers)) {
      const lower = k.toLowerCase();
      if (
        lower === "proxy-authorization" ||
        lower === "proxy-connection" ||
        lower === "connection" ||
        lower === "keep-alive"
      ) {
        continue;
      }
      forwardHeaders[k] = v;
    }
    forwardHeaders["x-forwarded-by-proxy"] = this.name;

    const upstreamReq = http.request(
      {
        hostname: target.hostname,
        port: target.port || 80,
        path: `${target.pathname}${target.search}`,
        method: clientReq.method ?? "GET",
        headers: forwardHeaders,
      },
      (upstreamRes) => {
        const resHeaders = { ...upstreamRes.headers };
        resHeaders["x-proxied-by"] = this.name;
        clientRes.writeHead(upstreamRes.statusCode ?? 502, resHeaders);
        upstreamRes.pipe(clientRes);
      },
    );

    upstreamReq.on("error", (err) => {
      if (!clientRes.headersSent) {
        clientRes.writeHead(502, { "Content-Type": "text/plain" });
      }
      clientRes.end(`Proxy upstream error: ${err.message}`);
    });

    clientReq.pipe(upstreamReq);
  }

  private handleConnect(
    req: http.IncomingMessage,
    clientSocket: net.Socket,
    head: Buffer,
  ): void {
    const rawTarget = req.url ?? "";
    const [host, portStr] = rawTarget.split(":");
    const port = Number(portStr || 443);
    const proxyAuth =
      typeof req.headers["proxy-authorization"] === "string"
        ? req.headers["proxy-authorization"]
        : null;
    const authValid = this.checkProxyAuth(proxyAuth ?? undefined);

    this.records.push({
      kind: "connect",
      method: "CONNECT",
      targetUrl: `tcp://${rawTarget}`,
      host: host ?? rawTarget,
      port,
      path: rawTarget,
      authorization: null,
      proxyAuthorization: proxyAuth,
      proxyAuthValid: authValid,
      timestampMs: Date.now(),
    });

    if (!authValid) {
      clientSocket.write(
        "HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm=\"mock-proxy\"\r\n\r\n",
      );
      clientSocket.end();
      return;
    }

    const upstreamSocket = net.connect(port, host || "127.0.0.1", () => {
      clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length > 0) upstreamSocket.write(head);
      upstreamSocket.pipe(clientSocket);
      clientSocket.pipe(upstreamSocket);
    });

    upstreamSocket.on("error", () => {
      clientSocket.write("HTTP/1.1 502 Bad Gateway\r\n\r\n");
      clientSocket.destroy();
    });
    clientSocket.on("error", () => {
      upstreamSocket.destroy();
    });
  }
}
