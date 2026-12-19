import { randomUUID } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import type { Database } from "./client";
import { creditAccounts, ledgerEntries } from "./schema";

export type LedgerDirection = "debit" | "credit";
export type LedgerEntryType =
  | "topup"
  | "usage_charge"
  | "refund"
  | "adjustment"
  | "promo";
export type CreditAccountType =
  | "asset_clearing"
  | "team_liability"
  | "usage_revenue"
  | "promo_expense"
  | "adjustment";

export interface JournalLineInput {
  creditAccountId: string;
  teamId?: string | null;
  direction: LedgerDirection;
  amountMicro: bigint;
  entryType: LedgerEntryType;
  referenceType?: string | null;
  referenceId?: string | null;
  description?: string | null;
  metadata?: Record<string, unknown>;
}

export interface PostJournalInput {
  idempotencyKey: string;
  journalId?: string;
  lines: JournalLineInput[];
}

export interface JournalValidationResult {
  totalDebitsMicro: bigint;
  totalCreditsMicro: bigint;
}

export class LedgerInvariantError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LedgerInvariantError";
  }
}

/**
 * Normal-balance sign convention:
 * - Debit-normal (asset_clearing, promo_expense): debit increases balance, credit decreases.
 * - Credit-normal (team_liability, usage_revenue, adjustment): credit increases balance, debit decreases.
 * Under this convention, team:{id}:liability.balance_micro directly equals spendable USD balance.
 */
export function signedBalanceDeltaMicro(
  accountType: CreditAccountType,
  direction: LedgerDirection,
  amountMicro: bigint,
): bigint {
  if (amountMicro <= 0n) {
    throw new LedgerInvariantError("amountMicro must be strictly positive");
  }
  const isDebitNormal =
    accountType === "asset_clearing" || accountType === "promo_expense";
  if (isDebitNormal) {
    return direction === "debit" ? amountMicro : -amountMicro;
  }
  return direction === "credit" ? amountMicro : -amountMicro;
}

/**
 * Pure validator enforcing strict double-entry invariants:
 * - Non-empty idempotencyKey
 * - At least 2 lines
 * - Every line amountMicro > 0n
 * - SUM(debits) === SUM(credits)
 */
export function validateJournalLines(
  input: PostJournalInput,
): JournalValidationResult {
  if (!input.idempotencyKey || input.idempotencyKey.trim().length === 0) {
    throw new LedgerInvariantError("idempotencyKey must be non-empty");
  }
  if (input.lines.length < 2) {
    throw new LedgerInvariantError(
      "A double-entry journal must contain at least 2 lines",
    );
  }

  let totalDebitsMicro = 0n;
  let totalCreditsMicro = 0n;

  for (let i = 0; i < input.lines.length; i++) {
    const line = input.lines[i]!;
    if (line.amountMicro <= 0n) {
      throw new LedgerInvariantError(
        `Journal line ${i} amountMicro must be > 0n (got ${line.amountMicro})`,
      );
    }
    if (line.direction === "debit") {
      totalDebitsMicro += line.amountMicro;
    } else if (line.direction === "credit") {
      totalCreditsMicro += line.amountMicro;
    } else {
      throw new LedgerInvariantError(
        `Journal line ${i} has invalid direction: ${String(line.direction)}`,
      );
    }
  }

  if (totalDebitsMicro !== totalCreditsMicro) {
    throw new LedgerInvariantError(
      `Unbalanced journal: debits (${totalDebitsMicro}) !== credits (${totalCreditsMicro})`,
    );
  }

  return { totalDebitsMicro, totalCreditsMicro };
}

export interface PostJournalResult {
  journalId: string;
  duplicate: boolean;
  totalMicro: bigint;
  updatedBalances: Record<string, bigint>;
}

/**
 * Atomically posts a balanced double-entry journal and updates affected credit_accounts.
 * Short-circuits cleanly if idempotencyKey was already posted.
 */
export async function postDoubleEntryJournal(
  db: Database,
  input: PostJournalInput,
): Promise<PostJournalResult> {
  const { totalDebitsMicro } = validateJournalLines(input);

  return db.transaction(async (tx) => {
    const existing = await tx
      .select({ journalId: ledgerEntries.journalId })
      .from(ledgerEntries)
      .where(
        and(
          eq(ledgerEntries.idempotencyKey, input.idempotencyKey),
          eq(ledgerEntries.lineNo, 0),
        ),
      )
      .limit(1);

    if (existing.length > 0) {
      return {
        journalId: existing[0]!.journalId,
        duplicate: true,
        totalMicro: totalDebitsMicro,
        updatedBalances: {},
      };
    }

    const journalId = input.journalId ?? randomUUID();

    // Lock involved accounts in deterministic ID order to avoid deadlocks.
    const accountIds = [
      ...new Set(input.lines.map((l) => l.creditAccountId)),
    ].sort();
    const accounts = await tx
      .select()
      .from(creditAccounts)
      .where(inArray(creditAccounts.id, accountIds))
      .orderBy(creditAccounts.id)
      .for("update");

    const accountMap = new Map(accounts.map((a) => [a.id, a]));
    for (const id of accountIds) {
      if (!accountMap.has(id)) {
        throw new LedgerInvariantError(`Credit account not found: ${id}`);
      }
    }

    await tx.insert(ledgerEntries).values(
      input.lines.map((line, lineNo) => ({
        journalId,
        idempotencyKey: input.idempotencyKey,
        lineNo,
        creditAccountId: line.creditAccountId,
        teamId: line.teamId ?? null,
        direction: line.direction,
        amountMicro: line.amountMicro,
        entryType: line.entryType,
        referenceType: line.referenceType ?? null,
        referenceId: line.referenceId ?? null,
        description: line.description ?? null,
        metadata: line.metadata ?? {},
      })),
    );

    const deltas = new Map<string, bigint>();
    for (const line of input.lines) {
      const account = accountMap.get(line.creditAccountId)!;
      const delta = signedBalanceDeltaMicro(
        account.accountType,
        line.direction,
        line.amountMicro,
      );
      deltas.set(
        account.id,
        (deltas.get(account.id) ?? 0n) + delta,
      );
    }

    const updatedBalances: Record<string, bigint> = {};
    for (const accountId of accountIds) {
      const delta = deltas.get(accountId) ?? 0n;
      const [updated] = await tx
        .update(creditAccounts)
        .set({
          balanceMicro: sql`${creditAccounts.balanceMicro} + ${delta}`,
          version: sql`${creditAccounts.version} + 1`,
          updatedAt: new Date(),
        })
        .where(eq(creditAccounts.id, accountId))
        .returning({ balanceMicro: creditAccounts.balanceMicro });
      if (updated) {
        updatedBalances[accountId] = updated.balanceMicro;
      }
    }

    return {
      journalId,
      duplicate: false,
      totalMicro: totalDebitsMicro,
      updatedBalances,
    };
  });
}
