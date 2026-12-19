import { createHash, randomBytes } from "node:crypto";
import { Elysia } from "elysia";
import {
  CreateVirtualKeyRequestSchema,
  LoginRequestSchema,
  RegisterRequestSchema,
  UpdateVirtualKeyRequestSchema,
  type GuardrailConfig,
} from "@gateway/shared-types";
import {
  authenticateRequest,
  hashPassword,
  hasRole,
  requireAdmin,
  requireRole,
  signAuthJwt,
  verifyPassword,
} from "../../lib/auth-guard";
import {
  assertUuid,
  parseOptionalBigInt,
  parseOptionalTimestamp,
} from "../../lib/db-utils";
import {
  badRequest,
  conflict,
  forbidden,
  handleRouteError,
  notFound,
  unauthorized,
} from "../../lib/errors";
import type { RedisSyncService } from "../../lib/redis-sync";
import {
  toVirtualKeyDTO,
  toVirtualKeySyncInput,
  type AuthRepository,
} from "./repository";

const DEFAULT_GUARDRAIL_CONFIG: GuardrailConfig = {
  enabled: false,
  block_prompt_injection: false,
  redact_pii: false,
  blocked_patterns: [],
};

export function hashVirtualKey(plaintextKey: string): string {
  return createHash("sha256").update(plaintextKey, "utf8").digest("hex");
}

/**
 * Mints a virtual API key conforming to docs/CONTRACTS.md (`gw_live_...`).
 * Only `keyHash` (SHA-256 hex) and `keyPrefix` are persisted.
 */
export function mintVirtualKey(): {
  plaintextKey: string;
  keyPrefix: string;
  keyHash: string;
} {
  const random = randomBytes(24).toString("base64url");
  const plaintextKey = `gw_live_${random}`;
  const keyPrefix = plaintextKey.slice(0, 16);
  const keyHash = hashVirtualKey(plaintextKey);
  return { plaintextKey, keyPrefix, keyHash };
}

export interface AuthRoutesDeps {
  repo: AuthRepository;
  redisSync: RedisSyncService;
  jwtSecret: string;
  jwtExpiresIn?: string;
}

export function createAuthRoutes(deps: AuthRoutesDeps) {
  const expiresIn = deps.jwtExpiresIn ?? "24h";

  return new Elysia({ name: "auth-and-keys" })
    .post("/api/auth/register", async ({ body, set }) => {
      try {
        const parsed = RegisterRequestSchema.safeParse(body);
        if (!parsed.success) {
          throw badRequest("Invalid registration payload", {
            issues: parsed.error.issues,
          });
        }
        const email = parsed.data.email.trim().toLowerCase();
        const existing = await deps.repo.findUserByEmail(email);
        if (existing) {
          throw conflict("An account with this email already exists", "EMAIL_TAKEN");
        }

        const passwordHash = await hashPassword(parsed.data.password);
        const teamName = parsed.data.team_name?.trim() || `${parsed.data.name}'s Team`;
        const { user, team } = await deps.repo.registerUserWithTeam({
          email,
          passwordHash,
          name: parsed.data.name.trim(),
          teamName,
        });

        await deps.redisSync.syncTeamBalance(team.id, 0n);

        const token = await signAuthJwt(
          {
            sub: user.id,
            email: user.email,
            name: user.name,
            teamId: team.id,
            role: team.role,
          },
          deps.jwtSecret,
          expiresIn,
        );

        set.status = 201;
        return {
          token,
          user: { id: user.id, email: user.email, name: user.name },
          team,
        };
      } catch (err) {
        return handleRouteError(err, set);
      }
    })
    .post("/api/auth/login", async ({ body, set }) => {
      try {
        const parsed = LoginRequestSchema.safeParse(body);
        if (!parsed.success) {
          throw badRequest("Invalid login payload", {
            issues: parsed.error.issues,
          });
        }
        const email = parsed.data.email.trim().toLowerCase();
        const user = await deps.repo.findUserByEmail(email);
        if (!user) {
          throw unauthorized("Invalid email or password");
        }

        const valid = await verifyPassword(parsed.data.password, user.passwordHash);
        if (!valid) {
          throw unauthorized("Invalid email or password");
        }

        const teams = await deps.repo.listMemberships(user.id);
        const activeTeam = teams[0];
        if (!activeTeam) {
          throw forbidden("User does not belong to any team");
        }

        const token = await signAuthJwt(
          {
            sub: user.id,
            email: user.email,
            name: user.name,
            teamId: activeTeam.id,
            role: activeTeam.role,
          },
          deps.jwtSecret,
          expiresIn,
        );

        return {
          token,
          user: { id: user.id, email: user.email, name: user.name },
          teams,
        };
      } catch (err) {
        return handleRouteError(err, set);
      }
    })
    .get("/api/auth/me", async ({ headers, set }) => {
      try {
        const claims = await authenticateRequest(headers, deps.jwtSecret);
        const user = await deps.repo.findUserById(claims.sub);
        if (!user) {
          throw unauthorized("Account no longer exists");
        }
        const teams = await deps.repo.listMemberships(user.id);
        const activeTeam =
          teams.find((t) => t.id === claims.teamId) ?? teams[0];
        if (!activeTeam) {
          throw forbidden("User does not belong to any team");
        }

        return {
          user: { id: user.id, email: user.email, name: user.name },
          active_team: activeTeam,
          teams,
        };
      } catch (err) {
        return handleRouteError(err, set);
      }
    })
    .get("/api/keys", async ({ headers, set }) => {
      try {
        const claims = await authenticateRequest(headers, deps.jwtSecret);
        requireRole(claims, "viewer");
        const rows = await deps.repo.listKeysByTeam(claims.teamId);
        return { items: rows.map(toVirtualKeyDTO) };
      } catch (err) {
        return handleRouteError(err, set);
      }
    })
    .post("/api/keys", async ({ headers, body, set }) => {
      try {
        const claims = await authenticateRequest(headers, deps.jwtSecret);
        requireRole(claims, "member");

        const parsed = CreateVirtualKeyRequestSchema.safeParse(body);
        if (!parsed.success) {
          throw badRequest("Invalid virtual key payload", {
            issues: parsed.error.issues,
          });
        }

        const { plaintextKey, keyPrefix, keyHash } = mintVirtualKey();
        const spendCapMicro = parseOptionalBigInt(
          parsed.data.spend_cap_micro,
          "spend_cap_micro",
        );
        const expiresAt = parseOptionalTimestamp(
          parsed.data.expires_at,
          "expires_at",
        );

        const created = await deps.repo.createKey({
          teamId: claims.teamId,
          createdBy: claims.sub,
          name: parsed.data.name.trim(),
          keyPrefix,
          keyHash,
          spendCapMicro,
          allowedModels: parsed.data.allowed_models,
          rpmLimit: parsed.data.rpm_limit,
          tpmLimit: parsed.data.tpm_limit,
          poolOverrideId: parsed.data.pool_override_id ?? null,
          guardrailConfig: parsed.data.guardrail_config ?? DEFAULT_GUARDRAIL_CONFIG,
          turnGuardOverride: parsed.data.turn_guard_override ?? null,
          expiresAt,
        });

        await deps.redisSync.syncVirtualKey(toVirtualKeySyncInput(created));

        set.status = 201;
        return {
          key: toVirtualKeyDTO(created),
          plaintext_key: plaintextKey,
        };
      } catch (err) {
        return handleRouteError(err, set);
      }
    })
    .patch("/api/keys/:id", async ({ headers, params, body, set }) => {
      try {
        const claims = await authenticateRequest(headers, deps.jwtSecret);
        requireRole(claims, "member");
        const keyId = assertUuid(params.id, "id");

        const parsed = UpdateVirtualKeyRequestSchema.safeParse(body);
        if (!parsed.success) {
          throw badRequest("Invalid virtual key update payload", {
            issues: parsed.error.issues,
          });
        }

        const existing = await deps.repo.findKeyById(keyId);
        if (!existing || existing.teamId !== claims.teamId) {
          throw notFound("Virtual key not found");
        }
        if (
          !hasRole(claims.role, "admin") &&
          existing.createdBy !== claims.sub
        ) {
          throw forbidden("Members may only update virtual keys they created");
        }

        const updated = await deps.repo.updateKey(keyId, claims.teamId, {
          name: parsed.data.name?.trim(),
          status: parsed.data.status,
          spendCapMicro:
            parsed.data.spend_cap_micro === undefined
              ? undefined
              : parseOptionalBigInt(
                  parsed.data.spend_cap_micro,
                  "spend_cap_micro",
                ),
          allowedModels: parsed.data.allowed_models,
          rpmLimit: parsed.data.rpm_limit,
          tpmLimit: parsed.data.tpm_limit,
          poolOverrideId: parsed.data.pool_override_id,
          guardrailConfig: parsed.data.guardrail_config,
          turnGuardOverride: parsed.data.turn_guard_override,
          expiresAt:
            parsed.data.expires_at === undefined
              ? undefined
              : parseOptionalTimestamp(parsed.data.expires_at, "expires_at"),
        });

        if (!updated) {
          throw notFound("Virtual key not found");
        }

        if (updated.status === "revoked") {
          await deps.redisSync.removeVirtualKey(updated.keyHash);
        } else {
          await deps.redisSync.syncVirtualKey(toVirtualKeySyncInput(updated));
        }

        return { key: toVirtualKeyDTO(updated) };
      } catch (err) {
        return handleRouteError(err, set);
      }
    })
    .delete("/api/keys/:id", async ({ headers, params, set }) => {
      try {
        const claims = await authenticateRequest(headers, deps.jwtSecret);
        requireAdmin(claims);
        const keyId = assertUuid(params.id, "id");

        const existing = await deps.repo.findKeyById(keyId);
        if (!existing || existing.teamId !== claims.teamId) {
          throw notFound("Virtual key not found");
        }

        const revoked = await deps.repo.revokeKey(keyId, claims.teamId);
        if (!revoked) {
          throw notFound("Virtual key not found");
        }

        await deps.redisSync.removeVirtualKey(revoked.keyHash);
        return { deleted: true, id: revoked.id };
      } catch (err) {
        return handleRouteError(err, set);
      }
    });
}
