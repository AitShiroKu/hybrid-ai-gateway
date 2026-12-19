import { describe, expect, it } from "bun:test";
import { scryptSync } from "node:crypto";
import {
  hashPassword,
  requireAdmin,
  requireRole,
  signAuthJwt,
  verifyAuthJwt,
  verifyPassword,
} from "../../lib/auth-guard";
import { RedisSyncService, type RedisStore } from "../../lib/redis-sync";
import {
  type AuthRepository,
  type CreateVirtualKeyInput,
  type TeamMembershipRecord,
  type UpdateVirtualKeyPatch,
  type UserRecord,
  type VirtualKeyRecord,
} from "./repository";
import { createAuthRoutes, hashVirtualKey } from "./routes";

const JWT_SECRET = "test-jwt-secret-with-at-least-32-characters!!";
const ENC_KEY = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

function createMockRedis(): {
  store: RedisStore;
  kv: Map<string, string>;
  hashes: Map<string, Record<string, string>>;
  events: Array<{ channel: string; payload: Record<string, unknown> }>;
} {
  const kv = new Map<string, string>();
  const hashes = new Map<string, Record<string, string>>();
  const events: Array<{ channel: string; payload: Record<string, unknown> }> = [];
  let seq = 0;

  const store: RedisStore = {
    async set(key, value) {
      kv.set(key, value);
    },
    async del(key) {
      kv.delete(key);
    },
    async hset(key, fields) {
      hashes.set(key, { ...(hashes.get(key) ?? {}), ...fields });
    },
    async hsetnx(key, field, value) {
      const existing = hashes.get(key) ?? {};
      if (!(field in existing)) {
        existing[field] = value;
        hashes.set(key, existing);
      }
    },
    async publish(channel, message) {
      events.push({ channel, payload: JSON.parse(message) });
    },
    async incr() {
      seq += 1;
      return seq;
    },
    async ping() {
      return "PONG";
    },
  };

  return { store, kv, hashes, events };
}

class InMemoryAuthRepo implements AuthRepository {
  users = new Map<string, UserRecord>();
  memberships = new Map<string, TeamMembershipRecord[]>();
  keys = new Map<string, VirtualKeyRecord>();

  async findUserByEmail(email: string): Promise<UserRecord | null> {
    for (const u of this.users.values()) {
      if (u.email === email.toLowerCase()) return u;
    }
    return null;
  }

  async findUserById(id: string): Promise<UserRecord | null> {
    return this.users.get(id) ?? null;
  }

  async listMemberships(userId: string): Promise<TeamMembershipRecord[]> {
    return this.memberships.get(userId) ?? [];
  }

  async registerUserWithTeam(input: {
    email: string;
    passwordHash: string;
    name: string;
    teamName: string;
  }): Promise<{ user: UserRecord; team: TeamMembershipRecord }> {
    const user: UserRecord = {
      id: crypto.randomUUID(),
      email: input.email.toLowerCase(),
      passwordHash: input.passwordHash,
      name: input.name,
    };
    const team: TeamMembershipRecord = {
      id: crypto.randomUUID(),
      name: input.teamName,
      slug: input.teamName.toLowerCase().replace(/\s+/g, "-"),
      role: "owner",
    };
    this.users.set(user.id, user);
    this.memberships.set(user.id, [team]);
    return { user, team };
  }

  async listKeysByTeam(teamId: string): Promise<VirtualKeyRecord[]> {
    return [...this.keys.values()].filter((k) => k.teamId === teamId);
  }

  async findKeyById(id: string): Promise<VirtualKeyRecord | null> {
    return this.keys.get(id) ?? null;
  }

  async createKey(input: CreateVirtualKeyInput): Promise<VirtualKeyRecord> {
    const record: VirtualKeyRecord = {
      id: crypto.randomUUID(),
      teamId: input.teamId,
      name: input.name,
      keyPrefix: input.keyPrefix,
      keyHash: input.keyHash,
      status: "active",
      spendCapMicro: input.spendCapMicro,
      spentMicro: 0n,
      allowedModels: input.allowedModels,
      rpmLimit: input.rpmLimit,
      tpmLimit: input.tpmLimit,
      poolOverrideId: input.poolOverrideId,
      guardrailConfig: input.guardrailConfig,
      turnGuardOverride: input.turnGuardOverride,
      expiresAt: input.expiresAt,
      lastUsedAt: null,
      createdBy: input.createdBy,
      createdAt: new Date(),
    };
    this.keys.set(record.id, record);
    return record;
  }

  async updateKey(
    id: string,
    teamId: string,
    patch: UpdateVirtualKeyPatch,
  ): Promise<VirtualKeyRecord | null> {
    const existing = this.keys.get(id);
    if (!existing || existing.teamId !== teamId) return null;
    const updated: VirtualKeyRecord = {
      ...existing,
      ...(patch.name !== undefined ? { name: patch.name } : {}),
      ...(patch.status !== undefined ? { status: patch.status } : {}),
      ...(patch.spendCapMicro !== undefined
        ? { spendCapMicro: patch.spendCapMicro }
        : {}),
      ...(patch.allowedModels !== undefined
        ? { allowedModels: patch.allowedModels }
        : {}),
      ...(patch.rpmLimit !== undefined ? { rpmLimit: patch.rpmLimit } : {}),
      ...(patch.tpmLimit !== undefined ? { tpmLimit: patch.tpmLimit } : {}),
      ...(patch.poolOverrideId !== undefined
        ? { poolOverrideId: patch.poolOverrideId }
        : {}),
      ...(patch.guardrailConfig !== undefined
        ? { guardrailConfig: patch.guardrailConfig }
        : {}),
      ...(patch.turnGuardOverride !== undefined
        ? { turnGuardOverride: patch.turnGuardOverride }
        : {}),
      ...(patch.expiresAt !== undefined ? { expiresAt: patch.expiresAt } : {}),
    };
    this.keys.set(id, updated);
    return updated;
  }

  async revokeKey(id: string, teamId: string): Promise<VirtualKeyRecord | null> {
    return this.updateKey(id, teamId, { status: "revoked" });
  }
}

describe("auth-guard primitives", () => {
  it("hashes and verifies passwords with Bun.password", async () => {
    const hash = await hashPassword("super-secret-pass-123");
    expect(hash).not.toContain("super-secret-pass-123");
    expect(await verifyPassword("super-secret-pass-123", hash)).toBe(true);
    expect(await verifyPassword("wrong-password", hash)).toBe(false);
  });

  it("verifies legacy scrypt hashes produced by packages/db seed script", async () => {
    const salt = "0123456789abcdef0123456789abcdef";
    const derived = scryptSync("admin-seed-pass", salt, 64).toString("hex");
    const scryptHash = `scrypt:${salt}:${derived}`;
    expect(await verifyPassword("admin-seed-pass", scryptHash)).toBe(true);
    expect(await verifyPassword("bad-pass", scryptHash)).toBe(false);
  });

  it("round-trips HS256 JWT claims and rejects wrong secret", async () => {
    const claims = {
      sub: crypto.randomUUID(),
      email: "dev@example.com",
      name: "Dev",
      teamId: crypto.randomUUID(),
      role: "admin" as const,
    };
    const token = await signAuthJwt(claims, JWT_SECRET, "1h");
    const decoded = await verifyAuthJwt(token, JWT_SECRET);
    expect(decoded).toEqual(claims);
    await expect(
      verifyAuthJwt(token, "different-secret-minimum-32-characters"),
    ).rejects.toThrow();
  });

  it("enforces RBAC hierarchy correctly", () => {
    const base = { sub: "u1", email: "a@b.c", name: "A", teamId: "t1" };
    expect(() => requireAdmin({ ...base, role: "owner" })).not.toThrow();
    expect(() => requireAdmin({ ...base, role: "admin" })).not.toThrow();
    expect(() => requireAdmin({ ...base, role: "member" })).toThrow();
    expect(() => requireAdmin({ ...base, role: "viewer" })).toThrow();
    expect(() => requireRole({ ...base, role: "member" }, "viewer")).not.toThrow();
    expect(() => requireRole({ ...base, role: "viewer" }, "member")).toThrow();
  });
});

describe("auth & virtual key routes", () => {
  it("registers, logs in, reads /me, mints/updates/revokes keys, and syncs Redis", async () => {
    const repo = new InMemoryAuthRepo();
    const redis = createMockRedis();
    const redisSync = new RedisSyncService(redis.store, ENC_KEY);
    const app = createAuthRoutes({ repo, redisSync, jwtSecret: JWT_SECRET });

    // Register
    const regRes = await app.handle(
      new Request("http://localhost/api/auth/register", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          email: "owner@example.com",
          password: "strong-password-99",
          name: "Owner One",
          team_name: "Alpha Team",
        }),
      }),
    );
    expect(regRes.status).toBe(201);
    const regJson = (await regRes.json()) as {
      token: string;
      user: { id: string; email: string };
      team: { id: string; role: string };
    };
    expect(regJson.team.role).toBe("owner");
    expect(redis.hashes.get(`gw:bal:${regJson.team.id}`)?.available_micro).toBe("0");

    // Duplicate email rejected
    const dupRes = await app.handle(
      new Request("http://localhost/api/auth/register", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          email: "owner@example.com",
          password: "strong-password-99",
          name: "Dup",
        }),
      }),
    );
    expect(dupRes.status).toBe(409);

    // Login
    const loginRes = await app.handle(
      new Request("http://localhost/api/auth/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          email: "owner@example.com",
          password: "strong-password-99",
        }),
      }),
    );
    expect(loginRes.status).toBe(200);
    const loginJson = (await loginRes.json()) as { token: string };

    // /me
    const meRes = await app.handle(
      new Request("http://localhost/api/auth/me", {
        headers: { authorization: `Bearer ${loginJson.token}` },
      }),
    );
    expect(meRes.status).toBe(200);
    const meJson = (await meRes.json()) as { active_team: { id: string } };
    expect(meJson.active_team.id).toBe(regJson.team.id);

    // Create virtual key
    const createKeyRes = await app.handle(
      new Request("http://localhost/api/keys", {
        method: "POST",
        headers: {
          authorization: `Bearer ${loginJson.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          name: "ci-key",
          spend_cap_micro: "5000000",
          allowed_models: ["gpt-4o"],
          rpm_limit: 30,
          tpm_limit: 50000,
        }),
      }),
    );
    expect(createKeyRes.status).toBe(201);
    const createdKeyJson = (await createKeyRes.json()) as {
      key: { id: string; key_prefix: string; spend_cap_micro: string };
      plaintext_key: string;
    };
    expect(createdKeyJson.plaintext_key.startsWith("gw_live_")).toBe(true);
    const expectedHash = hashVirtualKey(createdKeyJson.plaintext_key);
    const storedInDb = repo.keys.get(createdKeyJson.key.id)!;
    expect(storedInDb.keyHash).toBe(expectedHash);
    expect(storedInDb.keyHash).not.toBe(createdKeyJson.plaintext_key);

    // Redis synced & Pub/Sub emitted
    const cachedRaw = redis.kv.get(`gw:vkey:${expectedHash}`);
    expect(cachedRaw).toBeDefined();
    const cached = JSON.parse(cachedRaw!) as {
      id: string;
      spend_cap_micro: number;
      allowed_models: string[];
    };
    expect(cached.id).toBe(createdKeyJson.key.id);
    expect(cached.spend_cap_micro).toBe(5_000_000);
    expect(cached.allowed_models).toEqual(["gpt-4o"]);
    expect(redis.events.some((e) => e.payload.event === "vkey_updated")).toBe(true);

    // PATCH virtual key updates Redis
    const patchRes = await app.handle(
      new Request(`http://localhost/api/keys/${createdKeyJson.key.id}`, {
        method: "PATCH",
        headers: {
          authorization: `Bearer ${loginJson.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ status: "disabled", rpm_limit: 10 }),
      }),
    );
    expect(patchRes.status).toBe(200);
    const updatedCached = JSON.parse(redis.kv.get(`gw:vkey:${expectedHash}`)!) as {
      status: string;
      rpm_limit: number;
    };
    expect(updatedCached.status).toBe("disabled");
    expect(updatedCached.rpm_limit).toBe(10);

    // DELETE revokes & removes from Redis
    const delRes = await app.handle(
      new Request(`http://localhost/api/keys/${createdKeyJson.key.id}`, {
        method: "DELETE",
        headers: { authorization: `Bearer ${loginJson.token}` },
      }),
    );
    expect(delRes.status).toBe(200);
    expect(redis.kv.get(`gw:vkey:${expectedHash}`)).toBeUndefined();
  });

  it("rejects member from deleting keys", async () => {
    const repo = new InMemoryAuthRepo();
    const redis = createMockRedis();
    const redisSync = new RedisSyncService(redis.store, ENC_KEY);
    const app = createAuthRoutes({ repo, redisSync, jwtSecret: JWT_SECRET });
    const memberToken = await signAuthJwt(
      {
        sub: crypto.randomUUID(),
        email: "m@example.com",
        name: "Member",
        teamId: crypto.randomUUID(),
        role: "member",
      },
      JWT_SECRET,
    );

    const res = await app.handle(
      new Request(`http://localhost/api/keys/${crypto.randomUUID()}`, {
        method: "DELETE",
        headers: { authorization: `Bearer ${memberToken}` },
      }),
    );
    expect(res.status).toBe(403);
  });
});
