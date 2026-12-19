import type { CapturedRequest } from "./mock-openai";

export interface MockXingchiAccountState {
  apiKey: string;
  checkinToken: string;
  balanceMicro: bigint;
  checkinRewardMicro: bigint;
  checkedInToday: boolean;
}

export interface MockXingchiOptions {
  maxTurns?: number;
  accounts?: MockXingchiAccountState[];
  quotaPerUsd?: bigint;
}

export class MockXingchiServer {
  readonly server: ReturnType<typeof Bun.serve>;
  readonly baseUrl: string;
  readonly requests: CapturedRequest[] = [];
  readonly maxTurns: number;
  readonly quotaPerUsd: bigint;
  private readonly accountsByToken = new Map<string, MockXingchiAccountState>();
  private readonly accountsByApiKey = new Map<string, MockXingchiAccountState>();

  constructor(options: MockXingchiOptions = {}) {
    this.maxTurns = options.maxTurns ?? 85;
    this.quotaPerUsd = options.quotaPerUsd ?? 500_000n;

    for (const acc of options.accounts ?? []) {
      this.registerAccount(acc);
    }

    this.server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (req) => this.handleRequest(req),
    });
    this.baseUrl = `http://127.0.0.1:${this.server.port}`;
  }

  registerAccount(acc: MockXingchiAccountState): void {
    const state = { ...acc };
    this.accountsByToken.set(state.checkinToken, state);
    this.accountsByApiKey.set(state.apiKey, state);
  }

  setBalanceMicro(checkinToken: string, balanceMicro: bigint): void {
    const acc = this.accountsByToken.get(checkinToken);
    if (acc) acc.balanceMicro = balanceMicro;
  }

  resetCheckin(checkinToken: string): void {
    const acc = this.accountsByToken.get(checkinToken);
    if (acc) acc.checkedInToday = false;
  }

  reset(): void {
    this.requests.length = 0;
  }

  close(): void {
    this.server.stop(true);
  }

  private extractBearer(headers: Record<string, string>): string | null {
    const auth = headers["authorization"];
    if (!auth) return null;
    return auth.startsWith("Bearer ") ? auth.slice(7).trim() : null;
  }

  private async handleRequest(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const rawBody = await req.text();
    let body: Record<string, unknown> | null = null;
    if (rawBody.trim().length > 0) {
      try {
        body = JSON.parse(rawBody) as Record<string, unknown>;
      } catch {
        body = null;
      }
    }

    const headers: Record<string, string> = {};
    req.headers.forEach((value, key) => {
      headers[key.toLowerCase()] = value;
    });

    this.requests.push({
      method: req.method,
      path: url.pathname,
      headers,
      body,
      rawBody,
      timestampMs: Date.now(),
    });

    const bearer = this.extractBearer(headers);

    if (url.pathname === "/api/v1/user/checkin" && req.method === "POST") {
      const acc = bearer ? this.accountsByToken.get(bearer) : undefined;
      if (!acc) {
        return Response.json(
          { success: false, message: "Invalid check-in bearer token" },
          { status: 401 },
        );
      }
      if (acc.checkedInToday) {
        return Response.json(
          {
            success: false,
            message: "Already checked in today",
            data: {
              balance_micro: acc.balanceMicro.toString(),
              quota: ((acc.balanceMicro * this.quotaPerUsd) / 1_000_000n).toString(),
            },
          },
          { status: 409 },
        );
      }
      acc.checkedInToday = true;
      acc.balanceMicro += acc.checkinRewardMicro;
      return Response.json({
        success: true,
        message: "Check-in reward credited",
        data: {
          reward_micro: acc.checkinRewardMicro.toString(),
          balance_micro: acc.balanceMicro.toString(),
          quota: ((acc.balanceMicro * this.quotaPerUsd) / 1_000_000n).toString(),
        },
      });
    }

    if (url.pathname === "/api/v1/user/quota" && req.method === "GET") {
      const acc = bearer
        ? (this.accountsByToken.get(bearer) ?? this.accountsByApiKey.get(bearer))
        : undefined;
      if (!acc) {
        return Response.json(
          { success: false, message: "Unauthorized" },
          { status: 401 },
        );
      }
      return Response.json({
        success: true,
        data: {
          balance_micro: acc.balanceMicro.toString(),
          quota: ((acc.balanceMicro * this.quotaPerUsd) / 1_000_000n).toString(),
        },
      });
    }

    if (url.pathname === "/v1/models" && req.method === "GET") {
      const acc = bearer ? this.accountsByApiKey.get(bearer) : undefined;
      if (this.accountsByApiKey.size > 0 && !acc) {
        return Response.json(
          { error: { message: "Invalid API key" } },
          { status: 401 },
        );
      }
      return Response.json({
        object: "list",
        data: [{ id: "gpt-4o-mini", object: "model", owned_by: "mock-xingchi" }],
      });
    }

    if (
      (url.pathname === "/v1/chat/completions" ||
        url.pathname === "/v1/responses" ||
        url.pathname === "/v1/messages") &&
      req.method === "POST"
    ) {
      const payload = body ?? {};
      const turns =
        url.pathname === "/v1/responses"
          ? Array.isArray(payload.input)
            ? payload.input.length
            : typeof payload.input === "string"
              ? 1
              : 0
          : Array.isArray(payload.messages)
            ? payload.messages.length
            : 0;

      if (turns > this.maxTurns) {
        return Response.json(
          {
            error: {
              message: `conversation exceeds ${this.maxTurns} turn limit (got ${turns})`,
              type: "invalid_request_error",
              code: "max_turns_exceeded",
            },
          },
          { status: 400 },
        );
      }

      const model =
        typeof payload.model === "string" ? payload.model : "gpt-4o-mini";

      if (url.pathname === "/v1/messages") {
        return Response.json({
          id: `msg_xc_${crypto.randomUUID().slice(0, 8)}`,
          type: "message",
          role: "assistant",
          model,
          content: [{ type: "text", text: `xingchi accepted ${turns} turns` }],
          stop_reason: "end_turn",
          stop_sequence: null,
          usage: {
            input_tokens: turns * 10,
            cache_read_input_tokens: 0,
            output_tokens: 12,
          },
        });
      }

      if (url.pathname === "/v1/responses") {
        return Response.json({
          id: `resp_xc_${crypto.randomUUID().slice(0, 8)}`,
          object: "response",
          model,
          status: "completed",
          output: [
            {
              id: `msg_${crypto.randomUUID().slice(0, 8)}`,
              type: "message",
              role: "assistant",
              content: [
                { type: "output_text", text: `xingchi accepted ${turns} turns` },
              ],
            },
          ],
          usage: {
            input_tokens: turns * 10,
            output_tokens: 12,
            total_tokens: turns * 10 + 12,
          },
        });
      }

      return Response.json({
        id: `chatcmpl_xc_${crypto.randomUUID().slice(0, 8)}`,
        object: "chat.completion",
        created: Math.floor(Date.now() / 1000),
        model,
        choices: [
          {
            index: 0,
            message: {
              role: "assistant",
              content: `xingchi accepted ${turns} turns`,
            },
            finish_reason: "stop",
          },
        ],
        usage: {
          prompt_tokens: turns * 10,
          completion_tokens: 12,
          total_tokens: turns * 10 + 12,
        },
      });
    }

    return Response.json(
      { error: { message: `Not found: ${url.pathname}` } },
      { status: 404 },
    );
  }
}
