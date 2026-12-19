import type {
  Protocol,
  TurnGuardPolicy,
  TurnGuardStrategy,
} from "@gateway/shared-types";

export type OnFailureMode = "passthrough" | "reject";

export type EngineStrategy =
  | TurnGuardStrategy
  | "tool_output_pruning"
  | "llm_summarization"
  | "hybrid";

export interface SummarizerInput {
  protocol: Protocol;
  model: string;
  text: string;
  maxOutputTokens?: number;
}

export type SummarizerFn = (input: SummarizerInput) => Promise<string>;

export interface CompactOptions {
  summarizer?: SummarizerFn;
  onFailure?: OnFailureMode;
  anchorStepTurns?: number;
  summaryModel?: string;
  summarizerBaseUrl?: string;
  summarizerApiKey?: string;
  summarizerTimeoutMs?: number;
  maxToolOutputChars?: number;
  strategyOverride?: EngineStrategy;
}

export interface CompactEngineResult {
  protocol: Protocol;
  payload: Record<string, unknown>;
  compacted: boolean;
  strategy_used: TurnGuardStrategy | "none";
  engine_strategy_used: EngineStrategy | "none";
  turns_before: number;
  turns_after: number;
  estimated_tokens_before: number;
  estimated_tokens_after: number;
  anchor_boundary: number;
  warnings: string[];
}

export interface ToolCallIntegrityReport {
  valid: boolean;
  orphanedCalls: string[];
  orphanedResults: string[];
  errors: string[];
}

export class TurnGuardCompactError extends Error {
  readonly statusCode: 422 | 502;
  readonly code: string;

  constructor(statusCode: 422 | 502, code: string, message: string) {
    super(message);
    this.name = "TurnGuardCompactError";
    this.statusCode = statusCode;
    this.code = code;
  }
}

type JsonObject = Record<string, unknown>;

interface AtomicUnit {
  items: JsonObject[];
  hasToolInteraction: boolean;
}

const DEFAULT_ANCHOR_STEP_TURNS = 4;
const DEFAULT_MAX_TOOL_OUTPUT_CHARS = 400;
const DEFAULT_SUMMARY_MODEL = "gpt-4o-mini";
const DEFAULT_SUMMARIZER_TIMEOUT_MS = 15_000;
const TRUNCATE_HEAD_CHARS = 180;
const TRUNCATE_TAIL_CHARS = 80;
const SUMMARY_PREFIX = "[Turn-Guard Context Summary]";
const SYNTHETIC_ANTHROPIC_USER_TEXT = `${SUMMARY_PREFIX}\nContinuing conversation from compacted window.`;

function isRecord(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asObjectArray(value: unknown): JsonObject[] | null {
  if (!Array.isArray(value)) {
    return null;
  }
  const out: JsonObject[] = [];
  for (const item of value) {
    if (!isRecord(item)) {
      return null;
    }
    out.push(item);
  }
  return out;
}

function textFromContent(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return content === undefined || content === null ? "" : JSON.stringify(content);
  }
  const parts: string[] = [];
  for (const block of content) {
    if (typeof block === "string") {
      parts.push(block);
    } else if (isRecord(block)) {
      if (typeof block.text === "string") {
        parts.push(block.text);
      } else if (typeof block.content === "string") {
        parts.push(block.content);
      } else if (typeof block.thinking === "string") {
        parts.push(block.thinking);
      } else if (block.type === "tool_use" && typeof block.name === "string") {
        parts.push(`[tool_use:${block.name}]`);
      } else if (block.type === "tool_result" && typeof block.tool_use_id === "string") {
        parts.push(`[tool_result:${block.tool_use_id}] ${textFromContent(block.content)}`);
      }
    }
  }
  return parts.join("\n");
}

function estimateValueChars(value: unknown): number {
  if (value === undefined || value === null) {
    return 0;
  }
  if (typeof value === "string") {
    return value.length;
  }
  try {
    return JSON.stringify(value).length;
  } catch {
    return String(value).length;
  }
}

export function estimateTokens(
  protocol: Protocol,
  payload: Record<string, unknown>,
): number {
  let chars = 0;
  let itemCount = 0;

  if (protocol === "openai_chat") {
    const messages = Array.isArray(payload.messages) ? payload.messages : [];
    itemCount = messages.length;
    chars += estimateValueChars(messages);
  } else if (protocol === "openai_responses") {
    if (payload.instructions !== undefined) {
      chars += estimateValueChars(payload.instructions);
      itemCount += 1;
    }
    const input = payload.input;
    if (Array.isArray(input)) {
      itemCount += input.length;
      chars += estimateValueChars(input);
    } else if (typeof input === "string") {
      itemCount += 1;
      chars += input.length;
    }
  } else if (protocol === "anthropic_messages") {
    if (payload.system !== undefined) {
      chars += estimateValueChars(payload.system);
      itemCount += 1;
    }
    const messages = Array.isArray(payload.messages) ? payload.messages : [];
    itemCount += messages.length;
    chars += estimateValueChars(messages);
  }

  return Math.ceil(chars / 4) + itemCount * 4;
}

function extractOpenAiToolCallIds(msg: JsonObject): string[] {
  const toolCalls = msg.tool_calls;
  if (!Array.isArray(toolCalls)) {
    return [];
  }
  const ids: string[] = [];
  for (const tc of toolCalls) {
    if (isRecord(tc) && typeof tc.id === "string" && tc.id.length > 0) {
      ids.push(tc.id);
    }
  }
  return ids;
}

function extractAnthropicToolIds(
  msg: JsonObject,
  blockType: "tool_use" | "tool_result",
): string[] {
  if (!Array.isArray(msg.content)) {
    return [];
  }
  const ids: string[] = [];
  for (const block of msg.content) {
    if (!isRecord(block) || block.type !== blockType) {
      continue;
    }
    const id = blockType === "tool_use" ? block.id : block.tool_use_id;
    if (typeof id === "string" && id.length > 0) {
      ids.push(id);
    }
  }
  return ids;
}

function isResponsesCallItem(item: JsonObject): boolean {
  return item.type === "function_call" || item.type === "custom_tool_call";
}

function isResponsesOutputItem(item: JsonObject): boolean {
  return (
    item.type === "function_call_output" ||
    item.type === "custom_tool_call_output"
  );
}

function getResponsesCallId(item: JsonObject): string | null {
  return typeof item.call_id === "string" && item.call_id.length > 0
    ? item.call_id
    : null;
}

/**
 * Validates that zero tool calls or tool results are orphaned in the payload.
 */
export function validateToolCallIntegrity(
  protocol: Protocol,
  payload: Record<string, unknown>,
): ToolCallIntegrityReport {
  const orphanedCalls: string[] = [];
  const orphanedResults: string[] = [];
  const errors: string[] = [];

  if (protocol === "openai_chat") {
    const messages = asObjectArray(payload.messages);
    if (!messages) {
      return { valid: true, orphanedCalls, orphanedResults, errors };
    }
    const pending = new Set<string>();
    const flushPending = () => {
      for (const id of pending) {
        orphanedCalls.push(id);
        errors.push(`openai_chat tool_call "${id}" has no matching tool result`);
      }
      pending.clear();
    };

    for (const msg of messages) {
      const role = msg.role;
      if (role === "tool") {
        const callId =
          typeof msg.tool_call_id === "string" ? msg.tool_call_id : "";
        if (!callId || !pending.has(callId)) {
          const id = callId || "<missing-id>";
          orphanedResults.push(id);
          errors.push(`openai_chat tool message "${id}" has no matching tool_call`);
        } else {
          pending.delete(callId);
        }
        continue;
      }

      if (pending.size > 0) {
        flushPending();
      }
      if (role === "assistant") {
        for (const id of extractOpenAiToolCallIds(msg)) {
          pending.add(id);
        }
      }
    }
    if (pending.size > 0) {
      flushPending();
    }
  } else if (protocol === "openai_responses") {
    if (typeof payload.input === "string" || payload.input === undefined) {
      return { valid: true, orphanedCalls, orphanedResults, errors };
    }
    const input = asObjectArray(payload.input);
    if (!input) {
      return { valid: true, orphanedCalls, orphanedResults, errors };
    }
    const seenCalls = new Set<string>();
    const matchedCalls = new Set<string>();

    for (const item of input) {
      if (isResponsesCallItem(item)) {
        const callId = getResponsesCallId(item);
        if (callId) {
          seenCalls.add(callId);
        } else {
          orphanedCalls.push("<missing-id>");
          errors.push("openai_responses function_call missing call_id");
        }
      } else if (isResponsesOutputItem(item)) {
        const callId = getResponsesCallId(item);
        if (!callId || !seenCalls.has(callId)) {
          const id = callId || "<missing-id>";
          orphanedResults.push(id);
          errors.push(
            `openai_responses function_call_output "${id}" has no matching call`,
          );
        } else {
          matchedCalls.add(callId);
        }
      }
    }
    for (const callId of seenCalls) {
      if (!matchedCalls.has(callId)) {
        orphanedCalls.push(callId);
        errors.push(`openai_responses function_call "${callId}" has no matching output`);
      }
    }
  } else if (protocol === "anthropic_messages") {
    const messages = asObjectArray(payload.messages);
    if (!messages) {
      return { valid: true, orphanedCalls, orphanedResults, errors };
    }
    if (messages.length > 0 && messages[0]!.role !== "user") {
      errors.push("anthropic_messages must start with role 'user'");
    }
    let pending = new Set<string>();

    for (let i = 0; i < messages.length; i++) {
      const msg = messages[i]!;
      const role = msg.role;
      if (i > 0 && role === messages[i - 1]!.role) {
        errors.push(
          `anthropic_messages adjacent messages at ${i - 1} and ${i} share role '${String(role)}'`,
        );
      }
      const toolResults =
        role === "user" ? extractAnthropicToolIds(msg, "tool_result") : [];

      if (toolResults.length > 0) {
        const matched = new Set<string>();
        for (const id of toolResults) {
          if (!pending.has(id)) {
            orphanedResults.push(id);
            errors.push(
              `anthropic_messages tool_result "${id}" at message ${i} has no preceding tool_use`,
            );
          } else {
            matched.add(id);
          }
        }
        for (const id of pending) {
          if (!matched.has(id)) {
            orphanedCalls.push(id);
            errors.push(
              `anthropic_messages tool_use "${id}" has no matching tool_result in message ${i}`,
            );
          }
        }
        pending = new Set<string>();
      } else if (pending.size > 0) {
        for (const id of pending) {
          orphanedCalls.push(id);
          errors.push(
            `anthropic_messages tool_use "${id}" is not followed by a user tool_result message`,
          );
        }
        pending = new Set<string>();
      }

      if (role === "assistant") {
        for (const id of extractAnthropicToolIds(msg, "tool_use")) {
          pending.add(id);
        }
      }
    }

    for (const id of pending) {
      orphanedCalls.push(id);
      errors.push(`anthropic_messages trailing tool_use "${id}" has no matching tool_result`);
    }
  }

  return {
    valid: orphanedCalls.length === 0 && orphanedResults.length === 0 && errors.length === 0,
    orphanedCalls,
    orphanedResults,
    errors,
  };
}

interface ParsedConversation {
  systemItems: JsonObject[];
  units: AtomicUnit[];
  extraWrapper: JsonObject;
  isRawResponsesString?: boolean;
}

function parseOpenAiChat(payload: JsonObject, preserveSystem: boolean): ParsedConversation {
  const messages = asObjectArray(payload.messages) ?? [];
  const systemItems: JsonObject[] = [];
  const units: AtomicUnit[] = [];

  let i = 0;
  while (i < messages.length) {
    const msg = messages[i]!;
    if (
      preserveSystem &&
      (msg.role === "system" || msg.role === "developer")
    ) {
      systemItems.push(msg);
      i += 1;
      continue;
    }

    if (msg.role === "assistant") {
      const pendingIds = new Set(extractOpenAiToolCallIds(msg));
      if (pendingIds.size > 0) {
        const items: JsonObject[] = [msg];
        let j = i + 1;
        while (j < messages.length && messages[j]!.role === "tool") {
          const toolMsg = messages[j]!;
          items.push(toolMsg);
          if (typeof toolMsg.tool_call_id === "string") {
            pendingIds.delete(toolMsg.tool_call_id);
          }
          j += 1;
          if (pendingIds.size === 0) {
            break;
          }
        }
        units.push({ items, hasToolInteraction: true });
        i = j;
        continue;
      }
    }

    units.push({ items: [msg], hasToolInteraction: msg.role === "tool" });
    i += 1;
  }

  return { systemItems, units, extraWrapper: {} };
}

function parseOpenAiResponses(payload: JsonObject, preserveSystem: boolean): ParsedConversation {
  if (typeof payload.input === "string") {
    return {
      systemItems: [],
      units: [{ items: [{ role: "user", content: payload.input }], hasToolInteraction: false }],
      extraWrapper: {},
      isRawResponsesString: true,
    };
  }
  const input = asObjectArray(payload.input) ?? [];
  const systemItems: JsonObject[] = [];
  const nonSystem: JsonObject[] = [];
  for (const item of input) {
    if (
      preserveSystem &&
      (item.role === "system" || item.role === "developer")
    ) {
      systemItems.push(item);
    } else {
      nonSystem.push(item);
    }
  }

  // Group Responses API items via connected [minIdx, maxIdx] call_id spans so
  // interleaved reasoning items, parallel calls, and out-of-order outputs stay atomic.
  const spans = new Map<string, { start: number; end: number }>();
  for (let idx = 0; idx < nonSystem.length; idx++) {
    const item = nonSystem[idx]!;
    if (!isResponsesCallItem(item) && !isResponsesOutputItem(item)) {
      continue;
    }
    const callId = getResponsesCallId(item);
    if (!callId) {
      continue;
    }
    const existing = spans.get(callId);
    if (existing) {
      if (idx < existing.start) existing.start = idx;
      if (idx > existing.end) existing.end = idx;
    } else {
      spans.set(callId, { start: idx, end: idx });
    }
  }

  const sortedSpans = [...spans.values()].sort(
    (a, b) => a.start - b.start || a.end - b.end,
  );
  const mergedSpans: Array<{ start: number; end: number }> = [];
  for (const span of sortedSpans) {
    const last = mergedSpans[mergedSpans.length - 1];
    if (last && span.start <= last.end) {
      if (span.end > last.end) {
        last.end = span.end;
      }
    } else {
      mergedSpans.push({ start: span.start, end: span.end });
    }
  }

  const units: AtomicUnit[] = [];
  let cursor = 0;
  for (const span of mergedSpans) {
    while (cursor < span.start) {
      const single = nonSystem[cursor]!;
      units.push({
        items: [single],
        hasToolInteraction:
          isResponsesCallItem(single) || isResponsesOutputItem(single),
      });
      cursor += 1;
    }
    units.push({
      items: nonSystem.slice(span.start, span.end + 1),
      hasToolInteraction: true,
    });
    cursor = span.end + 1;
  }
  while (cursor < nonSystem.length) {
    const single = nonSystem[cursor]!;
    units.push({
      items: [single],
      hasToolInteraction:
        isResponsesCallItem(single) || isResponsesOutputItem(single),
    });
    cursor += 1;
  }

  return { systemItems, units, extraWrapper: {} };
}

function parseAnthropicMessages(payload: JsonObject): ParsedConversation {
  const messages = asObjectArray(payload.messages) ?? [];
  const units: AtomicUnit[] = [];

  let i = 0;
  while (i < messages.length) {
    const msg = messages[i]!;
    if (msg.role === "assistant") {
      const toolUseIds = new Set(extractAnthropicToolIds(msg, "tool_use"));
      if (toolUseIds.size > 0) {
        const items: JsonObject[] = [msg];
        const next = messages[i + 1];
        if (next && next.role === "user") {
          const resultIds = extractAnthropicToolIds(next, "tool_result");
          if (resultIds.some((id) => toolUseIds.has(id))) {
            items.push(next);
            units.push({ items, hasToolInteraction: true });
            i += 2;
            continue;
          }
        }
        units.push({ items, hasToolInteraction: true });
        i += 1;
        continue;
      }
    }

    const hasToolResult =
      msg.role === "user" && extractAnthropicToolIds(msg, "tool_result").length > 0;
    units.push({ items: [msg], hasToolInteraction: hasToolResult });
    i += 1;
  }

  return { systemItems: [], units, extraWrapper: {} };
}

function parseConversation(
  protocol: Protocol,
  payload: JsonObject,
  preserveSystem: boolean,
): ParsedConversation {
  if (protocol === "openai_chat") {
    return parseOpenAiChat(payload, preserveSystem);
  }
  if (protocol === "openai_responses") {
    return parseOpenAiResponses(payload, preserveSystem);
  }
  return parseAnthropicMessages(payload);
}

function toAnthropicContentBlocks(content: unknown): JsonObject[] {
  if (typeof content === "string") {
    return [{ type: "text", text: content }];
  }
  if (Array.isArray(content)) {
    return content.map((block) =>
      typeof block === "string"
        ? { type: "text", text: block }
        : isRecord(block)
          ? block
          : { type: "text", text: JSON.stringify(block) },
    );
  }
  if (content === undefined || content === null) {
    return [];
  }
  return [{ type: "text", text: JSON.stringify(content) }];
}

function mergeAnthropicMessages(prev: JsonObject, next: JsonObject): JsonObject {
  return {
    ...prev,
    content: [
      ...toAnthropicContentBlocks(prev.content),
      ...toAnthropicContentBlocks(next.content),
    ],
  };
}

function advancePastLeadingAssistant(
  units: AtomicUnit[],
  startIdx: number,
): number {
  let idx = startIdx;
  while (idx < units.length && units[idx]!.items[0]?.role === "assistant") {
    idx += 1;
  }
  return idx;
}

/**
 * Ensures compacted anthropic_messages start with role 'user', strictly alternate
 * user/assistant (merging adjacent same-role messages as content blocks), and keep
 * tool_use/tool_result pairs intact and atomic.
 */
function normalizeAnthropicUnits(units: AtomicUnit[]): AtomicUnit[] {
  const flat = flattenUnits(units);
  if (flat.length === 0) {
    return [];
  }

  const merged: JsonObject[] = [];
  for (const msg of flat) {
    const prev = merged[merged.length - 1];
    if (
      prev &&
      (msg.role === "user" || msg.role === "assistant") &&
      prev.role === msg.role
    ) {
      merged[merged.length - 1] = mergeAnthropicMessages(prev, msg);
    } else {
      merged.push(msg);
    }
  }

  if (merged[0]!.role !== "user") {
    merged.unshift({
      role: "user",
      content: [{ type: "text", text: SYNTHETIC_ANTHROPIC_USER_TEXT }],
    });
  }

  return parseAnthropicMessages({ messages: merged }).units;
}

function flattenUnits(units: AtomicUnit[]): JsonObject[] {
  const out: JsonObject[] = [];
  for (const u of units) {
    for (const item of u.items) {
      out.push(item);
    }
  }
  return out;
}

function makeSummaryItems(
  protocol: Protocol,
  summaryText: string,
  prevUnit: AtomicUnit | undefined,
  nextUnit: AtomicUnit | undefined,
): JsonObject[] {
  const formatted = summaryText.startsWith(SUMMARY_PREFIX)
    ? summaryText
    : `${SUMMARY_PREFIX}\n${summaryText}`;

  if (protocol === "openai_chat") {
    return [{ role: "user", content: formatted }];
  }

  if (protocol === "openai_responses") {
    return [
      {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: formatted }],
      },
    ];
  }

  // anthropic_messages: keep system prompt immutable for cache hits, and maintain
  // valid user/assistant alternation around the synthetic summary turn.
  const prevRole = prevUnit?.items[prevUnit.items.length - 1]?.role;
  const nextRole = nextUnit?.items[0]?.role;
  const out: JsonObject[] = [];

  if (prevRole === "user") {
    out.push({
      role: "assistant",
      content: [{ type: "text", text: "Acknowledged. Summarizing prior context." }],
    });
  }
  out.push({
    role: "user",
    content: [{ type: "text", text: formatted }],
  });
  if (nextRole === "user") {
    out.push({
      role: "assistant",
      content: [
        {
          type: "text",
          text: "Understood. Continuing from the compacted context summary.",
        },
      ],
    });
  }
  return out;
}

function rebuildPayload(
  protocol: Protocol,
  basePayload: JsonObject,
  systemItems: JsonObject[],
  units: AtomicUnit[],
): JsonObject {
  const next = structuredClone(basePayload);
  const items = flattenUnits(units);

  if (protocol === "openai_chat") {
    next.messages = [...systemItems, ...items];
  } else if (protocol === "openai_responses") {
    next.input = [...systemItems, ...items];
  } else {
    next.messages = items;
  }
  return next;
}

function truncateText(text: string, maxChars: number): { text: string; changed: boolean } {
  if (text.length <= maxChars) {
    return { text, changed: false };
  }
  const headLen = Math.min(TRUNCATE_HEAD_CHARS, Math.floor(maxChars * 0.6));
  const tailLen = Math.min(TRUNCATE_TAIL_CHARS, Math.max(0, maxChars - headLen - 48));
  const omitted = text.length - headLen - tailLen;
  if (omitted <= 0) {
    return { text, changed: false };
  }
  const head = text.slice(0, headLen);
  const tail = tailLen > 0 ? text.slice(text.length - tailLen) : "";
  const condensed = tail
    ? `${head}\n... [truncated ${omitted} chars by turn-guard] ...\n${tail}`
    : `${head}\n... [truncated ${omitted} chars by turn-guard] ...`;
  return { text: condensed, changed: condensed.length < text.length };
}

function pruneToolOutputsInUnits(
  protocol: Protocol,
  units: AtomicUnit[],
  startIdx: number,
  endIdx: number,
  maxChars: number,
): number {
  let prunedCount = 0;

  for (let u = startIdx; u < endIdx; u++) {
    const unit = units[u];
    if (!unit) {
      continue;
    }
    for (const item of unit.items) {
      if (protocol === "openai_chat" && item.role === "tool") {
        if (typeof item.content === "string") {
          const res = truncateText(item.content, maxChars);
          if (res.changed) {
            item.content = res.text;
            prunedCount += 1;
          }
        } else if (Array.isArray(item.content)) {
          const serialized = textFromContent(item.content);
          const res = truncateText(serialized, maxChars);
          if (res.changed) {
            item.content = res.text;
            prunedCount += 1;
          }
        }
      } else if (
        protocol === "openai_responses" &&
        isResponsesOutputItem(item)
      ) {
        if (typeof item.output === "string") {
          const res = truncateText(item.output, maxChars);
          if (res.changed) {
            item.output = res.text;
            prunedCount += 1;
          }
        } else if (item.output !== undefined) {
          const serialized = JSON.stringify(item.output);
          const res = truncateText(serialized, maxChars);
          if (res.changed) {
            item.output = res.text;
            prunedCount += 1;
          }
        }
      } else if (
        protocol === "anthropic_messages" &&
        item.role === "user" &&
        Array.isArray(item.content)
      ) {
        for (const block of item.content) {
          if (!isRecord(block) || block.type !== "tool_result") {
            continue;
          }
          if (typeof block.content === "string") {
            const res = truncateText(block.content, maxChars);
            if (res.changed) {
              block.content = res.text;
              prunedCount += 1;
            }
          } else if (Array.isArray(block.content)) {
            const serialized = textFromContent(block.content);
            const res = truncateText(serialized, maxChars);
            if (res.changed) {
              block.content = [{ type: "text", text: res.text }];
              prunedCount += 1;
            }
          }
        }
      }
    }
  }

  return prunedCount;
}

/**
 * Computes the anchor-step-aligned compaction cut index so the compacted prefix
 * remains byte-stable across consecutive turns until the next anchor boundary.
 */
export function computeAnchorBoundary(
  headCount: number,
  tailCount: number,
  totalUnits: number,
  anchorStepTurns: number,
): number {
  const safeHead = Math.min(Math.max(0, headCount), totalUnits);
  const rawCut = Math.max(safeHead, totalUnits - Math.max(0, tailCount));
  const middleCount = rawCut - safeHead;
  if (middleCount <= 0) {
    return safeHead;
  }
  const step = Math.max(1, anchorStepTurns);
  const alignedMiddle = Math.floor(middleCount / step) * step;
  if (alignedMiddle === 0) {
    return rawCut;
  }
  return safeHead + alignedMiddle;
}

const FILE_PATH_RE =
  /(?:^|[\s"'`(])((?:apps|packages|src|docs|tests|config|scripts)\/[A-Za-z0-9._\-/]+\.[A-Za-z0-9]+)/g;

function renderUnitsForSummary(units: AtomicUnit[]): string {
  const lines: string[] = [];
  for (let i = 0; i < units.length; i++) {
    const unit = units[i]!;
    for (const item of unit.items) {
      const role =
        typeof item.role === "string"
          ? item.role
          : typeof item.type === "string"
            ? item.type
            : "item";
      const content =
        item.content !== undefined
          ? textFromContent(item.content)
          : typeof item.output === "string"
            ? item.output
            : typeof item.arguments === "string"
              ? `${String(item.name ?? "tool")}(${item.arguments})`
              : JSON.stringify(item);
      const compact = content.replace(/\s+/g, " ").trim().slice(0, 240);
      lines.push(`[${i + 1}] ${role}: ${compact}`);
    }
  }
  return lines.join("\n");
}

function buildDeterministicHandoffSummary(units: AtomicUnit[]): string {
  const instructions: string[] = [];
  const files = new Set<string>();
  const decisions: string[] = [];
  const openItems: string[] = [];
  let toolCallCount = 0;

  for (const unit of units) {
    for (const item of unit.items) {
      const rawText =
        item.content !== undefined
          ? textFromContent(item.content)
          : typeof item.output === "string"
            ? item.output
            : "";

      let m: RegExpExecArray | null;
      FILE_PATH_RE.lastIndex = 0;
      while ((m = FILE_PATH_RE.exec(rawText)) !== null) {
        if (m[1]) {
          files.add(m[1]);
        }
      }

      if (item.role === "user" && rawText.trim().length > 0) {
        const snippet = rawText.replace(/\s+/g, " ").trim().slice(0, 140);
        if (instructions.length < 5 && !instructions.includes(snippet)) {
          instructions.push(snippet);
        }
      }

      if (item.role === "assistant") {
        if (Array.isArray(item.tool_calls)) {
          toolCallCount += item.tool_calls.length;
        } else if (Array.isArray(item.content)) {
          toolCallCount += item.content.filter(
            (b) => isRecord(b) && b.type === "tool_use",
          ).length;
        }
        const trimmed = rawText.replace(/\s+/g, " ").trim();
        if (trimmed.length > 0 && decisions.length < 4) {
          if (/\b(decided|choose|chose|using|updated|implemented|created|fixed|kept)\b/i.test(trimmed)) {
            decisions.push(trimmed.slice(0, 140));
          }
        }
      }

      if (isResponsesCallItem(item)) {
        toolCallCount += 1;
      }

      if (/\b(TODO|FIXME|pending|remaining|next step|follow[- ]up|blocked)\b/i.test(rawText)) {
        const snippet = rawText.replace(/\s+/g, " ").trim().slice(0, 140);
        if (openItems.length < 4 && !openItems.includes(snippet)) {
          openItems.push(snippet);
        }
      }
    }
  }

  const sections: string[] = [
    `${SUMMARY_PREFIX} Compacted ${units.length} atomic turns (${toolCallCount} tool calls).`,
  ];
  if (instructions.length > 0) {
    sections.push(`Key user instructions:\n${instructions.map((s) => `- ${s}`).join("\n")}`);
  }
  if (files.size > 0) {
    sections.push(`Referenced/modified files: ${[...files].slice(0, 12).join(", ")}`);
  }
  if (decisions.length > 0) {
    sections.push(`Decisions:\n${decisions.map((s) => `- ${s}`).join("\n")}`);
  }
  if (openItems.length > 0) {
    sections.push(`Open items:\n${openItems.map((s) => `- ${s}`).join("\n")}`);
  }
  return sections.join("\n");
}

export function createHttpSummarizer(config: {
  baseUrl: string;
  apiKey: string;
  timeoutMs?: number;
}): SummarizerFn {
  const cleanBase = config.baseUrl.replace(/\/+$/, "").replace(/\/v1$/i, "");
  const timeoutMs = config.timeoutMs ?? DEFAULT_SUMMARIZER_TIMEOUT_MS;

  return async (input) => {
    const response = await fetch(`${cleanBase}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${config.apiKey}`,
      },
      body: JSON.stringify({
        model: input.model,
        temperature: 0,
        max_tokens: input.maxOutputTokens ?? 512,
        messages: [
          {
            role: "system",
            content:
              "Summarize the following earlier conversation turns into a concise structured handoff note preserving: (1) key user instructions, (2) modified/referenced files, (3) decisions made, and (4) open items.",
          },
          { role: "user", content: input.text },
        ],
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (!response.ok) {
      throw new TurnGuardCompactError(
        502,
        "SUMMARIZER_HTTP_ERROR",
        `Summarizer upstream returned HTTP ${response.status}`,
      );
    }

    const json = (await response.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    const content = json.choices?.[0]?.message?.content?.trim();
    if (!content) {
      throw new TurnGuardCompactError(
        502,
        "SUMMARIZER_EMPTY_RESPONSE",
        "Summarizer upstream returned empty summary content",
      );
    }
    return content;
  };
}

function toCanonicalStrategy(strategy: EngineStrategy): TurnGuardStrategy {
  switch (strategy) {
    case "sliding_window":
    case "head_tail":
    case "summarize_stub":
      return strategy;
    case "tool_output_pruning":
      return "head_tail";
    case "llm_summarization":
    case "hybrid":
      return "summarize_stub";
  }
}

async function resolveSummaryText(
  protocol: Protocol,
  droppedUnits: AtomicUnit[],
  options: CompactOptions,
  requireSummarizer: boolean,
  warnings: string[],
): Promise<string> {
  const summarizer =
    options.summarizer ??
    (options.summarizerBaseUrl && options.summarizerApiKey
      ? createHttpSummarizer({
          baseUrl: options.summarizerBaseUrl,
          apiKey: options.summarizerApiKey,
          timeoutMs: options.summarizerTimeoutMs,
        })
      : undefined);

  if (!summarizer) {
    if (requireSummarizer) {
      throw new TurnGuardCompactError(
        502,
        "SUMMARIZER_UNAVAILABLE",
        "LLM summarization requested but no summarizer or SUMMARIZER_BASE_URL/SUMMARIZER_API_KEY configured",
      );
    }
    warnings.push("No summarizer configured; used deterministic handoff summary");
    return buildDeterministicHandoffSummary(droppedUnits);
  }

  try {
    const summary = await summarizer({
      protocol,
      model: options.summaryModel ?? DEFAULT_SUMMARY_MODEL,
      text: renderUnitsForSummary(droppedUnits),
      maxOutputTokens: 512,
    });
    if (!summary || summary.trim().length === 0) {
      throw new TurnGuardCompactError(
        502,
        "SUMMARIZER_EMPTY_RESPONSE",
        "Summarizer returned empty text",
      );
    }
    return summary.trim();
  } catch (err) {
    if (err instanceof TurnGuardCompactError) {
      throw err;
    }
    throw new TurnGuardCompactError(
      502,
      "SUMMARIZER_FAILED",
      err instanceof Error ? err.message : "Summarizer call failed",
    );
  }
}

/**
 * Pure Turn-Guard auto-compaction engine.
 * Guarantees zero mutation of caller's input payload and strict tool-call pair integrity.
 */
export async function compactConversation(
  protocol: Protocol,
  policy: TurnGuardPolicy,
  inputPayload: Record<string, unknown>,
  options: CompactOptions = {},
): Promise<CompactEngineResult> {
  const payload = structuredClone(inputPayload);
  const warnings: string[] = [];
  const preserveSystem = policy.preserve_system_messages;
  const parsed = parseConversation(protocol, payload, preserveSystem);

  const atomicUnitCount = parsed.units.length;
  const rawNonSystemCount = flattenUnits(parsed.units).length;
  const turnsBefore = atomicUnitCount;
  const estimatedTokensBefore = estimateTokens(protocol, payload);

  const makeNoop = (anchorBoundary = 0): CompactEngineResult => ({
    protocol,
    payload,
    compacted: false,
    strategy_used: "none",
    engine_strategy_used: "none",
    turns_before: turnsBefore,
    turns_after: turnsBefore,
    estimated_tokens_before: estimatedTokensBefore,
    estimated_tokens_after: estimatedTokensBefore,
    anchor_boundary: anchorBoundary,
    warnings,
  });

  if (!policy.enabled) {
    return makeNoop(0);
  }

  if (parsed.isRawResponsesString) {
    warnings.push("openai_responses string input has 1 turn and cannot be compacted");
    return makeNoop(0);
  }

  const exceedsTurns =
    atomicUnitCount > policy.max_turns || rawNonSystemCount > policy.max_turns;
  const exceedsTokens = estimatedTokensBefore > policy.max_input_tokens;
  if (!exceedsTurns && !exceedsTokens) {
    return makeNoop(0);
  }

  const strategy: EngineStrategy = options.strategyOverride ?? policy.strategy;
  const anchorStepTurns = Math.max(
    1,
    options.anchorStepTurns ?? DEFAULT_ANCHOR_STEP_TURNS,
  );
  const maxToolOutputChars = Math.max(
    64,
    options.maxToolOutputChars ?? DEFAULT_MAX_TOOL_OUTPUT_CHARS,
  );

  const workingUnits = parsed.units;
  let anchorBoundary = 0;
  let compacted = false;

  const finalizeUnits = (candidateUnits: AtomicUnit[]): AtomicUnit[] =>
    protocol === "anthropic_messages"
      ? normalizeAnthropicUnits(candidateUnits)
      : candidateUnits;

  const adjustAnthropicStart = (boundary: number): number => {
    if (protocol !== "anthropic_messages") {
      return boundary;
    }
    const advanced = advancePastLeadingAssistant(workingUnits, boundary);
    return advanced < workingUnits.length ? advanced : boundary;
  };

  const buildHeadTailCandidate = (
    headCount: number,
    cut: number,
    summaryText: string,
  ): AtomicUnit[] => {
    const head = workingUnits.slice(0, headCount);
    const tail = workingUnits.slice(cut);
    const summaryUnit: AtomicUnit = {
      items: makeSummaryItems(
        protocol,
        summaryText,
        head[head.length - 1],
        tail[0],
      ),
      hasToolInteraction: false,
    };
    return finalizeUnits([...head, summaryUnit, ...tail]);
  };

  const tightenHeadTailBoundary = (
    headCount: number,
    initialBoundary: number,
  ): number => {
    let cut = initialBoundary;
    while (cut < workingUnits.length - 1) {
      if (cut > headCount) {
        const candidateRaw = flattenUnits(
          buildHeadTailCandidate(headCount, cut, SUMMARY_PREFIX),
        ).length;
        if (candidateRaw <= policy.max_turns) {
          break;
        }
      } else if (rawNonSystemCount <= policy.max_turns) {
        break;
      }
      cut += 1;
    }
    return cut;
  };

  const ensureValid = (candidate: JsonObject) => {
    if (!policy.preserve_tool_pairs) {
      return;
    }
    const report = validateToolCallIntegrity(protocol, candidate);
    if (!report.valid) {
      throw new TurnGuardCompactError(
        422,
        "TOOL_PAIR_INTEGRITY_VIOLATION",
        `Compaction violated tool-call integrity: ${report.errors.join("; ")}`,
      );
    }
  };

  if (strategy === "sliding_window") {
    anchorBoundary = computeAnchorBoundary(
      0,
      policy.keep_tail_turns,
      workingUnits.length,
      anchorStepTurns,
    );
    anchorBoundary = adjustAnthropicStart(anchorBoundary);

    while (
      anchorBoundary < workingUnits.length - 1 &&
      (anchorBoundary === 0
        ? rawNonSystemCount > policy.max_turns
        : flattenUnits(finalizeUnits(workingUnits.slice(anchorBoundary)))
            .length > policy.max_turns)
    ) {
      anchorBoundary = adjustAnthropicStart(anchorBoundary + 1);
    }

    if (anchorBoundary > 0) {
      const kept = finalizeUnits(workingUnits.slice(anchorBoundary));
      const nextPayload = rebuildPayload(
        protocol,
        payload,
        parsed.systemItems,
        kept,
      );
      ensureValid(nextPayload);
      return {
        protocol,
        payload: nextPayload,
        compacted: true,
        strategy_used: "sliding_window",
        engine_strategy_used: "sliding_window",
        turns_before: turnsBefore,
        turns_after: kept.length,
        estimated_tokens_before: estimatedTokensBefore,
        estimated_tokens_after: estimateTokens(protocol, nextPayload),
        anchor_boundary: anchorBoundary,
        warnings,
      };
    }
    warnings.push("No turns eligible for sliding_window compaction");
    return makeNoop(0);
  }

  if (strategy === "tool_output_pruning") {
    const headCount = Math.min(policy.keep_head_turns, workingUnits.length);
    anchorBoundary = computeAnchorBoundary(
      headCount,
      policy.keep_tail_turns,
      workingUnits.length,
      anchorStepTurns,
    );
    const prunedCount = pruneToolOutputsInUnits(
      protocol,
      workingUnits,
      headCount,
      anchorBoundary,
      maxToolOutputChars,
    );
    if (prunedCount === 0) {
      warnings.push("No oversized tool outputs found in compactable window");
      return makeNoop(anchorBoundary);
    }
    const finalizedPruned = finalizeUnits(workingUnits);
    const nextPayload = rebuildPayload(
      protocol,
      payload,
      parsed.systemItems,
      finalizedPruned,
    );
    ensureValid(nextPayload);
    return {
      protocol,
      payload: nextPayload,
      compacted: true,
      strategy_used: toCanonicalStrategy(strategy),
      engine_strategy_used: "tool_output_pruning",
      turns_before: turnsBefore,
      turns_after: finalizedPruned.length,
      estimated_tokens_before: estimatedTokensBefore,
      estimated_tokens_after: estimateTokens(protocol, nextPayload),
      anchor_boundary: anchorBoundary,
      warnings,
    };
  }

  if (strategy === "head_tail") {
    const headCount = Math.min(policy.keep_head_turns, workingUnits.length);
    anchorBoundary = tightenHeadTailBoundary(
      headCount,
      computeAnchorBoundary(
        headCount,
        policy.keep_tail_turns,
        workingUnits.length,
        anchorStepTurns,
      ),
    );
    if (anchorBoundary <= headCount) {
      warnings.push("No middle turns eligible for head_tail compaction");
      return makeNoop(anchorBoundary);
    }
    const middle = workingUnits.slice(headCount, anchorBoundary);
    const markerText = `${SUMMARY_PREFIX} Dropped ${middle.length} older atomic turns to stay within Turn-Guard budget.`;
    const nextUnits = buildHeadTailCandidate(
      headCount,
      anchorBoundary,
      markerText,
    );
    const nextPayload = rebuildPayload(
      protocol,
      payload,
      parsed.systemItems,
      nextUnits,
    );
    ensureValid(nextPayload);
    return {
      protocol,
      payload: nextPayload,
      compacted: true,
      strategy_used: "head_tail",
      engine_strategy_used: "head_tail",
      turns_before: turnsBefore,
      turns_after: nextUnits.length,
      estimated_tokens_before: estimatedTokensBefore,
      estimated_tokens_after: estimateTokens(protocol, nextPayload),
      anchor_boundary: anchorBoundary,
      warnings,
    };
  }

  // hybrid: prune bulky tool outputs first; only summarize if still over threshold.
  if (strategy === "hybrid") {
    const headCount = Math.min(policy.keep_head_turns, workingUnits.length);
    anchorBoundary = computeAnchorBoundary(
      headCount,
      policy.keep_tail_turns,
      workingUnits.length,
      anchorStepTurns,
    );
    const prunedCount = pruneToolOutputsInUnits(
      protocol,
      workingUnits,
      headCount,
      anchorBoundary,
      maxToolOutputChars,
    );
    if (prunedCount > 0) {
      compacted = true;
      const finalizedPruned = finalizeUnits(workingUnits);
      const prunedPayload = rebuildPayload(
        protocol,
        payload,
        parsed.systemItems,
        finalizedPruned,
      );
      const tokensAfterPrune = estimateTokens(protocol, prunedPayload);
      const rawAfterPrune = flattenUnits(finalizedPruned).length;
      if (
        finalizedPruned.length <= policy.max_turns &&
        rawAfterPrune <= policy.max_turns &&
        tokensAfterPrune <= policy.max_input_tokens
      ) {
        ensureValid(prunedPayload);
        return {
          protocol,
          payload: prunedPayload,
          compacted: true,
          strategy_used: toCanonicalStrategy("tool_output_pruning"),
          engine_strategy_used: "hybrid",
          turns_before: turnsBefore,
          turns_after: finalizedPruned.length,
          estimated_tokens_before: estimatedTokensBefore,
          estimated_tokens_after: tokensAfterPrune,
          anchor_boundary: anchorBoundary,
          warnings,
        };
      }
    }
  }

  // llm_summarization, summarize_stub, or hybrid escalation
  const headCount = Math.min(policy.keep_head_turns, workingUnits.length);
  anchorBoundary = tightenHeadTailBoundary(
    headCount,
    computeAnchorBoundary(
      headCount,
      policy.keep_tail_turns,
      workingUnits.length,
      anchorStepTurns,
    ),
  );
  if (anchorBoundary <= headCount) {
    if (compacted) {
      const finalizedPruned = finalizeUnits(workingUnits);
      const prunedPayload = rebuildPayload(
        protocol,
        payload,
        parsed.systemItems,
        finalizedPruned,
      );
      ensureValid(prunedPayload);
      return {
        protocol,
        payload: prunedPayload,
        compacted: true,
        strategy_used: toCanonicalStrategy(strategy),
        engine_strategy_used: strategy,
        turns_before: turnsBefore,
        turns_after: finalizedPruned.length,
        estimated_tokens_before: estimatedTokensBefore,
        estimated_tokens_after: estimateTokens(protocol, prunedPayload),
        anchor_boundary: anchorBoundary,
        warnings,
      };
    }
    warnings.push("No middle turns eligible for summarization");
    return makeNoop(anchorBoundary);
  }

  const middle = workingUnits.slice(headCount, anchorBoundary);
  const summaryText = await resolveSummaryText(
    protocol,
    middle,
    options,
    strategy === "llm_summarization",
    warnings,
  );
  const nextUnits = buildHeadTailCandidate(
    headCount,
    anchorBoundary,
    summaryText,
  );
  const nextPayload = rebuildPayload(
    protocol,
    payload,
    parsed.systemItems,
    nextUnits,
  );
  ensureValid(nextPayload);

  return {
    protocol,
    payload: nextPayload,
    compacted: true,
    strategy_used: toCanonicalStrategy(strategy),
    engine_strategy_used: strategy,
    turns_before: turnsBefore,
    turns_after: nextUnits.length,
    estimated_tokens_before: estimatedTokensBefore,
    estimated_tokens_after: estimateTokens(protocol, nextPayload),
    anchor_boundary: anchorBoundary,
    warnings,
  };
}
