import { createHash } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { RedisKeys } from "@gateway/shared-types";
import { startGatewayProcess, type GatewayProcessHandle } from "../mocks/gateway-process";
import { TEST_INTERNAL_SECRET } from "../mocks/in-memory-repos";
import { MockAnthropicServer } from "../mocks/mock-anthropic";
import { MockOpenAiServer } from "../mocks/mock-openai";
import { MockRedisServer } from "../mocks/mock-redis";

function sha256Hex(raw: string): string {
  return createHash("sha256").update(raw).digest("hex");
}

describe("E2E 02 — Sticky Session, 429 Failover, Circuit Breaker & Anthropic SSE Usage", () => {
  let mockRedis: MockRedisServer;
  let primaryOpenAi: MockOpenAiServer;
  let secondaryOpenAi: MockOpenAiServer;
  let mockAnthropic: MockAnthropicServer;
  let gateway: GatewayProcessHandle;

  const teamId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const vkeyId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  const poolId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
  const anthPoolId = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
  const primaryId = "10000000-0000-4000-8000-000000000001";
  const secondaryId = "10000000-0000-4000-8000-000000000002";
  const anthId = "10000000-0000-4000-8000-000000000003";
  const rawVkey = "gw_live_sticky_failover_key_0002";
  const keyHash = sha256Hex(rawVkey);

  beforeAll(async () => {
    mockRedis = new MockRedisServer();
    await mockRedis.start();
    primaryOpenAi = new MockOpenAiServer({
      name: "primary",
      expectedApiKey: "sk-primary",
    });
    secondaryOpenAi = new MockOpenAiServer({
      name: "secondary",
      expectedApiKey: "sk-secondary",
    });
    mockAnthropic = new MockAnthropicServer({
      name: "anthropic-upstream",
      expectedApiKey: "sk-ant-mock",
      usageOverride: {
        uncachedInputTokens: 100,
        cacheReadInputTokens: 60,
        cacheCreationInputTokens: 20,
        outputTokens: 40,
      },
    });

    gateway = await startGatewayProcess({
      redisUrl: mockRedis.url,
      controlPlaneUrl: "http://127.0.0.1:59998",
      internalServiceSecret: TEST_INTERNAL_SECRET,
      env: {
        CIRCUIT_FAILURE_THRESHOLD: "2",
        CIRCUIT_COOLDOWN_MS: "1000",
        MAX_FAILOVER_ATTEMPTS: "2",
      },
    });
  });

  afterAll(async () => {
    await gateway?.stop();
    primaryOpenAi?.close();
    secondaryOpenAi?.close();
    mockAnthropic?.close();
    await mockRedis?.close();
  });

  beforeEach(async () => {
    mockRedis.reset();
    primaryOpenAi.reset();
    secondaryOpenAi.reset();
    mockAnthropic.reset();

    mockRedis.setString(
      RedisKeys.vkey(keyHash),
      JSON.stringify({
        id: vkeyId,
        team_id: teamId,
        status: "active",
        spend_cap_micro: null,
        allowed_models: ["*"],
        rpm_limit: 500,
        tpm_limit: 5_000_000,
        pool_override_id: poolId,
        guardrail_config: { enabled: false },
        turn_guard_override: null,
        expires_at_ms: null,
      }),
    );
    mockRedis.setHash(RedisKeys.teamBalance(teamId), {
      available_micro: "50000000",
      reserved_micro: "0",
      version: "1",
    });
    mockRedis.setString(
      RedisKeys.poolsSnapshot(),
      JSON.stringify({
        version: 1,
        generated_at_ms: Date.now(),
        pools: [
          {
            id: poolId,
            name: "sticky-failover-pool",
            routing_strategy: "sticky_hash",
            sticky_ttl_seconds: 3600,
            turn_guard_policy: null,
            accounts: [
              {
                id: primaryId,
                name: "primary",
                provider_type: "openai",
                protocol: "openai_chat",
                base_url: primaryOpenAi.baseUrl,
                api_key: "sk-primary",
                proxy_url: null,
                supported_models: ["gpt-4o-mini"],
                model_aliases: {},
                pricing_per_1m_micro: {
                  "gpt-4o-mini": {
                    input: 1_000_000,
                    cached_input: 500_000,
                    output: 2_000_000,
                  },
                },
                extra_headers: {},
                plugin_config: {},
                weight: 100,
                priority: 100,
                status: "active",
                balance_micro: null,
                low_balance_threshold_micro: null,
                circuit_open_until_ms: null,
              },
              {
                id: secondaryId,
                name: "secondary",
                provider_type: "openai",
                protocol: "openai_chat",
                base_url: secondaryOpenAi.baseUrl,
                api_key: "sk-secondary",
                proxy_url: null,
                supported_models: ["gpt-4o-mini"],
                model_aliases: {},
                pricing_per_1m_micro: {
                  "gpt-4o-mini": {
                    input: 1_000_000,
                    cached_input: 500_000,
                    output: 2_000_000,
                  },
                },
                extra_headers: {},
                plugin_config: {},
                weight: 100,
                priority: 50,
                status: "active",
                balance_micro: null,
                low_balance_threshold_micro: null,
                circuit_open_until_ms: null,
              },
            ],
          },
          {
            id: anthPoolId,
            name: "anthropic-pool",
            routing_strategy: "priority_failover",
            sticky_ttl_seconds: 3600,
            turn_guard_policy: null,
            accounts: [
              {
                id: anthId,
                name: "anthropic-upstream",
                provider_type: "anthropic",
                protocol: "anthropic_messages",
                base_url: mockAnthropic.baseUrl,
                api_key: "sk-ant-mock",
                proxy_url: null,
                supported_models: ["claude-sonnet-4-20250514"],
                model_aliases: {},
                pricing_per_1m_micro: {
                  "claude-sonnet-4-20250514": {
                    input: 3_000_000,
                    cached_input: 300_000,
                    output: 15_000_000,
                  },
                },
                extra_headers: {},
                plugin_config: {},
                weight: 100,
                priority: 100,
                status: "active",
                balance_micro: null,
                low_balance_threshold_micro: null,
                circuit_open_until_ms: null,
              },
            ],
          },
        ],
      }),
    );

    mockRedis.publishEvent(
      "gateway:config:invalidate",
      JSON.stringify({ event: "full_reload", version: 1, ts_ms: Date.now() }),
    );
    await Bun.sleep(100);
  });

  test("pins consecutive sticky session requests to primary, fails over on 429, opens circuit breaker, and recovers after cooldown", async () => {
    const sendChat = async (sessionKey: string) =>
      fetch(`${gateway.baseUrl}/v1/chat/completions`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${rawVkey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: "gpt-4o-mini",
          prompt_cache_key: sessionKey,
          max_tokens: 64,
          messages: [{ role: "user", content: "sticky check" }],
        }),
      });

    // 1. Healthy primary receives 4 consecutive sticky hits
    for (let i = 0; i < 4; i++) {
      const res = await sendChat("sess-alpha-001");
      expect(res.status).toBe(200);
      const json = (await res.json()) as {
        choices: Array<{ message: { content: string } }>;
      };
      expect(json.choices[0]?.message.content).toContain("primary");
    }
    expect(primaryOpenAi.requests.length).toBe(4);
    expect(secondaryOpenAi.requests.length).toBe(0);

    const stickyKeys = [...mockRedis.kv.keys()].filter((k) =>
      k.startsWith("gw:sticky:"),
    );
    expect(stickyKeys.length).toBe(1);
    expect(mockRedis.kv.get(stickyKeys[0]!)).toBe(primaryId);

    // 2. First 429 on sticky session fails over seamlessly to secondary and re-pins sticky key
    primaryOpenAi.injectErrorOnce({ status: 429, message: "rate limited #1" });
    const failRes1 = await sendChat("sess-alpha-001");
    expect(failRes1.status).toBe(200);
    expect(
      ((await failRes1.json()) as { choices: Array<{ message: { content: string } }> })
        .choices[0]?.message.content,
    ).toContain("secondary");
    expect(primaryOpenAi.requests.length).toBe(5);
    expect(secondaryOpenAi.requests.length).toBe(1);
    expect(mockRedis.kv.get(stickyKeys[0]!)).toBe(secondaryId);

    // 3. Second 429 on a fresh session (priority picks primary) trips CIRCUIT_FAILURE_THRESHOLD=2
    primaryOpenAi.injectErrorOnce({ status: 429, message: "rate limited #2" });
    const failRes2 = await sendChat("sess-cb-trip");
    expect(failRes2.status).toBe(200);
    expect(
      ((await failRes2.json()) as { choices: Array<{ message: { content: string } }> })
        .choices[0]?.message.content,
    ).toContain("secondary");

    const primaryHitsAtOpen = primaryOpenAi.requests.length;
    expect(primaryHitsAtOpen).toBe(6);
    expect(secondaryOpenAi.requests.length).toBe(2);

    // 4. While circuit breaker is open, fresh sessions bypass primary completely
    for (let i = 0; i < 3; i++) {
      const res = await sendChat(`sess-open-${i}`);
      expect(res.status).toBe(200);
      const json = (await res.json()) as {
        choices: Array<{ message: { content: string } }>;
      };
      expect(json.choices[0]?.message.content).toContain("secondary");
    }
    expect(primaryOpenAi.requests.length).toBe(primaryHitsAtOpen);
    expect(secondaryOpenAi.requests.length).toBe(5);

    // 5. After cooldown (1000ms), half-open probe on a fresh session hits primary and recovers
    await Bun.sleep(1150);
    const recoverRes = await sendChat("sess-recover-probe");
    expect(recoverRes.status).toBe(200);
    const recoverJson = (await recoverRes.json()) as {
      choices: Array<{ message: { content: string } }>;
    };
    expect(recoverJson.choices[0]?.message.content).toContain("primary");
    expect(primaryOpenAi.requests.length).toBe(primaryHitsAtOpen + 1);
  });

  test("Anthropic SSE streaming preserves thinking blocks and normalizes cached input_tokens into gateway:usage:events", async () => {
    // Switch key pool override to anthropic-pool
    mockRedis.setString(
      RedisKeys.vkey(keyHash),
      JSON.stringify({
        id: vkeyId,
        team_id: teamId,
        status: "active",
        spend_cap_micro: null,
        allowed_models: ["*"],
        rpm_limit: 500,
        tpm_limit: 5_000_000,
        pool_override_id: anthPoolId,
        guardrail_config: { enabled: false },
        turn_guard_override: null,
        expires_at_ms: null,
      }),
    );
    mockRedis.publishEvent(
      "gateway:config:invalidate",
      JSON.stringify({ event: "vkey_updated", entity_id: keyHash, version: 2, ts_ms: Date.now() }),
    );
    await Bun.sleep(80);

    const res = await fetch(`${gateway.baseUrl}/v1/messages`, {
      method: "POST",
      headers: {
        "x-api-key": rawVkey,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: "claude-sonnet-4-20250514",
        max_tokens: 128,
        stream: true,
        thinking: { type: "enabled", budget_tokens: 1024 },
        messages: [{ role: "user", content: "Think and reply" }],
      }),
    });

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const sseBody = await res.text();
    expect(sseBody).toContain("thinking_delta");
    expect(sseBody).toContain("anthropic stream from anthropic-upstream");
    expect(sseBody).toContain("message_delta");

    await Bun.sleep(80);
    const events = mockRedis.getStreamEntries("gateway:usage:events");
    expect(events.length).toBeGreaterThanOrEqual(1);
    const latest = events[events.length - 1]!.fields;
    // Canonical input_tokens = uncached (100) + cache_read (60) + cache_creation (20) = 180
    expect(latest.input_tokens).toBe("180");
    expect(latest.cached_tokens).toBe("60");
    expect(latest.output_tokens).toBe("40");
  });

  test("forwards anthropic-beta header from /v1/messages to Anthropic mock upstream", async () => {
    mockRedis.setString(
      RedisKeys.vkey(keyHash),
      JSON.stringify({
        id: vkeyId,
        team_id: teamId,
        status: "active",
        spend_cap_micro: null,
        allowed_models: ["*"],
        rpm_limit: 500,
        tpm_limit: 5_000_000,
        pool_override_id: anthPoolId,
        guardrail_config: { enabled: false },
        turn_guard_override: null,
        expires_at_ms: null,
      }),
    );
    mockRedis.publishEvent(
      "gateway:config:invalidate",
      JSON.stringify({ event: "vkey_updated", entity_id: keyHash, version: 3, ts_ms: Date.now() }),
    );
    await Bun.sleep(80);

    const betaHeader = "interleaved-thinking-2025-05-14,prompt-caching-2024-07-31";
    const res = await fetch(`${gateway.baseUrl}/v1/messages`, {
      method: "POST",
      headers: {
        "x-api-key": rawVkey,
        "anthropic-beta": betaHeader,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: "claude-sonnet-4-20250514",
        max_tokens: 64,
        messages: [{ role: "user", content: "beta header check" }],
      }),
    });

    expect(res.status).toBe(200);
    expect(mockAnthropic.requests.length).toBe(1);
    expect(mockAnthropic.requests[0]!.headers["anthropic-beta"]).toBe(betaHeader);
  });

  test("upstream 401, 402, and 403 fail over cleanly to secondary backup account", async () => {
    const sendChat = (sessionKey: string) =>
      fetch(`${gateway.baseUrl}/v1/chat/completions`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${rawVkey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: "gpt-4o-mini",
          prompt_cache_key: sessionKey,
          max_tokens: 32,
          messages: [{ role: "user", content: "auth failover check" }],
        }),
      });

    // 401 (failure #1) -> fails over to secondary
    primaryOpenAi.injectErrorOnce({ status: 401, message: "bad key" });
    const res401 = await sendChat("sess-failover-401");
    expect(res401.status).toBe(200);
    expect(
      ((await res401.json()) as { choices: Array<{ message: { content: string } }> })
        .choices[0]?.message.content,
    ).toContain("secondary");

    // 402 (failure #2, trips circuit threshold=2) -> fails over to secondary
    primaryOpenAi.injectErrorOnce({ status: 402, message: "quota exhausted" });
    const res402 = await sendChat("sess-failover-402");
    expect(res402.status).toBe(200);
    expect(
      ((await res402.json()) as { choices: Array<{ message: { content: string } }> })
        .choices[0]?.message.content,
    ).toContain("secondary");

    // Wait past CIRCUIT_COOLDOWN_MS=1000ms so primary transitions to half-open and receives 403
    await Bun.sleep(1150);
    primaryOpenAi.injectErrorOnce({ status: 403, message: "forbidden account" });
    const res403 = await sendChat("sess-failover-403");
    expect(res403.status).toBe(200);
    expect(
      ((await res403.json()) as { choices: Array<{ message: { content: string } }> })
        .choices[0]?.message.content,
    ).toContain("secondary");

    expect(primaryOpenAi.requests.length).toBe(3);
    expect(secondaryOpenAi.requests.length).toBe(3);
  });

  test("GET /v1/models against a half-open account does not lock out its probe for inference", async () => {
    const sendChat = (sessionKey: string) =>
      fetch(`${gateway.baseUrl}/v1/chat/completions`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${rawVkey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: "gpt-4o-mini",
          prompt_cache_key: sessionKey,
          max_tokens: 32,
          messages: [{ role: "user", content: "half-open probe check" }],
        }),
      });

    // Ensure primary is in Closed state regardless of previous test outcome
    await Bun.sleep(1150);
    expect((await sendChat("sess-ho-reset")).status).toBe(200);
    primaryOpenAi.reset();
    secondaryOpenAi.reset();

    // Trip primary's circuit breaker with two 500s
    primaryOpenAi.injectErrorOnce({ status: 500, message: "boom #1" });
    expect((await sendChat("sess-ho-trip-1")).status).toBe(200);
    primaryOpenAi.injectErrorOnce({ status: 500, message: "boom #2" });
    expect((await sendChat("sess-ho-trip-2")).status).toBe(200);

    const primaryBeforeCooldown = primaryOpenAi.requests.length;
    expect(primaryBeforeCooldown).toBe(2);

    // Wait for cooldown so primary becomes half-open
    await Bun.sleep(1150);

    // Multiple GET /v1/models calls must remain read-only and never consume the half-open probe
    for (let i = 0; i < 3; i++) {
      const modelsRes = await fetch(`${gateway.baseUrl}/v1/models`, {
        headers: { Authorization: `Bearer ${rawVkey}` },
      });
      expect(modelsRes.status).toBe(200);
      const modelsJson = (await modelsRes.json()) as { data: Array<{ id: string }> };
      expect(modelsJson.data.some((m) => m.id === "gpt-4o-mini")).toBe(true);
    }

    // Real inference request must still acquire the probe and hit primary directly
    const probeRes = await sendChat("sess-ho-real-probe");
    expect(probeRes.status).toBe(200);
    const probeJson = (await probeRes.json()) as {
      choices: Array<{ message: { content: string } }>;
    };
    expect(probeJson.choices[0]?.message.content).toContain("primary");
    expect(primaryOpenAi.requests.length).toBe(primaryBeforeCooldown + 1);
  });

  test("mid-stream client disconnect aborts early and settles estimated actual_cost_micro > 0", async () => {
    const slowPoolId = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
    const slowAcctId = "10000000-0000-4000-8000-000000000009";
    const totalChunks = 40;
    let chunksSent = 0;

    const encoder = new TextEncoder();
    const slowServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname !== "/v1/chat/completions") {
          return new Response("not found", { status: 404 });
        }
        const stream = new ReadableStream({
          async start(controller) {
            for (let i = 0; i < totalChunks; i++) {
              if (req.signal.aborted) {
                break;
              }
              chunksSent += 1;
              const chunk = {
                id: "chatcmpl-slow-disconnect",
                object: "chat.completion.chunk",
                model: "gpt-4o-mini",
                choices: [
                  {
                    index: 0,
                    delta: {
                      ...(i === 0 ? { role: "assistant" } : {}),
                      content: `chunk-${i}-` + "x".repeat(48),
                    },
                    finish_reason: null,
                  },
                ],
              };
              try {
                controller.enqueue(encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`));
              } catch {
                break;
              }
              await Bun.sleep(60);
            }
            try {
              controller.close();
            } catch {
              // Already closed on abort
            }
          },
        });
        return new Response(stream, {
          status: 200,
          headers: {
            "Content-Type": "text/event-stream",
            "Cache-Control": "no-cache",
          },
        });
      },
    });

    try {
      const initialBal = 50_000_000n;
      mockRedis.setHash(RedisKeys.teamBalance(teamId), {
        available_micro: initialBal.toString(),
        reserved_micro: "0",
        version: "1",
      });
      mockRedis.setString(
        RedisKeys.vkey(keyHash),
        JSON.stringify({
          id: vkeyId,
          team_id: teamId,
          status: "active",
          spend_cap_micro: null,
          allowed_models: ["*"],
          rpm_limit: 500,
          tpm_limit: 5_000_000,
          pool_override_id: slowPoolId,
          guardrail_config: { enabled: false },
          turn_guard_override: null,
          expires_at_ms: null,
        }),
      );
      mockRedis.setString(
        RedisKeys.poolsSnapshot(),
        JSON.stringify({
          version: 10,
          generated_at_ms: Date.now(),
          pools: [
            {
              id: slowPoolId,
              name: "slow-disconnect-pool",
              routing_strategy: "priority_failover",
              sticky_ttl_seconds: 3600,
              turn_guard_policy: null,
              accounts: [
                {
                  id: slowAcctId,
                  name: "slow-upstream",
                  provider_type: "openai",
                  protocol: "openai_chat",
                  base_url: `http://127.0.0.1:${slowServer.port}`,
                  api_key: "sk-slow",
                  proxy_url: null,
                  supported_models: ["gpt-4o-mini"],
                  model_aliases: {},
                  pricing_per_1m_micro: {
                    "gpt-4o-mini": {
                      input: 1_000_000,
                      cached_input: 500_000,
                      output: 2_000_000,
                    },
                  },
                  extra_headers: {},
                  plugin_config: {},
                  weight: 100,
                  priority: 100,
                  status: "active",
                  balance_micro: null,
                  low_balance_threshold_micro: null,
                  circuit_open_until_ms: null,
                },
              ],
            },
          ],
        }),
      );
      mockRedis.publishEvent(
        "gateway:config:invalidate",
        JSON.stringify({ event: "full_reload", version: 10, ts_ms: Date.now() }),
      );
      await Bun.sleep(100);

      const abort = new AbortController();
      const res = await fetch(`${gateway.baseUrl}/v1/chat/completions`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${rawVkey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: "gpt-4o-mini",
          max_tokens: 512,
          stream: true,
          messages: [
            {
              role: "user",
              content: "Please stream a detailed response that we will abort mid-stream.",
            },
          ],
        }),
        signal: abort.signal,
      });

      expect(res.status).toBe(200);
      const reader = res.body!.getReader();
      const first = await reader.read();
      expect(first.done).toBe(false);
      expect(first.value && first.value.byteLength > 0).toBe(true);

      // Abort mid-stream
      abort.abort();
      await reader.cancel().catch(() => {});

      // Wait for StreamFinalizeGuard::drop settlement task
      await Bun.sleep(250);

      expect(chunksSent).toBeGreaterThan(0);
      expect(chunksSent).toBeLessThan(totalChunks);

      const events = mockRedis.getStreamEntries("gateway:usage:events");
      const disconnectEvent = events.find(
        (e) => e.fields.error_code === "CLIENT_DISCONNECTED",
      );
      expect(disconnectEvent).toBeDefined();
      const fields = disconnectEvent!.fields;
      expect(Number(fields.input_tokens)).toBeGreaterThan(0);
      expect(Number(fields.output_tokens)).toBeGreaterThan(0);
      const costMicro = BigInt(fields.actual_cost_micro!);
      expect(costMicro).toBeGreaterThan(0n);

      const finalBal = mockRedis.getHashSnapshot(RedisKeys.teamBalance(teamId));
      expect(BigInt(finalBal.reserved_micro!)).toBe(0n);
      expect(BigInt(finalBal.available_micro!)).toBe(initialBal - costMicro);
    } finally {
      slowServer.stop(true);
    }
  });
});
