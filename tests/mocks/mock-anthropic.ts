import type { CapturedRequest, InjectedError } from "./mock-openai";

export interface MockAnthropicOptions {
  name?: string;
  expectedApiKey?: string;
  defaultModel?: string;
  usageOverride?: {
    uncachedInputTokens: number;
    cacheReadInputTokens: number;
    cacheCreationInputTokens?: number;
    outputTokens: number;
  };
}

export class MockAnthropicServer {
  readonly server: ReturnType<typeof Bun.serve>;
  readonly baseUrl: string;
  readonly name: string;
  readonly requests: CapturedRequest[] = [];
  private readonly expectedApiKey?: string;
  private readonly defaultModel: string;
  private errorQueue: InjectedError[] = [];
  private usageOverride: Required<
    NonNullable<MockAnthropicOptions["usageOverride"]>
  >;

  constructor(options: MockAnthropicOptions = {}) {
    this.name = options.name ?? "mock-anthropic";
    this.expectedApiKey = options.expectedApiKey;
    this.defaultModel = options.defaultModel ?? "claude-sonnet-4-20250514";
    this.usageOverride = {
      uncachedInputTokens: options.usageOverride?.uncachedInputTokens ?? 100,
      cacheReadInputTokens: options.usageOverride?.cacheReadInputTokens ?? 60,
      cacheCreationInputTokens:
        options.usageOverride?.cacheCreationInputTokens ?? 20,
      outputTokens: options.usageOverride?.outputTokens ?? 40,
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

  reset(): void {
    this.requests.length = 0;
    this.errorQueue.length = 0;
  }

  close(): void {
    this.server.stop(true);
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

    if (this.expectedApiKey) {
      const apiKey = headers["x-api-key"];
      const auth = headers["authorization"];
      if (
        apiKey !== this.expectedApiKey &&
        auth !== `Bearer ${this.expectedApiKey}`
      ) {
        return Response.json(
          {
            type: "error",
            error: { type: "authentication_error", message: "Invalid API key" },
          },
          { status: 401 },
        );
      }
    }

    if (this.errorQueue.length > 0) {
      const injected = this.errorQueue.shift()!;
      return Response.json(
        {
          type: "error",
          error: {
            type: injected.type ?? "overloaded_error",
            message: injected.message,
          },
        },
        { status: injected.status },
      );
    }

    if (url.pathname === "/v1/messages" && req.method === "POST") {
      return this.handleMessages(body ?? {});
    }

    return Response.json(
      {
        type: "error",
        error: { type: "not_found_error", message: `Not found: ${url.pathname}` },
      },
      { status: 404 },
    );
  }

  private handleMessages(body: Record<string, unknown>): Response {
    const model =
      typeof body.model === "string" ? body.model : this.defaultModel;
    const stream = body.stream === true;
    const hasTools = Array.isArray(body.tools) && body.tools.length > 0;
    const hasThinking =
      typeof body.thinking === "object" && body.thinking !== null;
    const id = `msg_${crypto.randomUUID().slice(0, 8)}`;
    const u = this.usageOverride;

    const usage = {
      input_tokens: u.uncachedInputTokens,
      cache_read_input_tokens: u.cacheReadInputTokens,
      cache_creation_input_tokens: u.cacheCreationInputTokens,
      output_tokens: u.outputTokens,
    };

    if (!stream) {
      const content: Array<Record<string, unknown>> = [];
      if (hasThinking) {
        content.push({
          type: "thinking",
          thinking: "Evaluating request parameters safely.",
          signature: "sig_mock_1",
        });
      }
      if (hasTools) {
        content.push({
          type: "tool_use",
          id: `toolu_${crypto.randomUUID().slice(0, 8)}`,
          name: "check_health",
          input: { source: this.name },
        });
      } else {
        content.push({
          type: "text",
          text: `anthropic hello from ${this.name}`,
        });
      }
      return Response.json({
        id,
        type: "message",
        role: "assistant",
        model,
        content,
        stop_reason: hasTools ? "tool_use" : "end_turn",
        stop_sequence: null,
        usage,
      });
    }

    const encoder = new TextEncoder();
    const events: Array<{ event: string; data: Record<string, unknown> }> = [
      {
        event: "message_start",
        data: {
          type: "message_start",
          message: {
            id,
            type: "message",
            role: "assistant",
            model,
            content: [],
            stop_reason: null,
            stop_sequence: null,
            usage: {
              input_tokens: u.uncachedInputTokens,
              cache_read_input_tokens: u.cacheReadInputTokens,
              cache_creation_input_tokens: u.cacheCreationInputTokens,
              output_tokens: 0,
            },
          },
        },
      },
    ];

    let idx = 0;
    if (hasThinking) {
      events.push(
        {
          event: "content_block_start",
          data: {
            type: "content_block_start",
            index: idx,
            content_block: { type: "thinking", thinking: "" },
          },
        },
        {
          event: "content_block_delta",
          data: {
            type: "content_block_delta",
            index: idx,
            delta: { type: "thinking_delta", thinking: "Step 1: verify." },
          },
        },
        {
          event: "content_block_stop",
          data: { type: "content_block_stop", index: idx },
        },
      );
      idx += 1;
    }

    events.push(
      {
        event: "content_block_start",
        data: {
          type: "content_block_start",
          index: idx,
          content_block: { type: "text", text: "" },
        },
      },
      {
        event: "content_block_delta",
        data: {
          type: "content_block_delta",
          index: idx,
          delta: { type: "text_delta", text: `anthropic stream from ${this.name}` },
        },
      },
      {
        event: "content_block_stop",
        data: { type: "content_block_stop", index: idx },
      },
      {
        event: "message_delta",
        data: {
          type: "message_delta",
          delta: { stop_reason: "end_turn", stop_sequence: null },
          usage: {
            input_tokens: u.uncachedInputTokens,
            cache_read_input_tokens: u.cacheReadInputTokens,
            cache_creation_input_tokens: u.cacheCreationInputTokens,
            output_tokens: u.outputTokens,
          },
        },
      },
      {
        event: "message_stop",
        data: { type: "message_stop" },
      },
    );

    const sse = new ReadableStream({
      start(controller) {
        for (const item of events) {
          controller.enqueue(
            encoder.encode(
              `event: ${item.event}\ndata: ${JSON.stringify(item.data)}\n\n`,
            ),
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
