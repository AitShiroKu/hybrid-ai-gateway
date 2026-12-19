import { createDb } from "@gateway/db";
import {
  SYSTEM_ACCOUNT_CODES,
  teamLiabilityAccountCode,
  type GuardrailConfig,
  type TeamRole,
  type TurnGuardPolicy,
  type VirtualKeyDTO,
  type VirtualKeyStatus,
} from "@gateway/shared-types";
import type { VirtualKeySyncInput } from "../../lib/redis-sync";
import { slugifyTeamName, toIsoOrNull } from "../../lib/db-utils";

export type PgClient = ReturnType<typeof createDb>["client"];

export interface UserRecord {
  id: string;
  email: string;
  passwordHash: string;
  name: string;
}

export interface TeamMembershipRecord {
  id: string;
  name: string;
  slug: string;
  role: TeamRole;
}

export interface VirtualKeyRecord {
  id: string;
  teamId: string;
  name: string;
  keyPrefix: string;
  keyHash: string;
  status: VirtualKeyStatus;
  spendCapMicro: bigint | null;
  spentMicro: bigint;
  allowedModels: string[];
  rpmLimit: number;
  tpmLimit: number;
  poolOverrideId: string | null;
  guardrailConfig: GuardrailConfig;
  turnGuardOverride: TurnGuardPolicy | null;
  expiresAt: Date | null;
  lastUsedAt: Date | null;
  createdBy: string | null;
  createdAt: Date;
}

export interface CreateVirtualKeyInput {
  teamId: string;
  createdBy: string;
  name: string;
  keyPrefix: string;
  keyHash: string;
  spendCapMicro: bigint | null;
  allowedModels: string[];
  rpmLimit: number;
  tpmLimit: number;
  poolOverrideId: string | null;
  guardrailConfig: GuardrailConfig;
  turnGuardOverride: TurnGuardPolicy | null;
  expiresAt: Date | null;
}

export interface UpdateVirtualKeyPatch {
  name?: string;
  status?: VirtualKeyStatus;
  spendCapMicro?: bigint | null;
  allowedModels?: string[];
  rpmLimit?: number;
  tpmLimit?: number;
  poolOverrideId?: string | null;
  guardrailConfig?: GuardrailConfig;
  turnGuardOverride?: TurnGuardPolicy | null;
  expiresAt?: Date | null;
}

export interface AuthRepository {
  findUserByEmail(email: string): Promise<UserRecord | null>;
  findUserById(id: string): Promise<UserRecord | null>;
  listMemberships(userId: string): Promise<TeamMembershipRecord[]>;
  registerUserWithTeam(input: {
    email: string;
    passwordHash: string;
    name: string;
    teamName: string;
  }): Promise<{ user: UserRecord; team: TeamMembershipRecord }>;
  listKeysByTeam(teamId: string): Promise<VirtualKeyRecord[]>;
  listAllActiveKeys?(): Promise<VirtualKeyRecord[]>;
  findKeyById(id: string): Promise<VirtualKeyRecord | null>;
  createKey(input: CreateVirtualKeyInput): Promise<VirtualKeyRecord>;
  updateKey(
    id: string,
    teamId: string,
    patch: UpdateVirtualKeyPatch,
  ): Promise<VirtualKeyRecord | null>;
  revokeKey(id: string, teamId: string): Promise<VirtualKeyRecord | null>;
}

export function toVirtualKeyDTO(row: VirtualKeyRecord): VirtualKeyDTO {
  return {
    id: row.id,
    team_id: row.teamId,
    name: row.name,
    key_prefix: row.keyPrefix,
    status: row.status,
    spend_cap_micro:
      row.spendCapMicro === null ? null : row.spendCapMicro.toString(),
    spent_micro: row.spentMicro.toString(),
    allowed_models: row.allowedModels,
    rpm_limit: row.rpmLimit,
    tpm_limit: row.tpmLimit,
    pool_override_id: row.poolOverrideId,
    guardrail_config: row.guardrailConfig,
    turn_guard_override: row.turnGuardOverride,
    expires_at: toIsoOrNull(row.expiresAt),
    last_used_at: toIsoOrNull(row.lastUsedAt),
    created_at: row.createdAt.toISOString(),
  };
}

export function toVirtualKeySyncInput(
  row: VirtualKeyRecord,
): VirtualKeySyncInput {
  return {
    id: row.id,
    teamId: row.teamId,
    keyHash: row.keyHash,
    status: row.status,
    spendCapMicro: row.spendCapMicro,
    allowedModels: row.allowedModels,
    rpmLimit: row.rpmLimit,
    tpmLimit: row.tpmLimit,
    poolOverrideId: row.poolOverrideId,
    guardrailConfig: row.guardrailConfig,
    turnGuardOverride: row.turnGuardOverride,
    expiresAt: row.expiresAt,
  };
}

interface RawKeyDbRow {
  id: string;
  team_id: string;
  name: string;
  key_prefix: string;
  key_hash: string;
  status: VirtualKeyStatus;
  spend_cap_micro: string | bigint | null;
  spent_micro: string | bigint;
  allowed_models: string[] | string;
  rpm_limit: number;
  tpm_limit: number;
  pool_override_id: string | null;
  guardrail_config: GuardrailConfig | string;
  turn_guard_override: TurnGuardPolicy | string | null;
  expires_at: Date | string | null;
  last_used_at: Date | string | null;
  created_by: string | null;
  created_at: Date | string;
}

function parseJsonCol<T>(val: T | string): T {
  return typeof val === "string" ? (JSON.parse(val) as T) : val;
}

function toDateOrNull(val: Date | string | null): Date | null {
  if (!val) return null;
  return val instanceof Date ? val : new Date(val);
}

function mapKeyRow(row: RawKeyDbRow): VirtualKeyRecord {
  return {
    id: row.id,
    teamId: row.team_id,
    name: row.name,
    keyPrefix: row.key_prefix,
    keyHash: row.key_hash,
    status: row.status,
    spendCapMicro:
      row.spend_cap_micro === null ? null : BigInt(row.spend_cap_micro),
    spentMicro: BigInt(row.spent_micro),
    allowedModels: parseJsonCol<string[]>(row.allowed_models),
    rpmLimit: Number(row.rpm_limit),
    tpmLimit: Number(row.tpm_limit),
    poolOverrideId: row.pool_override_id,
    guardrailConfig: parseJsonCol<GuardrailConfig>(row.guardrail_config),
    turnGuardOverride:
      row.turn_guard_override === null
        ? null
        : parseJsonCol<TurnGuardPolicy>(row.turn_guard_override),
    expiresAt: toDateOrNull(row.expires_at),
    lastUsedAt: toDateOrNull(row.last_used_at),
    createdBy: row.created_by,
    createdAt: toDateOrNull(row.created_at) ?? new Date(),
  };
}

export class PostgresAuthRepository implements AuthRepository {
  constructor(private readonly sql: PgClient) {}

  async findUserByEmail(email: string): Promise<UserRecord | null> {
    const rows = await this.sql<
      { id: string; email: string; password_hash: string; name: string }[]
    >`
      SELECT id, email, password_hash, name
      FROM users
      WHERE email = ${email.toLowerCase()}
      LIMIT 1
    `;
    const row = rows[0];
    if (!row) return null;
    return {
      id: row.id,
      email: row.email,
      passwordHash: row.password_hash,
      name: row.name,
    };
  }

  async findUserById(id: string): Promise<UserRecord | null> {
    const rows = await this.sql<
      { id: string; email: string; password_hash: string; name: string }[]
    >`
      SELECT id, email, password_hash, name
      FROM users
      WHERE id = ${id}
      LIMIT 1
    `;
    const row = rows[0];
    if (!row) return null;
    return {
      id: row.id,
      email: row.email,
      passwordHash: row.password_hash,
      name: row.name,
    };
  }

  async listMemberships(userId: string): Promise<TeamMembershipRecord[]> {
    return this.sql<TeamMembershipRecord[]>`
      SELECT t.id, t.name, t.slug, tm.role
      FROM team_members tm
      INNER JOIN teams t ON t.id = tm.team_id
      WHERE tm.user_id = ${userId}
    `;
  }

  async registerUserWithTeam(input: {
    email: string;
    passwordHash: string;
    name: string;
    teamName: string;
  }): Promise<{ user: UserRecord; team: TeamMembershipRecord }> {
    return this.sql.begin(async (rawTx) => {
      const tx = rawTx as unknown as PgClient;
      const userRows = await tx<
        { id: string; email: string; password_hash: string; name: string }[]
      >`
        INSERT INTO users (email, password_hash, name)
        VALUES (${input.email.toLowerCase()}, ${input.passwordHash}, ${input.name})
        RETURNING id, email, password_hash, name
      `;
      const userRow = userRows[0];
      if (!userRow) throw new Error("Failed to insert user");

      const teamRows = await tx<
        { id: string; name: string; slug: string }[]
      >`
        INSERT INTO teams (name, slug, status)
        VALUES (${input.teamName}, ${slugifyTeamName(input.teamName)}, 'active')
        RETURNING id, name, slug
      `;
      const teamRow = teamRows[0];
      if (!teamRow) throw new Error("Failed to insert team");

      await tx`
        INSERT INTO team_members (team_id, user_id, role)
        VALUES (${teamRow.id}, ${userRow.id}, 'owner')
      `;

      await tx`
        INSERT INTO credit_accounts (team_id, account_code, account_type, currency, balance_micro)
        VALUES (${teamRow.id}, ${teamLiabilityAccountCode(teamRow.id)}, 'team_liability', 'USD', 0)
        ON CONFLICT (account_code) DO NOTHING
      `;

      await tx`
        INSERT INTO credit_accounts (team_id, account_code, account_type, currency, balance_micro)
        VALUES
          (NULL, ${SYSTEM_ACCOUNT_CODES.ASSET_CLEARING}, 'asset_clearing', 'USD', 0),
          (NULL, ${SYSTEM_ACCOUNT_CODES.USAGE_REVENUE}, 'usage_revenue', 'USD', 0)
        ON CONFLICT (account_code) DO NOTHING
      `;

      return {
        user: {
          id: userRow.id,
          email: userRow.email,
          passwordHash: userRow.password_hash,
          name: userRow.name,
        },
        team: {
          id: teamRow.id,
          name: teamRow.name,
          slug: teamRow.slug,
          role: "owner" as const,
        },
      };
    });
  }

  async listKeysByTeam(teamId: string): Promise<VirtualKeyRecord[]> {
    const rows = await this.sql<RawKeyDbRow[]>`
      SELECT *
      FROM virtual_keys
      WHERE team_id = ${teamId}
      ORDER BY created_at DESC
    `;
    return rows.map(mapKeyRow);
  }

  async listAllActiveKeys(): Promise<VirtualKeyRecord[]> {
    const rows = await this.sql<RawKeyDbRow[]>`
      SELECT *
      FROM virtual_keys
      WHERE status = 'active'
      ORDER BY created_at DESC
    `;
    return rows.map(mapKeyRow);
  }

  async findKeyById(id: string): Promise<VirtualKeyRecord | null> {
    const rows = await this.sql<RawKeyDbRow[]>`
      SELECT *
      FROM virtual_keys
      WHERE id = ${id}
      LIMIT 1
    `;
    return rows[0] ? mapKeyRow(rows[0]) : null;
  }

  async createKey(input: CreateVirtualKeyInput): Promise<VirtualKeyRecord> {
    const rows = await this.sql<RawKeyDbRow[]>`
      INSERT INTO virtual_keys (
        team_id, created_by, name, key_prefix, key_hash, status,
        spend_cap_micro, allowed_models, rpm_limit, tpm_limit,
        pool_override_id, guardrail_config, turn_guard_override, expires_at
      )
      VALUES (
        ${input.teamId},
        ${input.createdBy},
        ${input.name},
        ${input.keyPrefix},
        ${input.keyHash},
        'active',
        ${input.spendCapMicro === null ? null : input.spendCapMicro.toString()},
        ${JSON.stringify(input.allowedModels)}::jsonb,
        ${input.rpmLimit},
        ${input.tpmLimit},
        ${input.poolOverrideId},
        ${JSON.stringify(input.guardrailConfig)}::jsonb,
        ${input.turnGuardOverride === null ? null : JSON.stringify(input.turnGuardOverride)}::jsonb,
        ${input.expiresAt}
      )
      RETURNING *
    `;
    if (!rows[0]) throw new Error("Failed to insert virtual key");
    return mapKeyRow(rows[0]);
  }

  async updateKey(
    id: string,
    teamId: string,
    patch: UpdateVirtualKeyPatch,
  ): Promise<VirtualKeyRecord | null> {
    const existing = await this.findKeyById(id);
    if (!existing || existing.teamId !== teamId) return null;

    const nextSpendCap =
      patch.spendCapMicro !== undefined
        ? patch.spendCapMicro
        : existing.spendCapMicro;
    const nextTurnGuard =
      patch.turnGuardOverride !== undefined
        ? patch.turnGuardOverride
        : existing.turnGuardOverride;
    const nextExpires =
      patch.expiresAt !== undefined ? patch.expiresAt : existing.expiresAt;

    const rows = await this.sql<RawKeyDbRow[]>`
      UPDATE virtual_keys
      SET
        name = ${patch.name ?? existing.name},
        status = ${patch.status ?? existing.status},
        spend_cap_micro = ${nextSpendCap === null ? null : nextSpendCap.toString()},
        allowed_models = ${JSON.stringify(patch.allowedModels ?? existing.allowedModels)}::jsonb,
        rpm_limit = ${patch.rpmLimit ?? existing.rpmLimit},
        tpm_limit = ${patch.tpmLimit ?? existing.tpmLimit},
        pool_override_id = ${patch.poolOverrideId !== undefined ? patch.poolOverrideId : existing.poolOverrideId},
        guardrail_config = ${JSON.stringify(patch.guardrailConfig ?? existing.guardrailConfig)}::jsonb,
        turn_guard_override = ${nextTurnGuard === null ? null : JSON.stringify(nextTurnGuard)}::jsonb,
        expires_at = ${nextExpires},
        updated_at = NOW()
      WHERE id = ${id} AND team_id = ${teamId}
      RETURNING *
    `;
    return rows[0] ? mapKeyRow(rows[0]) : null;
  }

  async revokeKey(id: string, teamId: string): Promise<VirtualKeyRecord | null> {
    const rows = await this.sql<RawKeyDbRow[]>`
      UPDATE virtual_keys
      SET status = 'revoked', updated_at = NOW()
      WHERE id = ${id} AND team_id = ${teamId}
      RETURNING *
    `;
    return rows[0] ? mapKeyRow(rows[0]) : null;
  }
}
