import { describe, expect, test } from "bun:test";
import { getTableName } from "drizzle-orm";
import {
  type Database,
  LedgerInvariantError,
  decryptSecret,
  encryptSecret,
  isIdempotencyUniqueViolation,
  maskSecret,
  postDoubleEntryJournal,
  schema,
  signedBalanceDeltaMicro,
  validateJournalLines,
} from "./index";

const TEST_KEY =
  "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const OTHER_KEY =
  "fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210";

describe("AES-256-GCM secret crypto", () => {
  test("round-trips secrets in enc:v1:<nonce-hex>:<ciphertext+tag-hex> format", () => {
    const secret = "sk-proj-super-secret-api-key-123456";
    const encrypted = encryptSecret(secret, TEST_KEY);
    expect(encrypted.startsWith("enc:v1:")).toBe(true);
    const parts = encrypted.slice("enc:v1:".length).split(":");
    expect(parts.length).toBe(2);
    expect(parts[0]!.length).toBe(24); // 12-byte nonce
    expect(decryptSecret(encrypted, TEST_KEY)).toBe(secret);

    // Nonce uniqueness
    const encrypted2 = encryptSecret(secret, TEST_KEY);
    expect(encrypted2).not.toBe(encrypted);
    expect(decryptSecret(encrypted2, TEST_KEY)).toBe(secret);
  });

  test("rejects wrong key and tampered ciphertext", () => {
    const encrypted = encryptSecret("sk-tamper-test", TEST_KEY);
    expect(() => decryptSecret(encrypted, OTHER_KEY)).toThrow();

    const lastChar = encrypted.endsWith("0") ? "1" : "0";
    const tampered = encrypted.slice(0, -1) + lastChar;
    expect(() => decryptSecret(tampered, TEST_KEY)).toThrow();
    expect(() => decryptSecret("plaintext", TEST_KEY)).toThrow();
    expect(() => encryptSecret("x", "short")).toThrow();
    expect(() =>
      decryptSecret(`enc:v1:${"a".repeat(23)}:${"b".repeat(32)}`, TEST_KEY),
    ).toThrow("Encrypted secret hex fields must have even length");
    expect(() =>
      decryptSecret(`enc:v1:${"a".repeat(24)}:${"b".repeat(33)}`, TEST_KEY),
    ).toThrow("Encrypted secret hex fields must have even length");
  });

  test("maskSecret hides key material", () => {
    expect(maskSecret("")).toBe("");
    for (let len = 1; len <= 12; len += 1) {
      expect(maskSecret("a".repeat(len))).toBe("****");
    }
    expect(maskSecret("1234567890123")).toBe("1234...0123");
    expect(maskSecret("sk-1234567890abcd")).toBe("sk-1...abcd");
  });
});

describe("double-entry ledger invariants", () => {
  const acctA = "11111111-1111-4111-8111-111111111111";
  const acctB = "22222222-2222-4222-8222-222222222222";

  test("accepts balanced multi-line journals", () => {
    const res = validateJournalLines({
      idempotencyKey: "topup:ord_1",
      lines: [
        {
          creditAccountId: acctA,
          direction: "debit",
          amountMicro: 10_000_000n,
          entryType: "topup",
        },
        {
          creditAccountId: acctB,
          direction: "credit",
          amountMicro: 10_000_000n,
          entryType: "topup",
        },
      ],
    });
    expect(res.totalDebitsMicro).toBe(10_000_000n);
    expect(res.totalCreditsMicro).toBe(10_000_000n);
  });

  test("rejects unbalanced journals, non-positive amounts, <2 lines, empty idempotency key", () => {
    expect(() =>
      validateJournalLines({
        idempotencyKey: "unbalanced:1",
        lines: [
          {
            creditAccountId: acctA,
            direction: "debit",
            amountMicro: 500n,
            entryType: "usage_charge",
          },
          {
            creditAccountId: acctB,
            direction: "credit",
            amountMicro: 499n,
            entryType: "usage_charge",
          },
        ],
      }),
    ).toThrow(LedgerInvariantError);

    expect(() =>
      validateJournalLines({
        idempotencyKey: "zero:1",
        lines: [
          {
            creditAccountId: acctA,
            direction: "debit",
            amountMicro: 0n,
            entryType: "topup",
          },
          {
            creditAccountId: acctB,
            direction: "credit",
            amountMicro: 0n,
            entryType: "topup",
          },
        ],
      }),
    ).toThrow(LedgerInvariantError);

    expect(() =>
      validateJournalLines({
        idempotencyKey: "",
        lines: [
          {
            creditAccountId: acctA,
            direction: "debit",
            amountMicro: 1n,
            entryType: "topup",
          },
          {
            creditAccountId: acctB,
            direction: "credit",
            amountMicro: 1n,
            entryType: "topup",
          },
        ],
      }),
    ).toThrow(LedgerInvariantError);

    expect(() =>
      validateJournalLines({
        idempotencyKey: "one:1",
        lines: [
          {
            creditAccountId: acctA,
            direction: "debit",
            amountMicro: 1n,
            entryType: "topup",
          },
        ],
      }),
    ).toThrow(LedgerInvariantError);
  });

  test("signedBalanceDeltaMicro applies normal balance sign convention", () => {
    expect(signedBalanceDeltaMicro("asset_clearing", "debit", 100n)).toBe(100n);
    expect(signedBalanceDeltaMicro("asset_clearing", "credit", 100n)).toBe(-100n);
    expect(signedBalanceDeltaMicro("team_liability", "credit", 100n)).toBe(100n);
    expect(signedBalanceDeltaMicro("team_liability", "debit", 100n)).toBe(-100n);
    expect(signedBalanceDeltaMicro("usage_revenue", "credit", 50n)).toBe(50n);
    expect(signedBalanceDeltaMicro("promo_expense", "debit", 50n)).toBe(50n);
  });

  test("isIdempotencyUniqueViolation matches ledger idempotency 23505 errors only", () => {
    expect(
      isIdempotencyUniqueViolation({
        code: "23505",
        constraint_name: "ledger_entries_idem_line_uidx",
      }),
    ).toBe(true);
    expect(
      isIdempotencyUniqueViolation({
        cause: {
          code: "23505",
          constraint: "ledger_entries_idem_line_uidx",
        },
      }),
    ).toBe(true);
    expect(isIdempotencyUniqueViolation({ code: "23505" })).toBe(true);
    expect(
      isIdempotencyUniqueViolation({
        cause: { cause: { cause: { cause: { code: "23505" } } } },
      }),
    ).toBe(true);
    expect(
      isIdempotencyUniqueViolation({
        cause: { cause: { cause: { cause: { cause: { code: "23505" } } } } },
      }),
    ).toBe(false);

    expect(isIdempotencyUniqueViolation({ code: "23503" })).toBe(false);
    expect(
      isIdempotencyUniqueViolation({
        code: "23505",
        constraint_name: "credit_accounts_code_uidx",
      }),
    ).toBe(false);
    expect(isIdempotencyUniqueViolation(null)).toBe(false);
    expect(isIdempotencyUniqueViolation("23505")).toBe(false);
  });

  test("postDoubleEntryJournal handles concurrent 23505 outside transaction and re-throws unrelated errors", async () => {
    const existingJournalId = "33333333-3333-4333-8333-333333333333";
    const input = {
      idempotencyKey: "topup:race_1",
      lines: [
        {
          creditAccountId: acctA,
          direction: "debit" as const,
          amountMicro: 25_000n,
          entryType: "topup" as const,
        },
        {
          creditAccountId: acctB,
          direction: "credit" as const,
          amountMicro: 25_000n,
          entryType: "topup" as const,
        },
      ],
    };

    const makeFakeDb = (err: unknown, existingRows: Array<{ journalId: string }>) => {
      let selectCalls = 0;
      const fakeDb = {
        transaction: async () => {
          throw err;
        },
        select: () => {
          selectCalls += 1;
          return {
            from: () => ({
              where: () => ({
                limit: async () => existingRows,
              }),
            }),
          };
        },
      } as unknown as Database;
      return { fakeDb, getSelectCalls: () => selectCalls };
    };

    const directRace = makeFakeDb(
      { code: "23505", constraint_name: "ledger_entries_idem_line_uidx" },
      [{ journalId: existingJournalId }],
    );
    expect(await postDoubleEntryJournal(directRace.fakeDb, input)).toEqual({
      journalId: existingJournalId,
      duplicate: true,
      totalMicro: 25_000n,
      updatedBalances: {},
    });
    expect(directRace.getSelectCalls()).toBe(1);

    const nestedRace = makeFakeDb(
      new Error("Failed query", {
        cause: {
          code: "23505",
          constraint: "ledger_entries_idem_line_uidx",
        },
      }),
      [{ journalId: existingJournalId }],
    );
    expect(await postDoubleEntryJournal(nestedRace.fakeDb, input)).toEqual({
      journalId: existingJournalId,
      duplicate: true,
      totalMicro: 25_000n,
      updatedBalances: {},
    });
    expect(nestedRace.getSelectCalls()).toBe(1);

    const emptyLookupRace = makeFakeDb(
      { code: "23505", constraint_name: "ledger_entries_idem_line_uidx" },
      [],
    );
    expect(await postDoubleEntryJournal(emptyLookupRace.fakeDb, input)).toEqual({
      journalId: "",
      duplicate: true,
      totalMicro: 25_000n,
      updatedBalances: {},
    });
    expect(emptyLookupRace.getSelectCalls()).toBe(1);

    const fkError = { code: "23503", constraint_name: "ledger_entries_credit_account_id_fkey" };
    const fkDb = makeFakeDb(fkError, [{ journalId: existingJournalId }]);
    await expect(postDoubleEntryJournal(fkDb.fakeDb, input)).rejects.toBe(fkError);
    expect(fkDb.getSelectCalls()).toBe(0);

    const otherUniqueError = {
      code: "23505",
      constraint_name: "credit_accounts_code_uidx",
    };
    const otherUniqueDb = makeFakeDb(otherUniqueError, [{ journalId: existingJournalId }]);
    await expect(postDoubleEntryJournal(otherUniqueDb.fakeDb, input)).rejects.toBe(
      otherUniqueError,
    );
    expect(otherUniqueDb.getSelectCalls()).toBe(0);
  });
});

describe("Drizzle schema completeness", () => {
  test("exports all 12 canonical tables", () => {
    const names: string[] = Object.values(schema)
      .map((table): string => getTableName(table))
      .sort();
    expect(names).toEqual(
      [
        "credit_accounts",
        "ledger_entries",
        "proxies",
        "request_logs",
        "team_members",
        "teams",
        "topup_orders",
        "turn_guard_policies",
        "upstream_accounts",
        "upstream_pools",
        "users",
        "virtual_keys",
      ].sort(),
    );
  });
});
