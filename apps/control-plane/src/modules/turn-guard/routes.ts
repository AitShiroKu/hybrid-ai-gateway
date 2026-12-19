import { timingSafeEqual } from "node:crypto";
import { Elysia } from "elysia";
import {
  TurnGuardCompactRequestSchema,
  type TurnGuardCompactResponse,
} from "@gateway/shared-types";

function constantTimeTokenMatch(provided: string | undefined, expected: string): boolean {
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

/**
 * Internal Turn-Guard Elysia plugin boundary (implemented in Wave 2).
 * Contract: POST /internal/turn-guard/compact guarded by X-Internal-Token.
 */
export function createTurnGuardRoutes(deps: { internalSecret: string }) {
  return new Elysia({ name: "turn-guard-internal" }).post(
    "/internal/turn-guard/compact",
    ({ body, headers, set }) => {
      if (!constantTimeTokenMatch(headers["x-internal-token"], deps.internalSecret)) {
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

      const response: TurnGuardCompactResponse = {
        protocol: parsed.data.protocol,
        payload: parsed.data.payload,
        compacted: false,
        strategy_used: "none",
        turns_before: 0,
        turns_after: 0,
        estimated_tokens_before: 0,
        estimated_tokens_after: 0,
        warnings: ["turn-guard stub: full compaction implemented in Wave 2"],
      };
      return response;
    },
  );
}
