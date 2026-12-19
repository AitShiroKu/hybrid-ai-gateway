import Redis from "ioredis";
import { REDIS_CONSUMER_GROUPS, REDIS_STREAMS } from "@gateway/shared-types";
import { createDb } from "@gateway/db";
import {
  PluginRunner,
  createPostgresAccountRepository,
  createRedisAvailabilityPublisher,
  createRedisVersionCounter,
} from "./plugin-runner";
import {
  UsageStreamConsumer,
  createPostgresUsageRepository,
  createRedisUsageStreamClient,
} from "./usage-consumer";
import {
  DEFAULT_HOLD_RECONCILE_BATCH_SIZE,
  DEFAULT_HOLD_RECONCILE_INTERVAL_MS,
  ExpiredHoldReconciler,
  createRedisExpiredHoldClient,
} from "./hold-reconciler";
import { createMaskedLogger } from "./plugins/types";

export const workerConfig = {
  stream: REDIS_STREAMS.USAGE_EVENTS,
  consumerGroup: REDIS_CONSUMER_GROUPS.BILLING_WORKERS,
};

export * from "./proxy-agent";
export * from "./plugins/types";
export * from "./plugins/xingchi";
export * from "./plugin-runner";
export * from "./usage-consumer";
export * from "./hold-reconciler";

function requireEnv(name: string): string {
  const val = process.env[name]?.trim();
  if (!val) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return val;
}

function intEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) {
    return fallback;
  }
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

async function main(): Promise<void> {
  const logger = createMaskedLogger();
  const databaseUrl = requireEnv("DATABASE_URL");
  const redisUrl = requireEnv("REDIS_URL");
  const secretEncryptionKey = requireEnv("SECRET_ENCRYPTION_KEY");

  const { db, client: sqlClient } = createDb(databaseUrl);
  const redisStream = new Redis(redisUrl, { maxRetriesPerRequest: null });
  const redisPub = new Redis(redisUrl, { maxRetriesPerRequest: 3 });

  const consumer = new UsageStreamConsumer({
    redis: createRedisUsageStreamClient(redisStream),
    repo: createPostgresUsageRepository(db, sqlClient),
    consumerName: process.env.WORKER_CONSUMER_NAME ?? `worker-${process.pid}`,
    batchSize: intEnv("WORKER_BATCH_SIZE", 50),
    blockMs: intEnv("WORKER_BLOCK_MS", 2_000),
    claimIdleMs: intEnv("WORKER_CLAIM_IDLE_MS", 30_000),
    logger,
  });

  const pluginRunner = new PluginRunner({
    repo: createPostgresAccountRepository(sqlClient, secretEncryptionKey),
    publisher: createRedisAvailabilityPublisher(redisPub),
    versionCounter: createRedisVersionCounter(redisPub),
    defaultIntervalMs: intEnv("PLUGIN_INTERVAL_MS", 5 * 60_000),
    defaultJitterMinMs: intEnv("PLUGIN_JITTER_MIN_MS", 1_000),
    defaultJitterMaxMs: intEnv("PLUGIN_JITTER_MAX_MS", 15_000),
    checkinCooldownMs: intEnv("PLUGIN_CHECKIN_COOLDOWN_MS", 24 * 60 * 60 * 1000),
    concurrency: intEnv("PLUGIN_CONCURRENCY", 4),
    logger,
  });

  const holdReconciler = new ExpiredHoldReconciler({
    redis: createRedisExpiredHoldClient(redisPub),
    intervalMs: intEnv(
      "HOLD_RECONCILE_INTERVAL_MS",
      DEFAULT_HOLD_RECONCILE_INTERVAL_MS,
    ),
    batchSize: intEnv(
      "HOLD_RECONCILE_BATCH_SIZE",
      DEFAULT_HOLD_RECONCILE_BATCH_SIZE,
    ),
    logger,
  });

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    logger.info(`[workers] Received ${signal}; shutting down gracefully`);
    consumer.stop();
    pluginRunner.stop();
    holdReconciler.stop();
    await Promise.allSettled([
      redisStream.quit(),
      redisPub.quit(),
      sqlClient.end({ timeout: 5 }),
    ]);
  };

  process.on("SIGINT", () => {
    void shutdown("SIGINT");
  });
  process.on("SIGTERM", () => {
    void shutdown("SIGTERM");
  });

  logger.info("[workers] Starting billing-workers stream consumer and plugin runner", {
    stream: workerConfig.stream,
    consumer_group: workerConfig.consumerGroup,
    plugins: pluginRunner.registry.list(),
    hold_reconcile_interval_ms: holdReconciler.intervalMs,
    hold_reconcile_batch_size: holdReconciler.batchSize,
  });

  pluginRunner.startScheduler();
  holdReconciler.startScheduler();
  await consumer.start();
}

if (import.meta.main) {
  main().catch((err) => {
    console.error("[workers] Fatal error:", err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
