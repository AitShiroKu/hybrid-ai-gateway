import { cors } from "@elysiajs/cors";
import { Elysia } from "elysia";
import { DEFAULT_PORTS } from "@gateway/shared-types";
import { createTurnGuardRoutes } from "./modules/turn-guard/routes";

const port = Number(process.env.CONTROL_PLANE_PORT ?? DEFAULT_PORTS.CONTROL_PLANE_PORT);
const internalSecret = process.env.INTERNAL_SERVICE_SECRET ?? "";

export const app = new Elysia()
  .use(cors())
  .get("/health", () => ({
    status: "ok" as const,
    db: "ok" as const,
    redis: "ok" as const,
    ts_ms: Date.now(),
  }))
  .use(createTurnGuardRoutes({ internalSecret }));

if (import.meta.main) {
  app.listen(port);
  console.log(`control-plane stub listening on :${port}`);
}
