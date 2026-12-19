import { Elysia } from "elysia";
import { z } from "zod";
import { CLIENT_SYNC_TARGETS } from "@gateway/shared-types";
import { authenticateRequest, requireRole } from "../../lib/auth-guard";
import { assertUuid } from "../../lib/db-utils";
import { badRequest, handleRouteError, notFound } from "../../lib/errors";
import type { AuthRepository } from "../auth/repository";
import { generateClientConfig } from "./generator";

const ClientQuerySchema = z.object({
  client: z.enum(CLIENT_SYNC_TARGETS),
  key_id: z.string().uuid().optional(),
  model: z.string().min(1).optional(),
  base_url: z.string().url().optional(),
});

const GenerateBodySchema = z.object({
  client: z.enum(CLIENT_SYNC_TARGETS),
  key_id: z.string().uuid().optional(),
  raw_key: z.string().min(8).max(256).optional(),
  model: z.string().min(1).optional(),
  base_url: z.string().url().optional(),
});

export interface ClientSyncRoutesDeps {
  authRepo: AuthRepository;
  jwtSecret: string;
  gatewayPublicUrl: string;
}

export function createClientSyncRoutes(deps: ClientSyncRoutesDeps) {
  return new Elysia({ name: "client-sync" })
    .get("/api/client-sync/config", async ({ headers, query, set }) => {
      try {
        const claims = await authenticateRequest(headers, deps.jwtSecret);
        requireRole(claims, "member");

        const parsed = ClientQuerySchema.safeParse(query);
        if (!parsed.success) {
          throw badRequest("Invalid client-sync query parameters", {
            issues: parsed.error.issues,
          });
        }

        let apiKeyPlaceholder = "gw_live_<YOUR_API_KEY>";
        let defaultModel = parsed.data.model;

        if (parsed.data.key_id) {
          const keyId = assertUuid(parsed.data.key_id, "key_id");
          const keyRow = await deps.authRepo.findKeyById(keyId);
          if (!keyRow || keyRow.teamId !== claims.teamId) {
            throw notFound("Virtual key not found");
          }
          apiKeyPlaceholder = `${keyRow.keyPrefix}_<PASTE_FULL_KEY>`;
          if (!defaultModel && keyRow.allowedModels.length > 0) {
            const first = keyRow.allowedModels[0];
            if (first && first !== "*") defaultModel = first;
          }
        }

        return generateClientConfig({
          client: parsed.data.client,
          baseUrl: parsed.data.base_url ?? deps.gatewayPublicUrl,
          apiKey: apiKeyPlaceholder,
          model: defaultModel,
        });
      } catch (err) {
        return handleRouteError(err, set);
      }
    })
    .post("/api/client-sync/generate", async ({ headers, body, set }) => {
      try {
        const claims = await authenticateRequest(headers, deps.jwtSecret);
        requireRole(claims, "member");

        const parsed = GenerateBodySchema.safeParse(body);
        if (!parsed.success) {
          throw badRequest("Invalid client-sync request body", {
            issues: parsed.error.issues,
          });
        }
        if (!parsed.data.key_id && !parsed.data.raw_key) {
          throw badRequest("Provide either key_id or raw_key");
        }

        let apiKey = parsed.data.raw_key ?? "";
        let defaultModel = parsed.data.model;

        if (parsed.data.key_id) {
          const keyId = assertUuid(parsed.data.key_id, "key_id");
          const keyRow = await deps.authRepo.findKeyById(keyId);
          if (!keyRow || keyRow.teamId !== claims.teamId) {
            throw notFound("Virtual key not found");
          }
          if (!apiKey) {
            apiKey = `${keyRow.keyPrefix}_<PASTE_FULL_KEY>`;
          }
          if (!defaultModel && keyRow.allowedModels.length > 0) {
            const first = keyRow.allowedModels[0];
            if (first && first !== "*") defaultModel = first;
          }
        }

        return generateClientConfig({
          client: parsed.data.client,
          baseUrl: parsed.data.base_url ?? deps.gatewayPublicUrl,
          apiKey,
          model: defaultModel,
        });
      } catch (err) {
        return handleRouteError(err, set);
      }
    });
}
