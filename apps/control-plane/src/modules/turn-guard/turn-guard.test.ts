import { describe, expect, test } from "bun:test";
import { Elysia } from "elysia";
import {
  TurnGuardCompactResponseSchema,
  type TurnGuardPolicy,
} from "@gateway/shared-types";
import {
  compactConversation,
  computeAnchorBoundary,
  validateToolCallIntegrity,
  type SummarizerFn,
} from "./engine";
import { createTurnGuardRoutes } from "./routes";

const SECRET = "test-internal-secret-32-chars-minimum!!";

function makeOpenAiChatConversation(turnPairs: number, bigToolPayloadSize = 0) {
  const messages: Record<string, unknown>[] = [
    { role: "system", content: "You are a helpful coding assistant." },
    { role: "user", content: "Refactor apps/control-plane/src/index.ts cleanly." },
  ];

  const bigChunk =
    bigToolPayloadSize > 0 ? "X".repeat(bigToolPayloadSize) : "ok";

  for (let i = 0; i < turnPairs; i++) {
    const callIdA = `call_${i}_a`;
    const callIdB = `call_${i}_b`;
    messages.push({
      role: "assistant",
      content:
        i % 3 === 0
          ? `Decided to inspect step ${i} in apps/workers/src/plugin-runner.ts.`
          : null,
      tool_calls: [
        {
          id: callIdA,
          type: "function",
          function: { name: "read_file", arguments: `{"step":${i}}` },
        },
        {
          id: callIdB,
          type: "function",
          function: { name: "run_test", arguments: `{"step":${i}}` },
        },
      ],
    });
    messages.push({
      role: "tool",
      tool_call_id: callIdA,
      name: "read_file",
      content: `Result A step ${i}: ${bigChunk}`,
    });
    messages.push({
      role: "tool",
      tool_call_id: callIdB,
      name: "run_test",
      content: `Result B step ${i}: ${i === 2 ? "TODO: verify edge case" : "passed"}`,
    });
  }

  messages.push({ role: "user", content: "Summarize what remains." });
  return { model: "gpt-4o", messages };
}

function makeOpenAiResponsesConversation(turnPairs: number, bigToolPayloadSize = 0) {
  const input: Record<string, unknown>[] = [
    {
      type: "message",
      role: "developer",
      content: [{ type: "input_text", text: "Follow repository contracts strictly." }],
    },
    {
      type: "message",
      role: "user",
      content: [{ type: "input_text", text: "Build Turn-Guard in apps/control-plane/src/modules/turn-guard/engine.ts" }],
    },
  ];
  const bigChunk =
    bigToolPayloadSize > 0 ? "R".repeat(bigToolPayloadSize) : "ok";

  for (let i = 0; i < turnPairs; i++) {
    const idA = `fc_${i}_a`;
    const idB = `fc_${i}_b`;
    input.push({
      type: "function_call",
      call_id: idA,
      name: "read_file",
      arguments: `{"idx":${i}}`,
    });
    input.push({
      type: "function_call",
      call_id: idB,
      name: "grep",
      arguments: `{"idx":${i}}`,
    });
    input.push({
      type: "function_call_output",
      call_id: idA,
      output: `File content ${i}: ${bigChunk}`,
    });
    input.push({
      type: "function_call_output",
      call_id: idB,
      output: `Matches ${i}: none`,
    });
  }

  input.push({
    type: "message",
    role: "user",
    content: [{ type: "input_text", text: "Finish and verify." }],
  });
  return {
    model: "gpt-4.1",
    instructions: "You are a systems engineer.",
    input,
  };
}

function makeAnthropicConversation(turnPairs: number, bigToolPayloadSize = 0) {
  const messages: Record<string, unknown>[] = [
    {
      role: "user",
      content: [{ type: "text", text: "Audit packages/db/src/ledger.ts and add tests." }],
    },
  ];
  const bigChunk =
    bigToolPayloadSize > 0 ? "A".repeat(bigToolPayloadSize) : "ok";

  for (let i = 0; i < turnPairs; i++) {
    const useId = `toolu_${i}`;
    messages.push({
      role: "assistant",
      content: [
        { type: "thinking", thinking: `Reasoning step ${i}`, signature: `sig_${i}` },
        { type: "tool_use", id: useId, name: "bash", input: { step: i } },
      ],
    });
    messages.push({
      role: "user",
      content: [
        {
          type: "tool_result",
          tool_use_id: useId,
          content: `Output ${i}: ${bigChunk}`,
        },
      ],
    });
  }

  messages.push({
    role: "assistant",
    content: [{ type: "text", text: "Ready for final check." }],
  });
  return {
    model: "claude-sonnet-4-20250514",
    system: "You are an expert TypeScript engineer.",
    messages,
  };
}

const basePolicy: TurnGuardPolicy = {
  enabled: true,
  max_turns: 20,
  max_input_tokens: 100_000,
  strategy: "head_tail",
  preserve_system_messages: true,
  preserve_tool_pairs: true,
  keep_head_turns: 1,
  keep_tail_turns: 6,
};

describe("Turn-Guard compaction engine", () => {
  test("opt-out (enabled: false) and below-threshold return untouched payload without mutation", async () => {
    const payload = makeOpenAiChatConversation(5);
    const snapshot = structuredClone(payload);

    const disabled = await compactConversation(
      "openai_chat",
      { ...basePolicy, enabled: false, max_turns: 2 },
      payload,
    );
    expect(disabled.compacted).toBe(false);
    expect(disabled.strategy_used).toBe("none");
    expect(disabled.payload).toEqual(snapshot);
    expect(payload).toEqual(snapshot);

    const belowThreshold = await compactConversation(
      "openai_chat",
      { ...basePolicy, enabled: true, max_turns: 50, max_input_tokens: 200_000 },
      payload,
    );
    expect(belowThreshold.compacted).toBe(false);
    expect(belowThreshold.strategy_used).toBe("none");
    expect(belowThreshold.payload).toEqual(snapshot);
  });

  test("openai_chat >85 turns with parallel tool chains preserves zero orphans across head_tail, sliding_window, summarize_stub", async () => {
    const payload = makeOpenAiChatConversation(90, 600);
    const snapshot = structuredClone(payload);
    expect(validateToolCallIntegrity("openai_chat", payload).valid).toBe(true);

    for (const strategy of ["head_tail", "sliding_window", "summarize_stub"] as const) {
      const result = await compactConversation(
        "openai_chat",
        { ...basePolicy, strategy, max_turns: 30, keep_head_turns: 1, keep_tail_turns: 8 },
        payload,
      );
      expect(result.compacted).toBe(true);
      expect(result.strategy_used).toBe(strategy);
      expect(result.turns_before).toBe(92); // initial user + 90 atomic tool pairs + final user
      expect(result.turns_after).toBeLessThan(result.turns_before);
      expect(result.estimated_tokens_after).toBeLessThan(result.estimated_tokens_before);

      const integrity = validateToolCallIntegrity("openai_chat", result.payload);
      expect(integrity).toEqual({
        valid: true,
        orphanedCalls: [],
        orphanedResults: [],
        errors: [],
      });

      const msgs = result.payload.messages as Array<{ role: string }>;
      expect(msgs[0]?.role).toBe("system");
    }

    // Zero input mutation guarantee
    expect(payload).toEqual(snapshot);
  });

  test("openai_responses >85 turns with parallel function_call/output chains preserves zero orphans", async () => {
    const payload = makeOpenAiResponsesConversation(88, 600);
    const snapshot = structuredClone(payload);
    expect(validateToolCallIntegrity("openai_responses", payload).valid).toBe(true);

    const res = await compactConversation(
      "openai_responses",
      { ...basePolicy, strategy: "summarize_stub", max_turns: 25, keep_head_turns: 1, keep_tail_turns: 6 },
      payload,
    );
    expect(res.compacted).toBe(true);
    expect(res.turns_before).toBe(90);
    expect(res.turns_after).toBeLessThan(res.turns_before);
    expect(res.payload.instructions).toBe("You are a systems engineer.");

    const input = res.payload.input as Array<{ role?: string }>;
    expect(input[0]?.role).toBe("developer");

    const integrity = validateToolCallIntegrity("openai_responses", res.payload);
    expect(integrity.valid).toBe(true);
    expect(integrity.orphanedCalls).toEqual([]);
    expect(integrity.orphanedResults).toEqual([]);
    expect(payload).toEqual(snapshot);
  });

  test("anthropic_messages >85 turns with thinking + tool_use/tool_result preserves zero orphans and system prompt", async () => {
    const payload = makeAnthropicConversation(86, 600);
    const snapshot = structuredClone(payload);
    expect(validateToolCallIntegrity("anthropic_messages", payload).valid).toBe(true);

    const res = await compactConversation(
      "anthropic_messages",
      { ...basePolicy, strategy: "head_tail", max_turns: 25, keep_head_turns: 1, keep_tail_turns: 6 },
      payload,
    );
    expect(res.compacted).toBe(true);
    expect(res.turns_before).toBe(88);
    expect(res.turns_after).toBeLessThan(res.turns_before);
    expect(res.payload.system).toBe("You are an expert TypeScript engineer.");

    const integrity = validateToolCallIntegrity("anthropic_messages", res.payload);
    expect(integrity.valid).toBe(true);
    expect(integrity.orphanedCalls).toEqual([]);
    expect(integrity.orphanedResults).toEqual([]);

    // Verify thinking blocks survive on preserved tail turns
    const msgs = res.payload.messages as Array<{ role: string; content: Array<{ type: string }> }>;
    const hasThinking = msgs.some(
      (m) =>
        m.role === "assistant" &&
        Array.isArray(m.content) &&
        m.content.some((b) => b.type === "thinking"),
    );
    expect(hasThinking).toBe(true);
    expect(payload).toEqual(snapshot);
  });

  test("tool_output_pruning, llm_summarization, and hybrid strategies behave accurately", async () => {
    // 1. tool_output_pruning shrinks bulky outputs while preserving all call IDs
    const bulky = makeOpenAiChatConversation(10, 2_000);
    const pruned = await compactConversation(
      "openai_chat",
      { ...basePolicy, max_turns: 100, max_input_tokens: 1_000, keep_head_turns: 1, keep_tail_turns: 2 },
      bulky,
      { strategyOverride: "tool_output_pruning", maxToolOutputChars: 300 },
    );
    expect(pruned.compacted).toBe(true);
    expect(pruned.engine_strategy_used).toBe("tool_output_pruning");
    expect(pruned.turns_after).toBe(pruned.turns_before);
    expect(pruned.estimated_tokens_after).toBeLessThan(pruned.estimated_tokens_before);
    expect(validateToolCallIntegrity("openai_chat", pruned.payload).valid).toBe(true);

    // 2. llm_summarization invokes injected SummarizerFn
    let capturedPrompt = "";
    const fakeSummarizer: SummarizerFn = async (input) => {
      capturedPrompt = input.text;
      return "Handoff: keep apps/workers/src/plugin-runner.ts and finish TODO verification.";
    };
    const llmRes = await compactConversation(
      "openai_chat",
      { ...basePolicy, max_turns: 6, keep_head_turns: 1, keep_tail_turns: 2 },
      bulky,
      { strategyOverride: "llm_summarization", summarizer: fakeSummarizer, summaryModel: "gpt-4o-mini" },
    );
    expect(llmRes.compacted).toBe(true);
    expect(llmRes.engine_strategy_used).toBe("llm_summarization");
    expect(capturedPrompt.length).toBeGreaterThan(0);
    expect(JSON.stringify(llmRes.payload)).toContain("Handoff: keep apps/workers/src/plugin-runner.ts");
    expect(validateToolCallIntegrity("openai_chat", llmRes.payload).valid).toBe(true);

    // 3. hybrid prunes first without calling summarizer when pruning alone meets budget
    let summarizerCalls = 0;
    const countingSummarizer: SummarizerFn = async () => {
      summarizerCalls += 1;
      return "Should only run if pruning was insufficient.";
    };
    const hybridPruneOnly = await compactConversation(
      "openai_chat",
      { ...basePolicy, max_turns: 50, max_input_tokens: 4_000, keep_head_turns: 1, keep_tail_turns: 2 },
      bulky,
      { strategyOverride: "hybrid", summarizer: countingSummarizer, maxToolOutputChars: 240 },
    );
    expect(hybridPruneOnly.compacted).toBe(true);
    expect(hybridPruneOnly.engine_strategy_used).toBe("hybrid");
    expect(summarizerCalls).toBe(0);

    // 4. hybrid escalates to summarization when still above max_turns
    const hybridEscalate = await compactConversation(
      "openai_chat",
      { ...basePolicy, max_turns: 6, max_input_tokens: 200_000, keep_head_turns: 1, keep_tail_turns: 2 },
      bulky,
      { strategyOverride: "hybrid", summarizer: countingSummarizer, maxToolOutputChars: 240 },
    );
    expect(hybridEscalate.compacted).toBe(true);
    expect(summarizerCalls).toBe(1);
    expect(validateToolCallIntegrity("openai_chat", hybridEscalate.payload).valid).toBe(true);
  });

  test("anchor-step alignment keeps compacted prefix byte-stable within an anchor window", async () => {
    expect(computeAnchorBoundary(1, 4, 10, 4)).toBe(5);
    expect(computeAnchorBoundary(1, 4, 11, 4)).toBe(5);
    expect(computeAnchorBoundary(1, 4, 12, 4)).toBe(5);
    expect(computeAnchorBoundary(1, 4, 13, 4)).toBe(9);

    const p10 = makeOpenAiChatConversation(8); // 10 atomic units
    const p11 = makeOpenAiChatConversation(9); // 11 atomic units
    const p12 = makeOpenAiChatConversation(10); // 12 atomic units
    const p13 = makeOpenAiChatConversation(11); // 13 atomic units

    const policy: TurnGuardPolicy = {
      ...basePolicy,
      max_turns: 6,
      strategy: "summarize_stub",
      keep_head_turns: 1,
      keep_tail_turns: 4,
    };

    const r10 = await compactConversation("openai_chat", policy, p10, { anchorStepTurns: 4 });
    const r11 = await compactConversation("openai_chat", policy, p11, { anchorStepTurns: 4 });
    const r12 = await compactConversation("openai_chat", policy, p12, { anchorStepTurns: 4 });
    const r13 = await compactConversation("openai_chat", policy, p13, { anchorStepTurns: 4 });

    expect(r10.anchor_boundary).toBe(5);
    expect(r11.anchor_boundary).toBe(5);
    expect(r12.anchor_boundary).toBe(5);
    expect(r13.anchor_boundary).toBe(9);

    const prefix = (res: typeof r10) =>
      JSON.stringify((res.payload.messages as unknown[]).slice(0, 3));
    expect(prefix(r10)).toBe(prefix(r11));
    expect(prefix(r11)).toBe(prefix(r12));
    expect(prefix(r13)).not.toBe(prefix(r12));
  });

  test("validateToolCallIntegrity catches orphaned calls and results across protocols", () => {
    expect(
      validateToolCallIntegrity("openai_chat", {
        messages: [
          {
            role: "assistant",
            tool_calls: [{ id: "c1", type: "function", function: { name: "f", arguments: "{}" } }],
          },
          { role: "user", content: "oops" },
        ],
      }).valid,
    ).toBe(false);

    expect(
      validateToolCallIntegrity("openai_responses", {
        input: [{ type: "function_call_output", call_id: "missing", output: "x" }],
      }).valid,
    ).toBe(false);

    expect(
      validateToolCallIntegrity("anthropic_messages", {
        messages: [
          {
            role: "assistant",
            content: [{ type: "tool_use", id: "u1", name: "bash", input: {} }],
          },
          {
            role: "user",
            content: [{ type: "text", text: "no tool_result here" }],
          },
        ],
      }).valid,
    ).toBe(false);
  });
});

describe("Turn-Guard HTTP routes", () => {
  test("rejects missing or invalid X-Internal-Token with 401", async () => {
    const app = new Elysia().use(createTurnGuardRoutes({ internalSecret: SECRET }));
    const body = JSON.stringify({
      protocol: "openai_chat",
      policy: basePolicy,
      payload: makeOpenAiChatConversation(2),
    });

    const missing = await app.handle(
      new Request("http://localhost/internal/turn-guard/compact", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
      }),
    );
    expect(missing.status).toBe(401);

    const wrong = await app.handle(
      new Request("http://localhost/internal/turn-guard/compact", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-internal-token": "wrong-token",
        },
        body,
      }),
    );
    expect(wrong.status).toBe(401);
  });

  test("validates request schema (400) and returns strict TurnGuardCompactResponse (200)", async () => {
    const app = new Elysia().use(createTurnGuardRoutes({ internalSecret: SECRET }));

    const badRes = await app.handle(
      new Request("http://localhost/internal/turn-guard/compact", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-internal-token": SECRET,
        },
        body: JSON.stringify({ protocol: "invalid", policy: {}, payload: {} }),
      }),
    );
    expect(badRes.status).toBe(400);

    const okRes = await app.handle(
      new Request("http://localhost/internal/turn-guard/compact", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-internal-token": SECRET,
        },
        body: JSON.stringify({
          protocol: "openai_chat",
          policy: { ...basePolicy, max_turns: 10, keep_tail_turns: 4 },
          payload: makeOpenAiChatConversation(20, 300),
        }),
      }),
    );
    expect(okRes.status).toBe(200);
    const json = await okRes.json();
    const parsed = TurnGuardCompactResponseSchema.safeParse(json);
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.compacted).toBe(true);
      expect(parsed.data.turns_after).toBeLessThan(parsed.data.turns_before);
      expect(validateToolCallIntegrity("openai_chat", parsed.data.payload).valid).toBe(true);
    }
  });

  test("on_failure passthrough returns unmutated payload (200) and reject returns error envelope (502)", async () => {
    const failingSummarizer: SummarizerFn = async () => {
      throw new Error("upstream summarizer timeout");
    };
    const app = new Elysia().use(
      createTurnGuardRoutes({
        internalSecret: SECRET,
        summarizer: failingSummarizer,
      }),
    );

    const payload = makeOpenAiChatConversation(15);
    const reqBody = JSON.stringify({
      protocol: "openai_chat",
      policy: { ...basePolicy, strategy: "summarize_stub", max_turns: 5, keep_tail_turns: 2 },
      payload,
    });

    const passRes = await app.handle(
      new Request("http://localhost/internal/turn-guard/compact", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-internal-token": SECRET,
          "x-turn-guard-on-failure": "passthrough",
        },
        body: reqBody,
      }),
    );
    expect(passRes.status).toBe(200);
    const passJson = await passRes.json();
    expect(passJson.compacted).toBe(false);
    expect(passJson.strategy_used).toBe("none");
    expect(passJson.payload).toEqual(payload);
    expect(passJson.warnings.length).toBeGreaterThan(0);

    const rejRes = await app.handle(
      new Request("http://localhost/internal/turn-guard/compact", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-internal-token": SECRET,
          "x-turn-guard-on-failure": "reject",
        },
        body: reqBody,
      }),
    );
    expect(rejRes.status).toBe(502);
    const rejJson = await rejRes.json();
    expect(rejJson.error.code).toBe("SUMMARIZER_FAILED");
  });
});
