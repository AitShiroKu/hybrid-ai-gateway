import { postDoubleEntryJournal, type Database } from "@gateway/db";
import {
  SYSTEM_ACCOUNT_CODES,
  teamLiabilityAccountCode,
  type LedgerEntryDTO,
  type TopupOrderDTO,
} from "@gateway/shared-types";
import { toIsoOrNull } from "../../lib/db-utils";
import { conflict, notFound } from "../../lib/errors";
import type { PgClient } from "../auth/repository";

export type TopupProvider = "stripe" | "promptpay";
export type TopupStatus = "pending" | "completed" | "failed" | "expired";
export type FiatCurrency = "USD" | "THB";

export interface TopupOrderRecord {
  id: string;
  teamId: string;
  userId: string | null;
  provider: TopupProvider;
  status: TopupStatus;
  amountMicro: bigint;
  fiatCurrency: FiatCurrency;
  fiatAmountMinor: bigint;
  fxRateMicroPerThb: bigint | null;
  idempotencyKey: string;
  providerEventId: string | null;
  providerSessionId: string | null;
  slipReference: string | null;
  qrPayload: string | null;
  checkoutUrl: string | null;
  expiresAt: Date | null;
  completedAt: Date | null;
  metadata: Record<string, unknown>;
  createdAt: Date;
  updatedAt: Date;
}

export interface LedgerEntryRecord {
  id: string;
  journalId: string;
  idempotencyKey: string;
  lineNo: number;
  creditAccountId: string;
  teamId: string | null;
  direction: "debit" | "credit";
  amountMicro: bigint;
  entryType: "topup" | "usage_charge" | "refund" | "adjustment" | "promo";
  referenceType: string | null;
  referenceId: string | null;
  description: string | null;
  createdAt: Date;
}

export interface CreateTopupOrderInput {
  id?: string;
  teamId: string;
  userId: string | null;
  provider: TopupProvider;
  amountMicro: bigint;
  fiatCurrency: FiatCurrency;
  fiatAmountMinor: bigint;
  fxRateMicroPerThb: bigint | null;
  idempotencyKey: string;
  providerSessionId?: string | null;
  qrPayload?: string | null;
  checkoutUrl?: string | null;
  expiresAt?: Date | null;
  metadata?: Record<string, unknown>;
}

export interface CompleteOrderInput {
  orderId: string;
  providerEventId?: string | null;
  slipReference?: string | null;
  description?: string;
  metadata?: Record<string, unknown>;
}

export interface CompleteOrderResult {
  order: TopupOrderRecord;
  duplicate: boolean;
  journalId: string;
  newTeamBalanceMicro: bigint;
}

export interface BillingRepository {
  getTeamBalanceMicro(teamId: string): Promise<bigint>;
  listAllTeamBalances?(): Promise<Array<{ teamId: string; balanceMicro: bigint }>>;
  listLedgerEntries(
    teamId: string,
    limit: number,
    offset: number,
  ): Promise<{ items: LedgerEntryRecord[]; total: number }>;
  listOrders(
    teamId: string,
    limit: number,
    offset: number,
  ): Promise<{ items: TopupOrderRecord[]; total: number }>;
  findOrderById(id: string): Promise<TopupOrderRecord | null>;
  findOrderByIdempotencyKey(key: string): Promise<TopupOrderRecord | null>;
  findOrderByProviderEventId(eventId: string): Promise<TopupOrderRecord | null>;
  findOrderBySlipReference(ref: string): Promise<TopupOrderRecord | null>;
  createOrder(input: CreateTopupOrderInput): Promise<TopupOrderRecord>;
  updateOrderSession(
    id: string,
    patch: {
      providerSessionId?: string | null;
      qrPayload?: string | null;
      checkoutUrl?: string | null;
      expiresAt?: Date | null;
      metadata?: Record<string, unknown>;
    },
  ): Promise<TopupOrderRecord | null>;
  completeOrderWithDoubleEntry(
    input: CompleteOrderInput,
  ): Promise<CompleteOrderResult>;
  listPendingPromptPayOrders(): Promise<TopupOrderRecord[]>;
  markOrderExpired(id: string): Promise<TopupOrderRecord | null>;
}

export function toTopupOrderDTO(row: TopupOrderRecord): TopupOrderDTO {
  return {
    id: row.id,
    team_id: row.teamId,
    provider: row.provider,
    status: row.status,
    amount_micro: row.amountMicro.toString(),
    fiat_currency: row.fiatCurrency,
    fiat_amount_minor: row.fiatAmountMinor.toString(),
    fx_rate_micro_per_thb:
      row.fxRateMicroPerThb === null ? null : row.fxRateMicroPerThb.toString(),
    idempotency_key: row.idempotencyKey,
    qr_payload: row.qrPayload,
    checkout_url: row.checkoutUrl,
    expires_at: toIsoOrNull(row.expiresAt),
    completed_at: toIsoOrNull(row.completedAt),
    created_at: row.createdAt.toISOString(),
  };
}

export function toLedgerEntryDTO(row: LedgerEntryRecord): LedgerEntryDTO {
  return {
    id: row.id,
    journal_id: row.journalId,
    idempotency_key: row.idempotencyKey,
    line_no: row.lineNo,
    credit_account_id: row.creditAccountId,
    direction: row.direction,
    amount_micro: row.amountMicro.toString(),
    entry_type: row.entryType,
    reference_type: row.referenceType,
    reference_id: row.referenceId,
    description: row.description,
    created_at: row.createdAt.toISOString(),
  };
}

function parseJsonCol<T>(val: T | string): T {
  return typeof val === "string" ? (JSON.parse(val) as T) : val;
}

function toDateOrNull(val: Date | string | null): Date | null {
  if (!val) return null;
  return val instanceof Date ? val : new Date(val);
}

function mapOrder(r: Record<string, unknown>): TopupOrderRecord {
  return {
    id: r.id as string,
    teamId: r.team_id as string,
    userId: (r.user_id as string | null) ?? null,
    provider: r.provider as TopupProvider,
    status: r.status as TopupStatus,
    amountMicro: BigInt(r.amount_micro as string | bigint),
    fiatCurrency: r.fiat_currency as FiatCurrency,
    fiatAmountMinor: BigInt(r.fiat_amount_minor as string | bigint),
    fxRateMicroPerThb:
      r.fx_rate_micro_per_thb === null || r.fx_rate_micro_per_thb === undefined
        ? null
        : BigInt(r.fx_rate_micro_per_thb as string | bigint),
    idempotencyKey: r.idempotency_key as string,
    providerEventId: (r.provider_event_id as string | null) ?? null,
    providerSessionId: (r.provider_session_id as string | null) ?? null,
    slipReference: (r.slip_reference as string | null) ?? null,
    qrPayload: (r.qr_payload as string | null) ?? null,
    checkoutUrl: (r.checkout_url as string | null) ?? null,
    expiresAt: toDateOrNull(r.expires_at as Date | string | null),
    completedAt: toDateOrNull(r.completed_at as Date | string | null),
    metadata: parseJsonCol<Record<string, unknown>>(
      (r.metadata as Record<string, unknown> | string) ?? {},
    ),
    createdAt: toDateOrNull(r.created_at as Date | string) ?? new Date(),
    updatedAt: toDateOrNull(r.updated_at as Date | string) ?? new Date(),
  };
}

function mapLedgerEntry(r: Record<string, unknown>): LedgerEntryRecord {
  return {
    id: r.id as string,
    journalId: r.journal_id as string,
    idempotencyKey: r.idempotency_key as string,
    lineNo: Number(r.line_no),
    creditAccountId: r.credit_account_id as string,
    teamId: (r.team_id as string | null) ?? null,
    direction: r.direction as "debit" | "credit",
    amountMicro: BigInt(r.amount_micro as string | bigint),
    entryType: r.entry_type as LedgerEntryRecord["entryType"],
    referenceType: (r.reference_type as string | null) ?? null,
    referenceId: (r.reference_id as string | null) ?? null,
    description: (r.description as string | null) ?? null,
    createdAt: toDateOrNull(r.created_at as Date | string) ?? new Date(),
  };
}

export class PostgresBillingRepository implements BillingRepository {
  constructor(
    private readonly db: Database,
    private readonly sql: PgClient,
  ) {}

  private async ensureAccount(
    accountCode: string,
    accountType: "asset_clearing" | "team_liability",
    teamId: string | null,
  ): Promise<{ id: string; balanceMicro: bigint }> {
    await this.sql`
      INSERT INTO credit_accounts (team_id, account_code, account_type, currency, balance_micro)
      VALUES (${teamId}, ${accountCode}, ${accountType}, 'USD', 0)
      ON CONFLICT (account_code) DO NOTHING
    `;
    const rows = await this.sql<{ id: string; balance_micro: string | bigint }[]>`
      SELECT id, balance_micro
      FROM credit_accounts
      WHERE account_code = ${accountCode}
      LIMIT 1
    `;
    const row = rows[0];
    if (!row) {
      throw new Error(`Unable to ensure credit account ${accountCode}`);
    }
    return { id: row.id, balanceMicro: BigInt(row.balance_micro) };
  }

  async getTeamBalanceMicro(teamId: string): Promise<bigint> {
    const account = await this.ensureAccount(
      teamLiabilityAccountCode(teamId),
      "team_liability",
      teamId,
    );
    return account.balanceMicro;
  }

  async listAllTeamBalances(): Promise<
    Array<{ teamId: string; balanceMicro: bigint }>
  > {
    const rows = await this.sql<
      { team_id: string; balance_micro: string | bigint }[]
    >`
      SELECT team_id, balance_micro
      FROM credit_accounts
      WHERE account_type = 'team_liability'
        AND team_id IS NOT NULL
    `;
    return rows.map((r) => ({
      teamId: r.team_id,
      balanceMicro: BigInt(r.balance_micro),
    }));
  }

  async listLedgerEntries(
    teamId: string,
    limit: number,
    offset: number,
  ): Promise<{ items: LedgerEntryRecord[]; total: number }> {
    const [rows, countRows] = await Promise.all([
      this.sql<Record<string, unknown>[]>`
        SELECT
          id, journal_id, idempotency_key, line_no, credit_account_id, team_id,
          direction, amount_micro, entry_type, reference_type, reference_id,
          description, created_at
        FROM ledger_entries
        WHERE team_id = ${teamId}
        ORDER BY created_at DESC, line_no ASC
        LIMIT ${limit}
        OFFSET ${offset}
      `,
      this.sql<{ total: number }[]>`
        SELECT count(*)::int AS total
        FROM ledger_entries
        WHERE team_id = ${teamId}
      `,
    ]);
    return {
      items: rows.map(mapLedgerEntry),
      total: countRows[0]?.total ?? 0,
    };
  }

  async listOrders(
    teamId: string,
    limit: number,
    offset: number,
  ): Promise<{ items: TopupOrderRecord[]; total: number }> {
    const [rows, countRows] = await Promise.all([
      this.sql<Record<string, unknown>[]>`
        SELECT *
        FROM topup_orders
        WHERE team_id = ${teamId}
        ORDER BY created_at DESC
        LIMIT ${limit}
        OFFSET ${offset}
      `,
      this.sql<{ total: number }[]>`
        SELECT count(*)::int AS total
        FROM topup_orders
        WHERE team_id = ${teamId}
      `,
    ]);
    return {
      items: rows.map(mapOrder),
      total: countRows[0]?.total ?? 0,
    };
  }

  async findOrderById(id: string): Promise<TopupOrderRecord | null> {
    const rows = await this.sql<Record<string, unknown>[]>`
      SELECT * FROM topup_orders WHERE id = ${id} LIMIT 1
    `;
    return rows[0] ? mapOrder(rows[0]) : null;
  }

  async findOrderByIdempotencyKey(
    key: string,
  ): Promise<TopupOrderRecord | null> {
    const rows = await this.sql<Record<string, unknown>[]>`
      SELECT * FROM topup_orders WHERE idempotency_key = ${key} LIMIT 1
    `;
    return rows[0] ? mapOrder(rows[0]) : null;
  }

  async findOrderByProviderEventId(
    eventId: string,
  ): Promise<TopupOrderRecord | null> {
    const rows = await this.sql<Record<string, unknown>[]>`
      SELECT * FROM topup_orders WHERE provider_event_id = ${eventId} LIMIT 1
    `;
    return rows[0] ? mapOrder(rows[0]) : null;
  }

  async findOrderBySlipReference(ref: string): Promise<TopupOrderRecord | null> {
    const rows = await this.sql<Record<string, unknown>[]>`
      SELECT * FROM topup_orders WHERE slip_reference = ${ref} LIMIT 1
    `;
    return rows[0] ? mapOrder(rows[0]) : null;
  }

  async createOrder(input: CreateTopupOrderInput): Promise<TopupOrderRecord> {
    const id = input.id ?? crypto.randomUUID();
    const rows = await this.sql<Record<string, unknown>[]>`
      INSERT INTO topup_orders (
        id, team_id, user_id, provider, status, amount_micro,
        fiat_currency, fiat_amount_minor, fx_rate_micro_per_thb,
        idempotency_key, provider_session_id, qr_payload, checkout_url,
        expires_at, metadata
      ) VALUES (
        ${id},
        ${input.teamId},
        ${input.userId},
        ${input.provider},
        'pending',
        ${input.amountMicro.toString()},
        ${input.fiatCurrency},
        ${input.fiatAmountMinor.toString()},
        ${input.fxRateMicroPerThb === null ? null : input.fxRateMicroPerThb.toString()},
        ${input.idempotencyKey},
        ${input.providerSessionId ?? null},
        ${input.qrPayload ?? null},
        ${input.checkoutUrl ?? null},
        ${input.expiresAt ?? null},
        ${JSON.stringify(input.metadata ?? {})}::jsonb
      )
      RETURNING *
    `;
    if (!rows[0]) throw new Error("Failed to insert top-up order");
    return mapOrder(rows[0]);
  }

  async updateOrderSession(
    id: string,
    patch: {
      providerSessionId?: string | null;
      qrPayload?: string | null;
      checkoutUrl?: string | null;
      expiresAt?: Date | null;
      metadata?: Record<string, unknown>;
    },
  ): Promise<TopupOrderRecord | null> {
    const existing = await this.findOrderById(id);
    if (!existing) return null;
    const rows = await this.sql<Record<string, unknown>[]>`
      UPDATE topup_orders
      SET
        provider_session_id = ${patch.providerSessionId !== undefined ? patch.providerSessionId : existing.providerSessionId},
        qr_payload = ${patch.qrPayload !== undefined ? patch.qrPayload : existing.qrPayload},
        checkout_url = ${patch.checkoutUrl !== undefined ? patch.checkoutUrl : existing.checkoutUrl},
        expires_at = ${patch.expiresAt !== undefined ? patch.expiresAt : existing.expiresAt},
        metadata = ${JSON.stringify(patch.metadata ?? existing.metadata)}::jsonb,
        updated_at = NOW()
      WHERE id = ${id}
      RETURNING *
    `;
    return rows[0] ? mapOrder(rows[0]) : null;
  }

  async completeOrderWithDoubleEntry(
    input: CompleteOrderInput,
  ): Promise<CompleteOrderResult> {
    if (input.providerEventId) {
      const seenEvent = await this.findOrderByProviderEventId(
        input.providerEventId,
      );
      if (seenEvent) {
        const bal = await this.getTeamBalanceMicro(seenEvent.teamId);
        return {
          order: seenEvent,
          duplicate: true,
          journalId: "",
          newTeamBalanceMicro: bal,
        };
      }
    }
    if (input.slipReference) {
      const seenSlip = await this.findOrderBySlipReference(input.slipReference);
      if (seenSlip && seenSlip.id !== input.orderId) {
        throw conflict(
          "Slip reference has already been used for another order",
          "SLIP_ALREADY_USED",
        );
      }
      if (seenSlip && seenSlip.status === "completed") {
        const bal = await this.getTeamBalanceMicro(seenSlip.teamId);
        return {
          order: seenSlip,
          duplicate: true,
          journalId: "",
          newTeamBalanceMicro: bal,
        };
      }
    }

    const order = await this.findOrderById(input.orderId);
    if (!order) {
      throw notFound("Top-up order not found");
    }
    if (order.status === "completed") {
      const bal = await this.getTeamBalanceMicro(order.teamId);
      return {
        order,
        duplicate: true,
        journalId: "",
        newTeamBalanceMicro: bal,
      };
    }

    const clearingAcc = await this.ensureAccount(
      SYSTEM_ACCOUNT_CODES.ASSET_CLEARING,
      "asset_clearing",
      null,
    );
    const teamAcc = await this.ensureAccount(
      teamLiabilityAccountCode(order.teamId),
      "team_liability",
      order.teamId,
    );

    const journalResult = await postDoubleEntryJournal(this.db, {
      idempotencyKey: `topup:${order.provider}:${order.id}`,
      lines: [
        {
          creditAccountId: clearingAcc.id,
          teamId: null,
          direction: "debit",
          amountMicro: order.amountMicro,
          entryType: "topup",
          referenceType: "topup_order",
          referenceId: order.id,
          description: input.description ?? `${order.provider} top-up clearing`,
          metadata: input.metadata ?? {},
        },
        {
          creditAccountId: teamAcc.id,
          teamId: order.teamId,
          direction: "credit",
          amountMicro: order.amountMicro,
          entryType: "topup",
          referenceType: "topup_order",
          referenceId: order.id,
          description: input.description ?? `${order.provider} top-up credit`,
          metadata: input.metadata ?? {},
        },
      ],
    });

    const mergedMeta = { ...order.metadata, ...(input.metadata ?? {}) };
    const updatedRows = await this.sql<Record<string, unknown>[]>`
      UPDATE topup_orders
      SET
        status = 'completed',
        provider_event_id = ${input.providerEventId ?? order.providerEventId},
        slip_reference = ${input.slipReference ?? order.slipReference},
        completed_at = NOW(),
        metadata = ${JSON.stringify(mergedMeta)}::jsonb,
        updated_at = NOW()
      WHERE id = ${order.id}
      RETURNING *
    `;

    const newBalance =
      journalResult.updatedBalances[teamAcc.id] ??
      (await this.getTeamBalanceMicro(order.teamId));

    return {
      order: updatedRows[0] ? mapOrder(updatedRows[0]) : order,
      duplicate: journalResult.duplicate,
      journalId: journalResult.journalId,
      newTeamBalanceMicro: newBalance,
    };
  }

  async listPendingPromptPayOrders(): Promise<TopupOrderRecord[]> {
    const rows = await this.sql<Record<string, unknown>[]>`
      SELECT *
      FROM topup_orders
      WHERE provider = 'promptpay'
        AND status = 'pending'
        AND expires_at < NOW()
    `;
    return rows.map(mapOrder);
  }

  async markOrderExpired(id: string): Promise<TopupOrderRecord | null> {
    const rows = await this.sql<Record<string, unknown>[]>`
      UPDATE topup_orders
      SET status = 'expired', updated_at = NOW()
      WHERE id = ${id} AND status = 'pending'
      RETURNING *
    `;
    return rows[0] ? mapOrder(rows[0]) : null;
  }
}
