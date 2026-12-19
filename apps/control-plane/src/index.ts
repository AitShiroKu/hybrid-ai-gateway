import { cors } from "@elysiajs/cors";
import { Elysia } from "elysia";
import { createDb } from "@gateway/db";
import { loadConfig, type ControlPlaneConfig } from "./lib/config";
import { IoRedisStore, RedisSyncService } from "./lib/redis-sync";
import {
  PostgresAuthRepository,
  type AuthRepository,
  type PgClient,
} from "./modules/auth/repository";
import { createAuthRoutes } from "./modules/auth/routes";
import {
  PostgresBillingRepository,
  type BillingRepository,
} from "./modules/billing/repository";
import type { PaymentProvider } from "./modules/billing/promptpay";
import { createBillingRoutes } from "./modules/billing/routes";
import { createClientSyncRoutes } from "./modules/client-sync/routes";
import {
  PostgresPoolsRepository,
  type PoolsRepository,
} from "./modules/pools/repository";
import {
  createPoolsRoutes,
  type AccountProbeFn,
} from "./modules/pools/routes";
import { createTurnGuardRoutes } from "./modules/turn-guard/routes";

export interface AppDependencies {
  config: ControlPlaneConfig;
  authRepo: AuthRepository;
  poolsRepo: PoolsRepository;
  billingRepo: BillingRepository;
  redisSync: RedisSyncService;
  checkDbHealth?: () => Promise<boolean>;
  promptPayProvider?: PaymentProvider;
  accountProbe?: AccountProbeFn;
  stripeFetchImpl?: typeof fetch;
  nowMs?: () => number;
}

export function createApp(deps: AppDependencies) {
  const checkDb = deps.checkDbHealth ?? (async () => true);

  return new Elysia()
    .use(
      cors({
        origin: deps.config.corsOrigins,
      }),
    )
    .get("/health", async () => {
      const [dbOk, redisOk] = await Promise.all([
        checkDb().catch(() => false),
        deps.redisSync.ping().catch(() => false),
      ]);
      const healthy = dbOk && redisOk;
      return {
        status: healthy ? ("ok" as const) : ("degraded" as const),
        db: dbOk ? ("ok" as const) : ("error" as const),
        redis: redisOk ? ("ok" as const) : ("error" as const),
        ts_ms: Date.now(),
      };
    })
    .use(
      createTurnGuardRoutes({
        internalSecret: deps.config.internalServiceSecret,
      }),
    )
    .use(
      createAuthRoutes({
        repo: deps.authRepo,
        redisSync: deps.redisSync,
        jwtSecret: deps.config.jwtSecret,
        jwtExpiresIn: deps.config.jwtExpiresIn,
      }),
    )
    .use(
      createPoolsRoutes({
        repo: deps.poolsRepo,
        redisSync: deps.redisSync,
        jwtSecret: deps.config.jwtSecret,
        secretEncryptionKey: deps.config.secretEncryptionKey,
        accountProbe: deps.accountProbe,
      }),
    )
    .use(
      createBillingRoutes({
        repo: deps.billingRepo,
        redisSync: deps.redisSync,
        config: deps.config,
        promptPayProvider: deps.promptPayProvider,
        stripeFetchImpl: deps.stripeFetchImpl,
        nowMs: deps.nowMs,
      }),
    )
    .use(
      createClientSyncRoutes({
        authRepo: deps.authRepo,
        jwtSecret: deps.config.jwtSecret,
        gatewayPublicUrl: deps.config.gatewayPublicUrl,
      }),
    );
}

async function checkPostgres(client: PgClient): Promise<boolean> {
  try {
    await client`SELECT 1`;
    return true;
  } catch {
    return false;
  }
}

export function bootstrapProductionApp(
  env: Record<string, string | undefined> = process.env,
) {
  const config = loadConfig(env);
  const { db, client } = createDb(config.databaseUrl);
  const redisStore = new IoRedisStore(config.redisUrl);
  const redisSync = new RedisSyncService(redisStore, config.secretEncryptionKey);

  const app = createApp({
    config,
    authRepo: new PostgresAuthRepository(client),
    poolsRepo: new PostgresPoolsRepository(client),
    billingRepo: new PostgresBillingRepository(db, client),
    redisSync,
    checkDbHealth: () => checkPostgres(client),
  });

  return { app, config, dbClient: client, redisSync };
}

if (import.meta.main) {
  const { app, config, dbClient, redisSync } = bootstrapProductionApp();
  app.listen(config.port);
  console.log(`control-plane listening on :${config.port}`);

  const shutdown = async () => {
    await redisSync.quit().catch(() => {});
    await dbClient.end({ timeout: 5 }).catch(() => {});
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
