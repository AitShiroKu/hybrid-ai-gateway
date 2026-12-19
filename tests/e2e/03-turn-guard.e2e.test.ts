import { createHash } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { RedisKeys } from "@gateway/shared-types";
import { createApp } from "../../apps/control-plane/src/index";
import { RedisSyncService } from "../../apps/control-plane/src/lib/redis-sync";
import { validateToolCallIntegrity } from "../../apps/control-plane/src/modules/turn-guard/engine";
import { createTurnGuardRoutes } from "../../apps/control-plane/src/modules/turn-guard/routes";
import { startGatewayProcess, type GatewayProcessHandle } from "../mocks/gateway-process";
import {
  InMemoryAuthRepo,
  InMemoryBillingRepo,
  InMemoryPoolsRepo,
  makeTestControlPlaneConfig,
  TEST_ENC_KEY,
  TEST_INTERNAL_SECRET,
} from "../mocks/in-memory-repos";
import { MockRedisServer } from "../mocks/mock-redis";
import { MockXingchiServer } from "../mocks/mock-xingchi";

function sha256Hex(raw: string): string {
  return createHash("sha256").update(raw).digest("hex");
}

function buildOpenAiChatTurnsWithTools(pairCount: number): Array<Record<string, unknown>> {
  const messages: Array<Record<string, unknown>> = [
    { role: "system", content: "You are an autonomous assistant." },
  ];
  for (let i = 0; i < pairCount; i++) {
    const callA = `call_a_${i}`;
    const callB = `call_b_${i}`;
    messages.push({ role: "user", content: `Task step ${i}` });
    if (i % 3 === 0) {
      messages.push({
        role: "assistant",
        content: null,
        tool_calls: [
          { id: callA, type: "function", function: { name: "read_file", arguments: `{"i":${i}}` } },
          { id: callB, type: "function", function: { name: "grep", arguments: `{"q":"k${i}"}` } },
        ],
      });
      messages.push({ role: "tool", tool_call_id: callA, content: `file-body-${i}` });
      messages.push({ role: "tool", tool_call_id: callB, content: `match-${i}` });
    } else {
      messages.push({ role: "assistant", content: `Completed step ${i}` });
    }
  }
  return messages;
}

function buildAnthropicTurnsWithTools(pairCount: number): Array<Record<string, unknown>> {
  const messages: Array<Record<string, unknown>> = [];
  for (let i = 0; i < pairCount; i++) {
    messages.push({ role: "user", content: `Anthropic task ${i}` });
    if (i % 3 === 0) {
      const id1 = `toolu_a_${i}`;
      const id2 = `toolu_b_${i}`;
      messages.push({
        role: "assistant",
        content: [
          { type: "tool_use", id: id1, name: "fetch", input: { step: i } },
          { type: "tool_use", id: id2, name: "parse", input: { step: i } },
        ],
      });
      messages.push({
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: id1, content: `data-${i}` },
          { type: "tool_result", tool_use_id: id2, content: `parsed-${i}` },
        ],
      });
    } else {
      messages.push({ role: "assistant", content: [{ type: "text", text: `Done ${i}` }] });
    }
  }
  return messages;
}

function buildResponsesTurnsWithTools(pairCount: number): Array<Record<string, unknown>> {
  const input: Array<Record<string, unknown>> = [];
  for (let i = 0; i < pairCount; i++) {
    input.push({ role: "user", content: `Responses turn ${i}` });
    if (i % 3 === 0) {
      const callId = `fc_${i}`;
      input.push({
        type: "function_call",
        call_id: callId,
        name: "run_query",
        arguments: JSON.stringify({ step: i }),
      });
      input.push({
        type: "function_call_output",
        call_id: callId,
        output: JSON.stringify({ ok: true, step: i }),
      });
    } else {
      input.push({
        role: "assistant",
        content: `Responses ack ${i}`,
      });
    }
  }
  return input;
}

describe("E2E 03 — Turn-Guard Compaction (Opt-Out, Opt-In, 3 Protocols, Auth, Failure Modes)", () => {
  let mockRedis: MockRedisServer;
  let mockXingchi: MockXingchiServer;
  let controlPlaneServer: { stop: (closeActive?: boolean) => Promise<void> | void };
  let controlPlaneUrl: string;
  let gateway: GatewayProcessHandle;

  const teamId = "30000000-0000-4000-8000-000000000001";
  const vkeyId = "30000000-0000-4000-8000-000000000002";
  const poolId = "30000000-0000-4000-8000-000000000003";
  const acctId = "30000000-0000-4000-8000-000000000004";
  const rawVkey = "gw_live_turn_guard_key_0003";
  const keyHash = sha256Hex(rawVkey);

  beforeAll(async () => {
    mockRedis = new MockRedisServer();
    await mockRedis.start();
    mockXingchi = new MockXingchiServer({ maxTurns: 85 });

    const redisSync = new RedisSyncService(
      {
        set: async (k, v, ttl) => mockRedis.setString(k, v, ttl),
        del: async (k) => {
          mockRedis.kv.delete(k);
        },
        hset: async (k, fields) => mockRedis.setHash(k, fields),
        publish: async (ch, msg) => {
          mockRedis.publishEvent(ch, msg);
        },
        ping: async () => "PONG",
      },
      TEST_ENC_KEY,
    );

    const cpApp = createApp({
      config: makeTestControlPlaneConfig({ internalServiceSecret: TEST_INTERNAL_SECRET }),
      authRepo: new InMemoryAuthRepo(),
      poolsRepo: new InMemoryPoolsRepo(),
      billingRepo: new InMemoryBillingRepo(),
      redisSync,
    });
    cpApp.listen({ hostname: "127.0.0.1", port: 0 });
    const cpPort = cpApp.server?.port;
    if (!cpPort) throw new Error("Control plane failed to bind");
    controlPlaneUrl = `http://127.0.0.1:${cpPort}`;
    controlPlaneServer = {
      stop: async () => {
        await cpApp.stop();
      },
    };

    gateway = await startGatewayProcess({
      redisUrl: mockRedis.url,
      controlPlaneUrl,
      internalServiceSecret: TEST_INTERNAL_SECRET,
    });
  });

  afterAll(async () => {
    await gateway?.stop();
    await controlPlaneServer?.stop(true);
    mockXingchi?.close();
    await mockRedis?.close();
  });

  beforeEach(async () => {
    mockRedis.reset();
    mockXingchi.reset();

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
            name: "xingchi-turn-limited",
            routing_strategy: "priority_failover",
            sticky_ttl_seconds: 3600,
            turn_guard_policy: null,
            accounts: [
              {
                id: acctId,
                name: "mock-xingchi",
                provider_type: "relay",
                protocol: "openai_chat",
                base_url: mockXingchi.baseUrl,
                api_key: "sk-xingchi-test",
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
  });

  async function configureVkeyPolicy(turnGuardOverride: Record<string, unknown>) {
    mockRedis.setString(
      RedisKeys.vkey(keyHash),
      JSON.stringify({
        id: vkeyId,
        team_id: teamId,
        status: "active",
        spend_cap_micro: null,
        allowed_models: ["gpt-4o-mini"],
        rpm_limit: 500,
        tpm_limit: 10_000_000,
        pool_override_id: poolId,
        guardrail_config: { enabled: false },
        turn_guard_override: turnGuardOverride,
        expires_at_ms: null,
      }),
    );
    mockRedis.publishEvent(
      "gateway:config:invalidate",
      JSON.stringify({ event: "full_reload", version: Date.now(), ts_ms: Date.now() }),
    );
    await Bun.sleep(100);
  }

  test("opt-out (enabled=false) passes >85-turn conversation untouched and fails at mock-xingchi", async () => {
    await configureVkeyPolicy({
      enabled: false,
      max_turns: 40,
      max_input_tokens: 120_000,
      strategy: "head_tail",
      preserve_system_messages: true,
      preserve_tool_pairs: true,
      keep_head_turns: 2,
      keep_tail_turns: 16,
    });

    const messages = buildOpenAiChatTurnsWithTools(38); // > 90 messages
    expect(messages.length).toBeGreaterThan(85);

    const res = await fetch(`${gateway.baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${rawVkey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: "gpt-4o-mini",
        max_tokens: 64,
        messages,
      }),
    });

    expect(res.status).toBe(400);
    const errText = await res.text();
    expect(errText).toContain("exceeds 85 turn limit");
    expect((mockXingchi.requests[0]?.body?.messages as unknown[])?.length).toBe(
      messages.length,
    );

    await Bun.sleep(80);
    const evts = mockRedis.getStreamEntries("gateway:usage:events");
    expect(evts[evts.length - 1]?.fields.turn_guard_triggered).toBe("false");
  });

  test("opt-in (enabled=true) compacts >85 turns via live control-plane Turn-Guard, preserves tool integrity, and succeeds at mock-xingchi", async () => {
    await configureVkeyPolicy({
      enabled: true,
      max_turns: 60,
      max_input_tokens: 120_000,
      strategy: "head_tail",
      preserve_system_messages: true,
      preserve_tool_pairs: true,
      keep_head_turns: 2,
      keep_tail_turns: 20,
    });

    const messages = buildOpenAiChatTurnsWithTools(38); // > 90 messages with parallel tool chains
    expect(messages.length).toBeGreaterThan(85);

    const res = await fetch(`${gateway.baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${rawVkey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: "gpt-4o-mini",
        max_tokens: 64,
        messages,
      }),
    });

    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      choices: Array<{ message: { content: string } }>;
    };
    expect(json.choices[0]?.message.content).toContain("xingchi accepted");

    const forwarded = mockXingchi.requests[0]?.body as Record<string, unknown>;
    const forwardedMsgs = forwarded.messages as unknown[];
    expect(forwardedMsgs.length).toBeLessThanOrEqual(85);
    expect(forwardedMsgs.length).toBeLessThan(messages.length);

    const integrity = validateToolCallIntegrity("openai_chat", forwarded);
    expect(integrity.valid).toBe(true);
    expect(integrity.orphanedCalls).toEqual([]);
    expect(integrity.orphanedResults).toEqual([]);

    await Bun.sleep(80);
    const evts = mockRedis.getStreamEntries("gateway:usage:events");
    const last = evts[evts.length - 1]!.fields;
    expect(last.turn_guard_triggered).toBe("true");
    // Turn-Guard engine reports atomic logical turn units (system excluded, tool chains grouped)
    expect(Number(last.turn_guard_turns_before)).toBeGreaterThan(Number(last.turn_guard_turns_after));
    expect(Number(last.turn_guard_turns_after)).toBeLessThanOrEqual(85);
  });

  test("live POST /internal/turn-guard/compact enforces X-Internal-Token (401) and compacts all 3 protocols with zero orphaned tool calls", async () => {
    // 1. Invalid token -> 401
    const unauthRes = await fetch(`${controlPlaneUrl}/internal/turn-guard/compact`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Internal-Token": "wrong-secret",
      },
      body: JSON.stringify({}),
    });
    expect(unauthRes.status).toBe(401);

    // 2. All 3 protocols > 85 turns
    const cases: Array<{
      protocol: "openai_chat" | "anthropic_messages" | "openai_responses";
      payload: Record<string, unknown>;
    }> = [
      {
        protocol: "openai_chat",
        payload: { model: "gpt-4o-mini", messages: buildOpenAiChatTurnsWithTools(60) },
      },
      {
        protocol: "anthropic_messages",
        payload: { model: "claude-sonnet-4-20250514", messages: buildAnthropicTurnsWithTools(60) },
      },
      {
        protocol: "openai_responses",
        payload: { model: "gpt-4o-mini", input: buildResponsesTurnsWithTools(60) },
      },
    ];

    for (const c of cases) {
      const res = await fetch(`${controlPlaneUrl}/internal/turn-guard/compact`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Internal-Token": TEST_INTERNAL_SECRET,
        },
        body: JSON.stringify({
          protocol: c.protocol,
          policy: {
            enabled: true,
            max_turns: 40,
            max_input_tokens: 120_000,
            strategy: "head_tail",
            preserve_system_messages: true,
            preserve_tool_pairs: true,
            keep_head_turns: 2,
            keep_tail_turns: 16,
          },
          payload: c.payload,
        }),
      });
      expect(res.status).toBe(200);
      const out = (await res.json()) as {
        compacted: boolean;
        turns_before: number;
        turns_after: number;
        payload: Record<string, unknown>;
      };
      expect(out.compacted).toBe(true);
      expect(out.turns_before).toBeGreaterThan(85);
      expect(out.turns_after).toBeLessThanOrEqual(85);

      const integrity = validateToolCallIntegrity(c.protocol, out.payload);
      expect(integrity.valid).toBe(true);
      expect(integrity.orphanedCalls).toEqual([]);
      expect(integrity.orphanedResults).toEqual([]);
    }
  });

  test("on_failure supports both passthrough (200 unmutated clone + warning) and reject (502 error envelope)", async () => {
    const failingApp = createTurnGuardRoutes({
      internalSecret: TEST_INTERNAL_SECRET,
      summarizer: async () => {
        throw new Error("summarizer upstream timeout");
      },
    });
    failingApp.listen({ hostname: "127.0.0.1", port: 0 });
    const url = `http://127.0.0.1:${failingApp.server!.port}/internal/turn-guard/compact`;

    try {
      const payload = {
        model: "gpt-4o-mini",
        messages: buildOpenAiChatTurnsWithTools(32),
      };
      const reqBody = JSON.stringify({
        protocol: "openai_chat",
        policy: {
          enabled: true,
          max_turns: 20,
          max_input_tokens: 120_000,
          strategy: "summarize_stub",
          preserve_system_messages: true,
          preserve_tool_pairs: true,
          keep_head_turns: 2,
          keep_tail_turns: 8,
        },
        payload,
      });

      // passthrough mode
      const passRes = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Internal-Token": TEST_INTERNAL_SECRET,
          "X-Turn-Guard-On-Failure": "passthrough",
          "X-Turn-Guard-Strategy": "llm_summarization",
        },
        body: reqBody,
      });
      expect(passRes.status).toBe(200);
      const passJson = (await passRes.json()) as {
        compacted: boolean;
        warnings: string[];
        payload: { messages: unknown[] };
      };
      expect(passJson.compacted).toBe(false);
      expect(passJson.warnings.length).toBeGreaterThan(0);
      expect(passJson.payload.messages.length).toBe(payload.messages.length);

      // reject mode
      const rejRes = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Internal-Token": TEST_INTERNAL_SECRET,
          "X-Turn-Guard-On-Failure": "reject",
          "X-Turn-Guard-Strategy": "llm_summarization",
        },
        body: reqBody,
      });
      expect(rejRes.status).toBe(502);
      const rejJson = (await rejRes.json()) as { error: { code: string } };
      expect(rejJson.error.code).toBeDefined();
    } finally {
      await failingApp.stop();
    }
  });

  test("50-tool-call chat (100 raw non-system, 50 atomic units) with max_turns=80 triggers live gateway-rust Turn-Guard and succeeds at mock-xingchi", async () => {
    await configureVkeyPolicy({
      enabled: true,
      max_turns: 80,
      max_input_tokens: 120_000,
      strategy: "head_tail",
      preserve_system_messages: true,
      preserve_tool_pairs: true,
      keep_head_turns: 2,
      keep_tail_turns: 20,
    });

    const messages: Array<Record<string, unknown>> = [
      { role: "system", content: "You execute sequential tool calls." },
    ];
    for (let i = 0; i < 50; i++) {
      const callId = `call_seq_${i}`;
      messages.push({
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: callId,
            type: "function",
            function: { name: "step_tool", arguments: JSON.stringify({ i }) },
          },
        ],
      });
      messages.push({
        role: "tool",
        tool_call_id: callId,
        content: `result-${i}`,
      });
    }
    // 1 system + 50 * 2 (100 raw non-system, 50 atomic units) = 101 total messages
    expect(messages.length).toBe(101);
    const nonSystemCount = messages.filter((m) => m.role !== "system").length;
    expect(nonSystemCount).toBe(100);

    const res = await fetch(`${gateway.baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${rawVkey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: "gpt-4o-mini",
        max_tokens: 64,
        messages,
      }),
    });

    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      choices: Array<{ message: { content: string } }>;
    };
    expect(json.choices[0]?.message.content).toContain("xingchi accepted");

    const forwarded = mockXingchi.requests[0]?.body as Record<string, unknown>;
    const forwardedMsgs = forwarded.messages as Array<Record<string, unknown>>;
    const forwardedNonSystem = forwardedMsgs.filter((m) => m.role !== "system");
    expect(forwardedNonSystem.length).toBeLessThanOrEqual(80);
    expect(forwardedMsgs.length).toBeLessThanOrEqual(85);

    const integrity = validateToolCallIntegrity("openai_chat", forwarded);
    expect(integrity.valid).toBe(true);
    expect(integrity.orphanedCalls).toEqual([]);
    expect(integrity.orphanedResults).toEqual([]);

    await Bun.sleep(80);
    const evts = mockRedis.getStreamEntries("gateway:usage:events");
    const last = evts[evts.length - 1]!.fields;
    expect(last.turn_guard_triggered).toBe("true");
    expect(Number(last.turn_guard_turns_before)).toBe(50);
    expect(Number(last.turn_guard_turns_after)).toBeLessThan(50);
  });

  test("Anthropic sliding_window cutting onto an assistant turn starts with role='user' and maintains strict alternation", async () => {
    const messages: Array<Record<string, unknown>> = [];
    for (let i = 0; i < 12; i++) {
      messages.push({ role: "user", content: [{ type: "text", text: `User turn ${i}` }] });
      const toolId = `toolu_sw_${i}`;
      messages.push({
        role: "assistant",
        content: [{ type: "tool_use", id: toolId, name: "inspect", input: { i } }],
      });
      messages.push({
        role: "user",
        content: [{ type: "tool_result", tool_use_id: toolId, content: `obs-${i}` }],
      });
      messages.push({ role: "assistant", content: [{ type: "text", text: `Reply ${i}` }] });
    }
    // Insert a trailing cut scenario where tail begins on assistant(tool_use) + user(tool_result)
    const res = await fetch(`${controlPlaneUrl}/internal/turn-guard/compact`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Internal-Token": TEST_INTERNAL_SECRET,
      },
      body: JSON.stringify({
        protocol: "anthropic_messages",
        policy: {
          enabled: true,
          max_turns: 10,
          max_input_tokens: 120_000,
          strategy: "sliding_window",
          preserve_system_messages: true,
          preserve_tool_pairs: true,
          keep_head_turns: 0,
          keep_tail_turns: 2,
        },
        payload: {
          model: "claude-sonnet-4-20250514",
          messages,
        },
      }),
    });

    expect(res.status).toBe(200);
    const out = (await res.json()) as {
      compacted: boolean;
      payload: { messages: Array<{ role: string }> };
    };
    expect(out.compacted).toBe(true);
    expect(out.payload.messages.length).toBeGreaterThan(0);
    expect(out.payload.messages[0]!.role).toBe("user");
    for (let i = 1; i < out.payload.messages.length; i++) {
      expect(out.payload.messages[i]!.role).not.toBe(out.payload.messages[i - 1]!.role);
    }
    const integrity = validateToolCallIntegrity("anthropic_messages", out.payload);
    expect(integrity.valid).toBe(true);
    expect(integrity.orphanedCalls).toEqual([]);
    expect(integrity.orphanedResults).toEqual([]);
  });

  test("Responses API with interleaved reasoning keeps tool pairs and reasoning items intact", async () => {
    const input: Array<Record<string, unknown>> = [
      { role: "developer", content: "Follow tool rules." },
    ];
    for (let i = 0; i < 12; i++) {
      const callId = `fc_reason_${i}`;
      input.push({ role: "user", content: `Analyze step ${i}` });
      input.push({
        type: "function_call",
        call_id: callId,
        name: "query_state",
        arguments: JSON.stringify({ step: i }),
      });
      input.push({
        type: "reasoning",
        id: `rs_${i}`,
        summary: [{ type: "summary_text", text: `Interleaved thought ${i}` }],
      });
      input.push({
        type: "function_call_output",
        call_id: callId,
        output: JSON.stringify({ value: i }),
      });
    }

    const res = await fetch(`${controlPlaneUrl}/internal/turn-guard/compact`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Internal-Token": TEST_INTERNAL_SECRET,
      },
      body: JSON.stringify({
        protocol: "openai_responses",
        policy: {
          enabled: true,
          max_turns: 18,
          max_input_tokens: 120_000,
          strategy: "head_tail",
          preserve_system_messages: true,
          preserve_tool_pairs: true,
          keep_head_turns: 1,
          keep_tail_turns: 3,
        },
        payload: {
          model: "gpt-4o-mini",
          input,
        },
      }),
    });

    expect(res.status).toBe(200);
    const out = (await res.json()) as {
      compacted: boolean;
      payload: { input: Array<Record<string, unknown>> };
    };
    expect(out.compacted).toBe(true);

    const integrity = validateToolCallIntegrity("openai_responses", out.payload);
    expect(integrity.valid).toBe(true);
    expect(integrity.orphanedCalls).toEqual([]);
    expect(integrity.orphanedResults).toEqual([]);

    // Every retained function_call must keep its interleaved reasoning item and matching output
    const kept = out.payload.input;
    const retainedCallIds = kept
      .filter((item) => item.type === "function_call")
      .map((item) => String(item.call_id));
    expect(retainedCallIds.length).toBeGreaterThan(0);
    for (const callId of retainedCallIds) {
      const idx = callId.replace("fc_reason_", "");
      const callPos = kept.findIndex(
        (item) => item.type === "function_call" && item.call_id === callId,
      );
      const reasoningPos = kept.findIndex(
        (item) => item.type === "reasoning" && item.id === `rs_${idx}`,
      );
      const outputPos = kept.findIndex(
        (item) => item.type === "function_call_output" && item.call_id === callId,
      );
      expect(callPos).toBeGreaterThanOrEqual(0);
      expect(reasoningPos).toBeGreaterThan(callPos);
      expect(outputPos).toBeGreaterThan(reasoningPos);
    }
  });
});
