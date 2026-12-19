export interface CapturedRequest {
  method: string;
  path: string;
  headers: Record<string, string>;
  body: Record<string, unknown> | null;
  rawBody: string;
  timestampMs: number;
}

export interface InjectedError {
  status: number;
  message: string;
  type?: string;
}

export interface MockOpenAiOptions {
  name?: string;
  expectedApiKey?: string;
  defaultModel?: string;
  usageOverride?: {
    promptTokens: number;
    cachedTokens?: number;
    completionTokens: number;
  };
}

export class MockOpenAiServer {
  readonly server: ReturnType<typeof Bun.serve>;
  readonly baseUrl: string;
  readonly name: string;
  readonly requests: CapturedRequest[] = [];
  private readonly expectedApiKey?: string;
  private readonly defaultModel: string;
  private errorQueue: InjectedError[] = [];
  private stickyError: InjectedError | null = null;
  private usageOverride: NonNullable<MockOpenAiOptions["usageOverride"]>;
  private responseDelayMs = 0;

  constructor(options: MockOpenAiOptions = {}) {
    this.name = options.name ?? "mock-openai";
    this.expectedApiKey = options.expectedApiKey;
    this.defaultModel = options.defaultModel ?? "gpt-4o-mini";
    this.usageOverride = options.usageOverride ?? {
      promptTokens: 120,
      cachedTokens: 40,
      completionTokens: 30,
    };

    this.server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (req) => this.handleRequest(req),
    });
    this.baseUrl = `http://127.0.0.1:${this.server.port}`;
  }

  injectErrorOnce(err: InjectedError): void {
    this.errorQueue.push(err);
  }

  setStickyError(err: InjectedError | null): void {
    this.stickyError = err;
  }

  setUsage(usage: NonNullable<MockOpenAiOptions["usageOverride"]>): void {
    this.usageOverride = usage;
  }

  setResponseDelayMs(ms: number): void {
    this.responseDelayMs = Math.max(0, ms);
  }

  reset(): void {
    this.requests.length = 0;
    this.errorQueue.length = 0;
    this.stickyError = null;
    this.responseDelayMs = 0;
  }

  close(): void {
    this.server.stop(true);
  }

  private nextError(): InjectedError | null {
    if (this.errorQueue.length > 0) {
      return this.errorQueue.shift() ?? null;
    }
    return this.stickyError;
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

    if (this.responseDelayMs > 0) {
      await Bun.sleep(this.responseDelayMs);
    }

    if (this.expectedApiKey) {
      const auth = headers["authorization"];
      if (auth !== `Bearer ${this.expectedApiKey}`) {
        return Response.json(
          { error: { message: "Invalid API key", type: "invalid_api_key" } },
          { status: 401 },
        );
      }
    }

    if (url.pathname === "/v1/models" && req.method === "GET") {
      return Response.json({
        object: "list",
        data: [
          { id: this.defaultModel, object: "model", owned_by: this.name },
          { id: "gpt-4o", object: "model", owned_by: this.name },
        ],
      });
    }

    const injected = this.nextError();
    if (injected) {
      return Response.json(
        {
          error: {
            message: injected.message,
            type: injected.type ?? "rate_limit_error",
          },
        },
        { status: injected.status },
      );
    }

    if (url.pathname === "/v1/chat/completions" && req.method === "POST") {
      return this.handleChatCompletions(body ?? {});
    }
    if (url.pathname === "/v1/responses" && req.method === "POST") {
      return this.handleResponses(body ?? {});
    }

    return Response.json(
      { error: { message: `Not found: ${url.pathname}`, type: "not_found" } },
      { status: 404 },
    );
  }

  private handleChatCompletions(body: Record<string, unknown>): Response {
    const model =
      typeof body.model === "string" ? body.model : this.defaultModel;
    const stream = body.stream === true;
    const wantTool =
      Array.isArray(body.tools) &&
      body.tools.length > 0 &&
      body.tool_choice !== "none";
    const usage = {
      prompt_tokens: this.usageOverride.promptTokens,
      completion_tokens: this.usageOverride.completionTokens,
      total_tokens:
        this.usageOverride.promptTokens + this.usageOverride.completionTokens,
      prompt_tokens_details: {
        cached_tokens: this.usageOverride.cachedTokens ?? 0,
      },
    };
    const replyText = `hello from ${this.name}`;
    const id = `chatcmpl-${crypto.randomUUID().slice(0, 8)}`;

    if (!stream) {
      const message = wantTool
        ? {
            role: "assistant",
            content: null,
            tool_calls: [
              {
                id: `call_${crypto.randomUUID().slice(0, 8)}`,
                type: "function",
                function: {
                  name: "lookup_status",
                  arguments: JSON.stringify({ target: this.name }),
                },
              },
            ],
          }
        : {
            role: "assistant",
            content: replyText,
          };

      return Response.json({
        id,
        object: "chat.completion",
        created: Math.floor(Date.now() / 1000),
        model,
        choices: [
          {
            index: 0,
            message,
            finish_reason: wantTool ? "tool_calls" : "stop",
          },
        ],
        usage,
      });
    }

    const encoder = new TextEncoder();
    const chunks = [
      {
        id,
        object: "chat.completion.chunk",
        model,
        choices: [
          {
            index: 0,
            delta: { role: "assistant", content: "hello " },
            finish_reason: null,
          },
        ],
      },
      {
        id,
        object: "chat.completion.chunk",
        model,
        choices: [
          {
            index: 0,
            delta: { content: `from ${this.name}` },
            finish_reason: "stop",
          },
        ],
      },
      {
        id,
        object: "chat.completion.chunk",
        model,
        choices: [],
        usage,
      },
    ];

    const sse = new ReadableStream({
      start(controller) {
        for (const chunk of chunks) {
          controller.enqueue(
            encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`),
          );
        }
        controller.enqueue(encoder.encode("data: [DONE]\n\n"));
        controller.close();
      },
    });

    return new Response(sse, {
      status: 200,
      headers: {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
      },
    });
  }

  private handleResponses(body: Record<string, unknown>): Response {
    const model =
      typeof body.model === "string" ? body.model : this.defaultModel;
    const stream = body.stream === true;
    const id = `resp_${crypto.randomUUID().slice(0, 8)}`;
    const text = `response from ${this.name}`;
    const usage = {
      input_tokens: this.usageOverride.promptTokens,
      input_tokens_details: {
        cached_tokens: this.usageOverride.cachedTokens ?? 0,
      },
      output_tokens: this.usageOverride.completionTokens,
      total_tokens:
        this.usageOverride.promptTokens + this.usageOverride.completionTokens,
    };

    if (!stream) {
      return Response.json({
        id,
        object: "response",
        model,
        status: "completed",
        output: [
          {
            id: `msg_${crypto.randomUUID().slice(0, 8)}`,
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text }],
          },
        ],
        usage,
      });
    }

    const encoder = new TextEncoder();
    const events = [
      {
        type: "response.output_text.delta",
        delta: text,
      },
      {
        type: "response.completed",
        response: {
          id,
          object: "response",
          model,
          status: "completed",
          output: [
            {
              id: `msg_${crypto.randomUUID().slice(0, 8)}`,
              type: "message",
              role: "assistant",
              content: [{ type: "output_text", text }],
            },
          ],
          usage,
        },
      },
    ];

    const sse = new ReadableStream({
      start(controller) {
        for (const evt of events) {
          controller.enqueue(
            encoder.encode(`event: ${evt.type}\ndata: ${JSON.stringify(evt)}\n\n`),
          );
        }
        controller.close();
      },
    });

    return new Response(sse, {
      status: 200,
      headers: {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
      },
    });
  }
}
