import { describe, expect, test } from "bun:test";
import { getTableName } from "drizzle-orm";
import {
  LedgerInvariantError,
  decryptSecret,
  encryptSecret,
  maskSecret,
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
  });

  test("maskSecret hides key material", () => {
    expect(maskSecret("")).toBe("");
    expect(maskSecret("short")).toBe("****");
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
