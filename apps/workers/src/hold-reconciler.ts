import type Redis from "ioredis";
import {
  loadLuaScript,
  parseBudgetReleaseExpiredResult,
  RedisKeys,
  type BudgetReleaseExpiredResult,
} from "@gateway/shared-types";
import { createMaskedLogger, type PluginLogger } from "./plugins/types";

export const DEFAULT_HOLD_RECONCILE_INTERVAL_MS = 15_000;
export const DEFAULT_HOLD_RECONCILE_BATCH_SIZE = 100;

export interface ExpiredHoldRedisClient {
  listExpiredHoldIds(nowMs: number, batchSize: number): Promise<string[]>;
  getHoldOwner(
    holdId: string,
  ): Promise<{ teamId: string | null; virtualKeyId: string | null }>;
  releaseExpiredHold(params: {
    holdId: string;
    nowMs: number;
    teamId: string;
    virtualKeyId: string;
  }): Promise<BudgetReleaseExpiredResult>;
}

export interface ReconcileExpiredHoldsSummary {
  scanned: number;
  released: number;
  staleCleaned: number;
  notExpired: number;
  errors: number;
  totalRefundedMicro: bigint;
}

export interface ExpiredHoldReconcilerOptions {
  redis: ExpiredHoldRedisClient;
  intervalMs?: number;
  batchSize?: number;
  now?: () => number;
  logger?: PluginLogger;
}

export function createRedisExpiredHoldClient(
  redis: Redis,
): ExpiredHoldRedisClient {
  const releaseExpiredScript = loadLuaScript("budget_release_expired");

  return {
    async listExpiredHoldIds(nowMs, batchSize) {
      return await redis.zrangebyscore(
        RedisKeys.holdsExpiring(),
        "-inf",
        String(nowMs),
        "LIMIT",
        0,
        batchSize,
      );
    },

    async getHoldOwner(holdId) {
      const [teamId, virtualKeyId] = await redis.hmget(
        RedisKeys.hold(holdId),
        "team_id",
        "virtual_key_id",
      );
      return {
        teamId: teamId ?? null,
        virtualKeyId: virtualKeyId ?? null,
      };
    },

    async releaseExpiredHold({ holdId, nowMs, teamId, virtualKeyId }) {
      const raw = await redis.eval(
        releaseExpiredScript,
        4,
        RedisKeys.holdsExpiring(),
        RedisKeys.hold(holdId),
        teamId ? RedisKeys.teamBalance(teamId) : "",
        virtualKeyId ? RedisKeys.keySpend(virtualKeyId) : "",
        holdId,
        String(nowMs),
        teamId,
        virtualKeyId,
      );
      return parseBudgetReleaseExpiredResult(raw);
    },
  };
}

export class ExpiredHoldReconciler {
  private readonly redis: ExpiredHoldRedisClient;
  readonly intervalMs: number;
  readonly batchSize: number;
  private readonly now: () => number;
  private readonly logger: PluginLogger;
  private timer: ReturnType<typeof setInterval> | null = null;
  private ticking = false;
  private stopped = true;

  constructor(options: ExpiredHoldReconcilerOptions) {
    this.redis = options.redis;
    this.intervalMs =
      options.intervalMs !== undefined &&
      Number.isFinite(options.intervalMs) &&
      options.intervalMs > 0
        ? Math.floor(options.intervalMs)
        : DEFAULT_HOLD_RECONCILE_INTERVAL_MS;
    this.batchSize =
      options.batchSize !== undefined &&
      Number.isFinite(options.batchSize) &&
      options.batchSize > 0
        ? Math.floor(options.batchSize)
        : DEFAULT_HOLD_RECONCILE_BATCH_SIZE;
    this.now = options.now ?? (() => Date.now());
    this.logger = options.logger ?? createMaskedLogger();
  }

  async reconcileOnce(nowMs?: number): Promise<ReconcileExpiredHoldsSummary> {
    const tsMs = Math.floor(nowMs ?? this.now());
    const holdIds = await this.redis.listExpiredHoldIds(tsMs, this.batchSize);
    const summary: ReconcileExpiredHoldsSummary = {
      scanned: holdIds.length,
      released: 0,
      staleCleaned: 0,
      notExpired: 0,
      errors: 0,
      totalRefundedMicro: 0n,
    };

    for (const holdId of holdIds) {
      try {
        const owner = await this.redis.getHoldOwner(holdId);
        const result = await this.redis.releaseExpiredHold({
          holdId,
          nowMs: tsMs,
          teamId: owner.teamId ?? "",
          virtualKeyId: owner.virtualKeyId ?? "",
        });

        if (result.ok) {
          summary.released += 1;
          summary.totalRefundedMicro += result.releasedMicro;
        } else if (result.code === "HOLD_NOT_FOUND") {
          summary.staleCleaned += 1;
        } else if (result.code === "NOT_EXPIRED") {
          summary.notExpired += 1;
        } else {
          summary.errors += 1;
          this.logger.warn(
            `[hold-reconciler] Failed to release expired hold ${holdId}: ${result.code}`,
            { hold_id: holdId, code: result.code, detail: result.detail },
          );
        }
      } catch (err) {
        summary.errors += 1;
        this.logger.error(
          `[hold-reconciler] Error reconciling hold ${holdId}`,
          {
            hold_id: holdId,
            error: err instanceof Error ? err.message : String(err),
          },
        );
      }
    }

    return summary;
  }

  startScheduler(): void {
    if (this.timer !== null) {
      return;
    }
    this.stopped = false;

    const runTick = async () => {
      if (this.stopped || this.ticking) {
        return;
      }
      this.ticking = true;
      try {
        await this.reconcileOnce();
      } catch (err) {
        if (!this.stopped) {
          this.logger.error("[hold-reconciler] Scheduler tick failed", {
            error: err instanceof Error ? err.message : String(err),
          });
        }
      } finally {
        this.ticking = false;
      }
    };

    void runTick();
    this.timer = setInterval(() => {
      void runTick();
    }, this.intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}
