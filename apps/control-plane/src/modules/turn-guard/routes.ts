import { timingSafeEqual } from "node:crypto";
import { Elysia } from "elysia";
import {
  TurnGuardCompactRequestSchema,
  type TurnGuardCompactResponse,
} from "@gateway/shared-types";
import {
  compactConversation,
  estimateTokens,
  TurnGuardCompactError,
  type EngineStrategy,
  type OnFailureMode,
  type SummarizerFn,
} from "./engine";

export interface TurnGuardRouteDeps {
  internalSecret: string;
  summarizer?: SummarizerFn;
  onFailure?: OnFailureMode;
  anchorStepTurns?: number;
  summaryModel?: string;
  summarizerBaseUrl?: string;
  summarizerApiKey?: string;
  summarizerTimeoutMs?: number;
  maxToolOutputChars?: number;
}

const VALID_ENGINE_STRATEGIES = new Set<EngineStrategy>([
  "sliding_window",
  "head_tail",
  "summarize_stub",
  "tool_output_pruning",
  "llm_summarization",
  "hybrid",
]);

function constantTimeTokenMatch(
  provided: string | undefined,
  expected: string,
): boolean {
  if (!provided || !expected) {
    return false;
  }
  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) {
    return false;
  }
  return timingSafeEqual(a, b);
}

function parseOnFailure(
  headerValue: string | undefined,
  fallback: OnFailureMode | undefined,
): OnFailureMode {
  const raw = (headerValue ?? fallback ?? process.env.TURN_GUARD_ON_FAILURE ?? "passthrough")
    .trim()
    .toLowerCase();
  return raw === "reject" ? "reject" : "passthrough";
}

function parseAnchorStep(
  headerValue: string | undefined,
  fallback: number | undefined,
): number | undefined {
  if (headerValue) {
    const n = Number.parseInt(headerValue, 10);
    if (Number.isFinite(n) && n >= 1) {
      return n;
    }
  }
  if (fallback !== undefined && Number.isFinite(fallback) && fallback >= 1) {
    return Math.floor(fallback);
  }
  const envVal = process.env.TURN_GUARD_ANCHOR_STEP_TURNS;
  if (envVal) {
    const n = Number.parseInt(envVal, 10);
    if (Number.isFinite(n) && n >= 1) {
      return n;
    }
  }
  return undefined;
}

function parseStrategyOverride(
  headerValue: string | undefined,
): EngineStrategy | undefined {
  if (!headerValue) {
    return undefined;
  }
  const normalized = headerValue.trim() as EngineStrategy;
  return VALID_ENGINE_STRATEGIES.has(normalized) ? normalized : undefined;
}

function countRawTurns(
  protocol: "openai_chat" | "openai_responses" | "anthropic_messages",
  payload: Record<string, unknown>,
): number {
  if (protocol === "openai_responses") {
    if (typeof payload.input === "string") {
      return 1;
    }
    return Array.isArray(payload.input) ? payload.input.length : 0;
  }
  return Array.isArray(payload.messages) ? payload.messages.length : 0;
}

/**
 * Internal Turn-Guard Elysia plugin.
 * Contract: POST /internal/turn-guard/compact guarded by X-Internal-Token.
 * Intentionally omits explicit `: Elysia` return annotation for Elysia 1.2 composition.
 */
export function createTurnGuardRoutes(deps: TurnGuardRouteDeps) {
  return new Elysia({ name: "turn-guard-internal" }).post(
    "/internal/turn-guard/compact",
    async ({ body, headers, set }) => {
      if (
        !constantTimeTokenMatch(
          headers["x-internal-token"],
          deps.internalSecret,
        )
      ) {
        set.status = 401;
        return {
          error: { code: "UNAUTHORIZED", message: "Invalid X-Internal-Token" },
          request_id: crypto.randomUUID(),
        };
      }

      const parsed = TurnGuardCompactRequestSchema.safeParse(body);
      if (!parsed.success) {
        set.status = 400;
        return {
          error: {
            code: "VALIDATION_ERROR",
            message: "Invalid turn-guard compact request",
            details: { issues: parsed.error.issues },
          },
          request_id: crypto.randomUUID(),
        };
      }

      const onFailure = parseOnFailure(
        headers["x-turn-guard-on-failure"],
        deps.onFailure,
      );
      const anchorStepTurns = parseAnchorStep(
        headers["x-turn-guard-anchor-step"],
        deps.anchorStepTurns,
      );
      const strategyOverride = parseStrategyOverride(
        headers["x-turn-guard-strategy"],
      );

      const originalClone = structuredClone(parsed.data.payload);

      try {
        const result = await compactConversation(
          parsed.data.protocol,
          parsed.data.policy,
          parsed.data.payload,
          {
            summarizer: deps.summarizer,
            onFailure,
            anchorStepTurns,
            summaryModel:
              deps.summaryModel ?? process.env.SUMMARIZER_MODEL ?? undefined,
            summarizerBaseUrl:
              deps.summarizerBaseUrl ??
              process.env.SUMMARIZER_BASE_URL ??
              undefined,
            summarizerApiKey:
              deps.summarizerApiKey ??
              process.env.SUMMARIZER_API_KEY ??
              undefined,
            summarizerTimeoutMs: deps.summarizerTimeoutMs,
            maxToolOutputChars: deps.maxToolOutputChars,
            strategyOverride,
          },
        );

        const response: TurnGuardCompactResponse = {
          protocol: result.protocol,
          payload: result.payload,
          compacted: result.compacted,
          strategy_used: result.strategy_used,
          turns_before: result.turns_before,
          turns_after: result.turns_after,
          estimated_tokens_before: result.estimated_tokens_before,
          estimated_tokens_after: result.estimated_tokens_after,
          warnings: result.warnings,
        };
        return response;
      } catch (err) {
        const message =
          err instanceof Error ? err.message : "Turn-Guard compaction failed";
        const code =
          err instanceof TurnGuardCompactError
            ? err.code
            : "COMPACTION_FAILED";
        const statusCode =
          err instanceof TurnGuardCompactError ? err.statusCode : 502;

        if (onFailure === "reject") {
          set.status = statusCode;
          return {
            error: {
              code,
              message,
            },
            request_id: crypto.randomUUID(),
          };
        }

        const turns = countRawTurns(parsed.data.protocol, originalClone);
        const tokens = estimateTokens(parsed.data.protocol, originalClone);
        const fallbackResponse: TurnGuardCompactResponse = {
          protocol: parsed.data.protocol,
          payload: originalClone,
          compacted: false,
          strategy_used: "none",
          turns_before: turns,
          turns_after: turns,
          estimated_tokens_before: tokens,
          estimated_tokens_after: tokens,
          warnings: [`turn-guard passthrough after ${code}: ${message}`],
        };
        return fallbackResponse;
      }
    },
  );
}
