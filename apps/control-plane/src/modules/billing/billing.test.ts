import { createHmac } from "node:crypto";
import { describe, expect, it } from "bun:test";
import { validateJournalLines } from "@gateway/db";
import { signAuthJwt } from "../../lib/auth-guard";
import type { ControlPlaneConfig } from "../../lib/config";
import { formatSatangDecimal } from "../../lib/db-utils";
import { conflict, notFound } from "../../lib/errors";
import { RedisSyncService, type RedisStore } from "../../lib/redis-sync";
import {
  buildPromptPayPayload,
  crc16Ccitt,
  createPromptPayProvider,
  GbPrimePromptPayProvider,
  matchesPromptPayReceiver,
  OmisePromptPayProvider,
  parseSlipTransferTimestamp,
  parseThbDecimalToSatang,
  SlipOkVerifierProvider,
  type PaymentProvider,
} from "./promptpay";
import { encodeQrMatrix, renderQrSvg } from "./qr";
import type {
  BillingRepository,
  CompleteOrderInput,
  CompleteOrderResult,
  CreateTopupOrderInput,
  LedgerEntryRecord,
  TopupOrderRecord,
} from "./repository";
import { createBillingRoutes, reconcilePendingPromptPayOrders } from "./routes";
import { verifyStripeWebhookSignature } from "./stripe";

const TEST_CONFIG: ControlPlaneConfig = {
  port: 3001,
  databaseUrl: "postgres://unused",
  redisUrl: "redis://unused",
  jwtSecret: "test-jwt-secret-with-at-least-32-characters!!",
  jwtExpiresIn: "24h",
  internalServiceSecret: "test-internal-secret-with-32-characters!!!!",
  secretEncryptionKey:
    "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
  gatewayPublicUrl: "http://localhost:8080",
  controlPlanePublicUrl: "http://localhost:3001",
  stripeSecretKey: "sk_test_replace_me",
  stripeWebhookSecret: "whsec_test_secret_123",
  stripeApiBase: "https://api.stripe.com",
  stripeWebhookToleranceSeconds: 300,
  promptPayProvider: "mock",
  promptPayReceiverId: "0812345678",
  promptPayWebhookSecret: "pp_webhook_secret_123",
  promptPayQrTtlSeconds: 900,
  slipOkApiKey: "",
  slipOkBranchId: "",
  slipOkApiBase: "https://api.slipok.com/api/line/apikey",
  omiseSecretKey: "",
  omiseApiBase: "https://api.omise.co",
  gbPrimeToken: "",
  gbPrimeApiBase: "https://api.gbprimepay.com",
  thbToMicroUsdRate: 28_500n, // 1 THB = $0.028500
  corsOrigins: true,
  allowMockBilling: true,
};

function createMockRedis() {
  const hashes = new Map<string, Record<string, string>>();
  const events: Array<{ channel: string; payload: Record<string, unknown> }> = [];
  let seq = 0;
  const store: RedisStore = {
    async set() {},
    async del() {},
    async hset(key, fields) {
      hashes.set(key, { ...(hashes.get(key) ?? {}), ...fields });
    },
    async hsetnx(key, field, value) {
      const cur = hashes.get(key) ?? {};
      if (!(field in cur)) {
        cur[field] = value;
        hashes.set(key, cur);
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
  return { store, hashes, events };
}

class InMemoryBillingRepo implements BillingRepository {
  orders = new Map<string, TopupOrderRecord>();
  ledger: LedgerEntryRecord[] = [];
  balances = new Map<string, bigint>();
  clearingBalance = 0n;
  private postedIdemKeys = new Set<string>();

  async getTeamBalanceMicro(teamId: string): Promise<bigint> {
    return this.balances.get(teamId) ?? 0n;
  }

  async listLedgerEntries(teamId: string, limit: number, offset: number) {
    const items = this.ledger.filter((e) => e.teamId === teamId);
    return { items: items.slice(offset, offset + limit), total: items.length };
  }

  async listOrders(teamId: string, limit: number, offset: number) {
    const items = [...this.orders.values()].filter((o) => o.teamId === teamId);
    return { items: items.slice(offset, offset + limit), total: items.length };
  }

  async findOrderById(id: string) {
    return this.orders.get(id) ?? null;
  }

  async findOrderByIdempotencyKey(key: string) {
    for (const o of this.orders.values()) {
      if (o.idempotencyKey === key) return o;
    }
    return null;
  }

  async findOrderByProviderEventId(eventId: string) {
    for (const o of this.orders.values()) {
      if (o.providerEventId === eventId) return o;
    }
    return null;
  }

  async findOrderBySlipReference(ref: string) {
    for (const o of this.orders.values()) {
      if (o.slipReference === ref) return o;
    }
    return null;
  }

  async createOrder(input: CreateTopupOrderInput): Promise<TopupOrderRecord> {
    const now = new Date();
    const order: TopupOrderRecord = {
      id: input.id ?? crypto.randomUUID(),
      teamId: input.teamId,
      userId: input.userId,
      provider: input.provider,
      status: "pending",
      amountMicro: input.amountMicro,
      fiatCurrency: input.fiatCurrency,
      fiatAmountMinor: input.fiatAmountMinor,
      fxRateMicroPerThb: input.fxRateMicroPerThb,
      idempotencyKey: input.idempotencyKey,
      providerEventId: null,
      providerSessionId: input.providerSessionId ?? null,
      slipReference: null,
      qrPayload: input.qrPayload ?? null,
      checkoutUrl: input.checkoutUrl ?? null,
      expiresAt: input.expiresAt ?? null,
      completedAt: null,
      metadata: input.metadata ?? {},
      createdAt: now,
      updatedAt: now,
    };
    this.orders.set(order.id, order);
    return order;
  }

  async updateOrderSession(id: string, patch: Parameters<BillingRepository["updateOrderSession"]>[1]) {
    const existing = this.orders.get(id);
    if (!existing) return null;
    const updated = { ...existing, ...patch, updatedAt: new Date() };
    this.orders.set(id, updated);
    return updated;
  }

  async completeOrderWithDoubleEntry(
    input: CompleteOrderInput,
  ): Promise<CompleteOrderResult> {
    if (input.providerEventId) {
      const seen = await this.findOrderByProviderEventId(input.providerEventId);
      if (seen) {
        return {
          order: seen,
          duplicate: true,
          journalId: "",
          newTeamBalanceMicro: await this.getTeamBalanceMicro(seen.teamId),
        };
      }
    }
    if (input.slipReference) {
      const seen = await this.findOrderBySlipReference(input.slipReference);
      if (seen && seen.id !== input.orderId) {
        throw conflict("Slip already used", "SLIP_ALREADY_USED");
      }
      if (seen && seen.status === "completed") {
        return {
          order: seen,
          duplicate: true,
          journalId: "",
          newTeamBalanceMicro: await this.getTeamBalanceMicro(seen.teamId),
        };
      }
    }

    const order = await this.findOrderById(input.orderId);
    if (!order) throw notFound("Order not found");
    if (order.status === "completed") {
      return {
        order,
        duplicate: true,
        journalId: "",
        newTeamBalanceMicro: await this.getTeamBalanceMicro(order.teamId),
      };
    }

    const journalKey = `topup:${order.provider}:${order.id}`;
    // Validate double-entry invariants using the real shared validator from @gateway/db
    validateJournalLines({
      idempotencyKey: journalKey,
      lines: [
        {
          creditAccountId: "system:asset_clearing",
          direction: "debit",
          amountMicro: order.amountMicro,
          entryType: "topup",
        },
        {
          creditAccountId: `team:${order.teamId}:liability`,
          teamId: order.teamId,
          direction: "credit",
          amountMicro: order.amountMicro,
          entryType: "topup",
        },
      ],
    });

    if (this.postedIdemKeys.has(journalKey)) {
      return {
        order,
        duplicate: true,
        journalId: "",
        newTeamBalanceMicro: await this.getTeamBalanceMicro(order.teamId),
      };
    }
    this.postedIdemKeys.add(journalKey);

    const journalId = crypto.randomUUID();
    const now = new Date();
    this.ledger.push(
      {
        id: crypto.randomUUID(),
        journalId,
        idempotencyKey: journalKey,
        lineNo: 0,
        creditAccountId: "system:asset_clearing",
        teamId: null,
        direction: "debit",
        amountMicro: order.amountMicro,
        entryType: "topup",
        referenceType: "topup_order",
        referenceId: order.id,
        description: input.description ?? null,
        createdAt: now,
      },
      {
        id: crypto.randomUUID(),
        journalId,
        idempotencyKey: journalKey,
        lineNo: 1,
        creditAccountId: `team:${order.teamId}:liability`,
        teamId: order.teamId,
        direction: "credit",
        amountMicro: order.amountMicro,
        entryType: "topup",
        referenceType: "topup_order",
        referenceId: order.id,
        description: input.description ?? null,
        createdAt: now,
      },
    );

    this.clearingBalance += order.amountMicro;
    const newTeamBalance = (this.balances.get(order.teamId) ?? 0n) + order.amountMicro;
    this.balances.set(order.teamId, newTeamBalance);

    const updated: TopupOrderRecord = {
      ...order,
      status: "completed",
      providerEventId: input.providerEventId ?? order.providerEventId,
      slipReference: input.slipReference ?? order.slipReference,
      completedAt: now,
      updatedAt: now,
    };
    this.orders.set(order.id, updated);

    return {
      order: updated,
      duplicate: false,
      journalId,
      newTeamBalanceMicro: newTeamBalance,
    };
  }

  async listPendingPromptPayOrders() {
    return [...this.orders.values()].filter(
      (o) => o.provider === "promptpay" && o.status === "pending",
    );
  }

  async markOrderExpired(id: string) {
    const o = this.orders.get(id);
    if (!o || o.status !== "pending") return null;
    const updated = { ...o, status: "expired" as const, updatedAt: new Date() };
    this.orders.set(id, updated);
    return updated;
  }
}

function signStripe(rawBody: string, secret: string, ts: number): string {
  const sig = createHmac("sha256", secret)
    .update(`${ts}.${rawBody}`, "utf8")
    .digest("hex");
  return `t=${ts},v1=${sig}`;
}

function signPromptPay(rawBody: string, secret: string): string {
  return createHmac("sha256", secret).update(rawBody, "utf8").digest("hex");
}

describe("EMVCo PromptPay payload, CRC16-CCITT & QR SVG encoder", () => {
  it("matches CRC16-CCITT standard test vector", () => {
    expect(crc16Ccitt("123456789")).toBe("29B1");
  });

  it("formats satang cleanly without floating point math", () => {
    expect(formatSatangDecimal(0n)).toBe("0.00");
    expect(formatSatangDecimal(5n)).toBe("0.05");
    expect(formatSatangDecimal(10050n)).toBe("100.50");
    expect(formatSatangDecimal(35000n)).toBe("350.00");
    expect(parseThbDecimalToSatang("350.5")).toBe(35050n);
    expect(parseThbDecimalToSatang("19.99")).toBe(1999n);
  });

  it("builds valid EMVCo payload for phone, national ID, and e-Wallet", () => {
    const phone = buildPromptPayPayload("081-234-5678", 10050n);
    expect(phone).toContain("000201");
    expect(phone).toContain("010212");
    expect(phone).toContain("A000000677010111");
    expect(phone).toContain("01130066812345678");
    expect(phone).toContain("5303764");
    expect(phone).toContain("5406100.50");
    expect(phone).toContain("5802TH");
    const phoneCrc = phone.slice(-4);
    expect(crc16Ccitt(phone.slice(0, -4))).toBe(phoneCrc);

    const nid = buildPromptPayPayload("1234567890123", 25000n);
    expect(nid).toContain("02131234567890123");
    expect(crc16Ccitt(nid.slice(0, -4))).toBe(nid.slice(-4));

    const ewallet = buildPromptPayPayload("140000123456789", 5000n);
    expect(ewallet).toContain("0315140000123456789");
    expect(crc16Ccitt(ewallet.slice(0, -4))).toBe(ewallet.slice(-4));
  });

  it("renders valid ISO/IEC 18004 QR matrix and crisp SVG", () => {
    const payload = buildPromptPayPayload("0812345678", 35000n);
    const matrix = encodeQrMatrix(payload);
    expect(matrix.version).toBeGreaterThanOrEqual(4);
    expect(matrix.size).toBe(17 + matrix.version * 4);
    const svg = renderQrSvg(payload);
    expect(svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg"')).toBe(true);
    expect(svg).toContain("<path d=");
    expect(svg.endsWith("</svg>")).toBe(true);
  });
});

describe("Stripe signature verification & idempotent webhooks", () => {
  it("accepts valid signature and rejects tampered or expired payloads", () => {
    const body = '{"id":"evt_1","type":"checkout.session.completed"}';
    const now = 1_766_130_000;
    const validHeader = signStripe(body, "whsec_x", now);
    expect(
      verifyStripeWebhookSignature(body, validHeader, "whsec_x", {
        nowSeconds: now + 10,
      }).valid,
    ).toBe(true);
    expect(
      verifyStripeWebhookSignature(`${body} `, validHeader, "whsec_x", {
        nowSeconds: now + 10,
      }).valid,
    ).toBe(false);
    expect(
      verifyStripeWebhookSignature(body, validHeader, "whsec_x", {
        nowSeconds: now + 600,
        toleranceSeconds: 300,
      }).reason,
    ).toBe("timestamp_outside_tolerance");
  });

  it("credits Stripe webhook exactly once on replay and balances double-entry ledger", async () => {
    const fixedNow = 1_766_130_000_000;
    const repo = new InMemoryBillingRepo();
    const redis = createMockRedis();
    const app = createBillingRoutes({
      repo,
      redisSync: new RedisSyncService(redis.store, TEST_CONFIG.secretEncryptionKey),
      config: TEST_CONFIG,
      nowMs: () => fixedNow,
    });
    const teamId = crypto.randomUUID();
    const adminToken = await signAuthJwt(
      { sub: "u1", email: "a@t.io", name: "A", teamId, role: "admin" },
      TEST_CONFIG.jwtSecret,
    );

    const createRes = await app.handle(
      new Request("http://localhost/api/billing/topup/stripe", {
        method: "POST",
        headers: {
          authorization: `Bearer ${adminToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          amount_cents: 1000, // $10.00 = 10_000_000 micro_usd
          idempotency_key: "stripe-idem-0001",
        }),
      }),
    );
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as {
      order: { id: string; amount_micro: string };
      checkout_url: string;
    };
    expect(created.order.amount_micro).toBe("10000000");
    expect(created.checkout_url).toContain("cs_mock_");

    const rawWebhook = JSON.stringify({
      id: "evt_stripe_once_1",
      type: "checkout.session.completed",
      data: {
        object: {
          metadata: { order_id: created.order.id },
          payment_status: "paid",
          amount_total: 1000,
          currency: "usd",
        },
      },
    });
    const sig = signStripe(
      rawWebhook,
      TEST_CONFIG.stripeWebhookSecret,
      Math.floor(fixedNow / 1000),
    );

    // Tampered rejected
    const badRes = await app.handle(
      new Request("http://localhost/api/billing/webhooks/stripe", {
        method: "POST",
        headers: { "stripe-signature": sig, "content-type": "application/json" },
        body: `${rawWebhook} `,
      }),
    );
    expect(badRes.status).toBe(401);

    // First valid delivery credits once
    const ok1 = await app.handle(
      new Request("http://localhost/api/billing/webhooks/stripe", {
        method: "POST",
        headers: { "stripe-signature": sig, "content-type": "application/json" },
        body: rawWebhook,
      }),
    );
    expect(ok1.status).toBe(200);
    expect((await ok1.json()) as { received: boolean; duplicate?: boolean }).toEqual({
      received: true,
      duplicate: false,
    });

    // Replay is a no-op duplicate
    const ok2 = await app.handle(
      new Request("http://localhost/api/billing/webhooks/stripe", {
        method: "POST",
        headers: { "stripe-signature": sig, "content-type": "application/json" },
        body: rawWebhook,
      }),
    );
    expect(ok2.status).toBe(200);
    expect((await ok2.json()) as { received: boolean; duplicate?: boolean }).toEqual({
      received: true,
      duplicate: true,
    });

    expect(await repo.getTeamBalanceMicro(teamId)).toBe(10_000_000n);
    expect(repo.clearingBalance).toBe(10_000_000n);
    expect(repo.ledger).toHaveLength(2);
    expect(redis.hashes.get(`gw:bal:${teamId}`)?.available_micro).toBe("10000000");
    expect(
      redis.events.filter((e) => e.payload.event === "balance_updated"),
    ).toHaveLength(1);
  });
});

describe("PromptPay webhook, slip verification & reconciliation", () => {
  it("enforces amount match, unique slip_reference, idempotency, and double-entry balance", async () => {
    const fixedNow = 1_766_130_000_000;
    const repo = new InMemoryBillingRepo();
    const redis = createMockRedis();
    const slipBehavior = new Map<string, bigint>([
      ["SLIP-OK-1", 35000n],
      ["SLIP-BAD-AMT", 10000n],
    ]);
    const customProvider: PaymentProvider = {
      name: "test-slip",
      async createPromptPayQr({ orderId, amountSatang, expiresAt }) {
        const qrPayload = buildPromptPayPayload("0812345678", amountSatang);
        return {
          qrPayload,
          qrSvgDataUrl: "data:image/svg+xml;base64,PHN2Zy8+",
          providerSessionId: `sess_${orderId}`,
          expiresAt,
        };
      },
      async verifySlip({ slipReference }) {
        const satang = slipBehavior.get(slipReference);
        if (!satang) {
          return {
            verified: false,
            slipReference,
            amountSatang: 0n,
            receiverId: null,
            reason: "not found",
          };
        }
        return {
          verified: true,
          slipReference,
          amountSatang: satang,
          receiverId: "0812345678",
          reason: null,
        };
      },
    };

    const app = createBillingRoutes({
      repo,
      redisSync: new RedisSyncService(redis.store, TEST_CONFIG.secretEncryptionKey),
      config: TEST_CONFIG,
      promptPayProvider: customProvider,
      nowMs: () => fixedNow,
    });
    const teamId = crypto.randomUUID();
    const adminToken = await signAuthJwt(
      { sub: "u1", email: "a@t.io", name: "A", teamId, role: "admin" },
      TEST_CONFIG.jwtSecret,
    );

    // Order 1: 350.00 THB * 28500 / 100 = 9_975_000 micro_usd
    const o1Res = await app.handle(
      new Request("http://localhost/api/billing/topup/promptpay", {
        method: "POST",
        headers: {
          authorization: `Bearer ${adminToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          amount_satang: 35000,
          idempotency_key: "pp-idem-order-1",
        }),
      }),
    );
    expect(o1Res.status).toBe(201);
    const o1 = (await o1Res.json()) as {
      order: { id: string };
      expected_micro_usd: string;
      qr_payload: string;
      qr_svg_data_url: string;
    };
    expect(o1.expected_micro_usd).toBe("9975000");
    expect(crc16Ccitt(o1.qr_payload.slice(0, -4))).toBe(o1.qr_payload.slice(-4));
    expect(o1.qr_svg_data_url.startsWith("data:image/svg+xml;base64,")).toBe(true);

    // Mismatched amount rejected
    const mismatchRes = await app.handle(
      new Request(`http://localhost/api/billing/topup/promptpay/${o1.order.id}/verify-slip`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${adminToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ slip_reference: "SLIP-BAD-AMT" }),
      }),
    );
    expect(mismatchRes.status).toBe(422);

    // Valid slip credits order 1 once
    const verify1 = await app.handle(
      new Request(`http://localhost/api/billing/topup/promptpay/${o1.order.id}/verify-slip`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${adminToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ slip_reference: "SLIP-OK-1" }),
      }),
    );
    expect(verify1.status).toBe(200);
    expect((await verify1.json()) as { credited_micro_usd: string }).toMatchObject({
      credited_micro_usd: "9975000",
    });

    // Re-verifying same order with same slip is idempotent no-op
    const verifyDup = await app.handle(
      new Request(`http://localhost/api/billing/topup/promptpay/${o1.order.id}/verify-slip`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${adminToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ slip_reference: "SLIP-OK-1" }),
      }),
    );
    expect(verifyDup.status).toBe(200);
    expect((await verifyDup.json()) as { duplicate?: boolean }).toMatchObject({
      duplicate: true,
    });

    // Order 2: attempting to reuse SLIP-OK-1 is rejected with 409
    const o2Res = await app.handle(
      new Request("http://localhost/api/billing/topup/promptpay", {
        method: "POST",
        headers: {
          authorization: `Bearer ${adminToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          amount_satang: 35000,
          idempotency_key: "pp-idem-order-2",
        }),
      }),
    );
    const o2 = (await o2Res.json()) as { order: { id: string } };
    const reuseRes = await app.handle(
      new Request(`http://localhost/api/billing/topup/promptpay/${o2.order.id}/verify-slip`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${adminToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ slip_reference: "SLIP-OK-1" }),
      }),
    );
    expect(reuseRes.status).toBe(409);

    // Order 2 paid via signed webhook instead (double delivery idempotent)
    const hookBody = JSON.stringify({
      event_id: "pp_evt_99",
      order_id: o2.order.id,
      status: "paid",
      amount_satang: 35000,
    });
    const hookSig = signPromptPay(hookBody, TEST_CONFIG.promptPayWebhookSecret);
    const hook1 = await app.handle(
      new Request("http://localhost/api/billing/webhooks/promptpay", {
        method: "POST",
        headers: {
          "x-promptpay-signature": hookSig,
          "content-type": "application/json",
        },
        body: hookBody,
      }),
    );
    expect(hook1.status).toBe(200);
    const hook2 = await app.handle(
      new Request("http://localhost/api/billing/webhooks/promptpay", {
        method: "POST",
        headers: {
          "x-promptpay-signature": hookSig,
          "content-type": "application/json",
        },
        body: hookBody,
      }),
    );
    expect(hook2.status).toBe(200);
    expect((await hook2.json()) as { received: boolean; duplicate?: boolean }).toEqual({
      received: true,
      duplicate: true,
    });

    // Double-entry invariant: total debits == total credits == 2 * 9_975_000
    expect(await repo.getTeamBalanceMicro(teamId)).toBe(19_950_000n);
    expect(repo.clearingBalance).toBe(19_950_000n);

    // Order 3 expires cleanly via reconcilePendingPromptPayOrders
    const o3 = await repo.createOrder({
      teamId,
      userId: "u1",
      provider: "promptpay",
      amountMicro: 100_000n,
      fiatCurrency: "THB",
      fiatAmountMinor: 400n,
      fxRateMicroPerThb: 28_500n,
      idempotencyKey: "pp-idem-order-3",
      expiresAt: new Date(fixedNow - 1000),
    });
    const rec = await reconcilePendingPromptPayOrders({
      repo,
      redisSync: new RedisSyncService(redis.store, TEST_CONFIG.secretEncryptionKey),
      nowMs: fixedNow,
    });
    expect(rec.expiredCount).toBe(1);
    expect((await repo.findOrderById(o3.id))?.status).toBe("expired");
  });

  it("validates receiver matching, pending order expiry, and slip transfer timestamps", async () => {
    // Unit tests for matchesPromptPayReceiver
    expect(matchesPromptPayReceiver("xxx-xxx-5678", "0812345678")).toBe(true);
    expect(matchesPromptPayReceiver("081-xxx-5678", "0812345678")).toBe(true);
    expect(matchesPromptPayReceiver("0066812345678", "0812345678")).toBe(true);
    expect(matchesPromptPayReceiver("66812345678", "0812345678")).toBe(true);
    expect(matchesPromptPayReceiver("081-234-5678", "0812345678")).toBe(true);
    expect(matchesPromptPayReceiver("xxx-xxx-9999", "0812345678")).toBe(false);
    expect(matchesPromptPayReceiver("099-xxx-5678", "0812345678")).toBe(false);
    expect(matchesPromptPayReceiver("5678", "0812345678")).toBe(false);
    expect(matchesPromptPayReceiver("xxx-xx78", "0812345678")).toBe(false);
    expect(matchesPromptPayReceiver("", "0812345678")).toBe(false);
    expect(matchesPromptPayReceiver(null, "0812345678")).toBe(false);
    expect(matchesPromptPayReceiver("081-abc-5678", "0812345678")).toBe(false);
    expect(matchesPromptPayReceiver("0812*", "0812345678")).toBe(false);
    expect(matchesPromptPayReceiver("xxxx-xxxx-90123", "1234567890123")).toBe(true);
    expect(matchesPromptPayReceiver("140000123456789", "140000123456789")).toBe(true);

    // Unit tests for parseSlipTransferTimestamp
    expect(
      parseSlipTransferTimestamp({ transTimestamp: "2026-12-19T08:30:00Z" })?.toISOString(),
    ).toBe("2026-12-19T08:30:00.000Z");
    expect(
      parseSlipTransferTimestamp({ transTimestamp: 1_766_130_000_000 })?.getTime(),
    ).toBe(1_766_130_000_000);
    expect(
      parseSlipTransferTimestamp({ transDate: "20261219", transTime: "15:30:45" })?.toISOString(),
    ).toBe("2026-12-19T08:30:45.000Z");
    expect(
      parseSlipTransferTimestamp({ transDate: "2026-12-19", transTime: "15:30" })?.toISOString(),
    ).toBe("2026-12-19T08:30:00.000Z");
    expect(parseSlipTransferTimestamp({ transDate: "20260230", transTime: "10:00" })).toBeNull();
    expect(parseSlipTransferTimestamp({})).toBeNull();

    const fixedNow = 1_766_130_000_000;
    const repo = new InMemoryBillingRepo();
    const redis = createMockRedis();
    const slips = new Map<
      string,
      { receiverId: string | null; transferredAt: Date | null }
    >([
      ["SLIP-NO-RECV", { receiverId: null, transferredAt: null }],
      ["SLIP-WRONG-RECV", { receiverId: "xxx-xxx-9999", transferredAt: null }],
      ["SLIP-MASKED-OK", { receiverId: "xxx-xxx-5678", transferredAt: new Date(fixedNow + 1000) }],
      ["SLIP-OLD", { receiverId: "081-xxx-5678", transferredAt: new Date(fixedNow - 1000) }],
    ]);

    const provider: PaymentProvider = {
      name: "test-slip-checks",
      async createPromptPayQr({ orderId, amountSatang, expiresAt }) {
        const qrPayload = buildPromptPayPayload("0812345678", amountSatang);
        return {
          qrPayload,
          qrSvgDataUrl: "data:image/svg+xml;base64,PHN2Zy8+",
          providerSessionId: `sess_${orderId}`,
          expiresAt,
        };
      },
      async verifySlip({ slipReference, expectedAmountSatang }) {
        const entry = slips.get(slipReference);
        return {
          verified: Boolean(entry),
          slipReference,
          amountSatang: expectedAmountSatang,
          receiverId: entry?.receiverId ?? null,
          transferredAt: entry?.transferredAt ?? null,
          reason: entry ? null : "not found",
        };
      },
    };

    const app = createBillingRoutes({
      repo,
      redisSync: new RedisSyncService(redis.store, TEST_CONFIG.secretEncryptionKey),
      config: TEST_CONFIG,
      promptPayProvider: provider,
      nowMs: () => fixedNow,
    });
    const teamId = crypto.randomUUID();
    const adminToken = await signAuthJwt(
      { sub: "u1", email: "a@t.io", name: "A", teamId, role: "admin" },
      TEST_CONFIG.jwtSecret,
    );

    const activeOrder = await repo.createOrder({
      teamId,
      userId: "u1",
      provider: "promptpay",
      amountMicro: 997_500n,
      fiatCurrency: "THB",
      fiatAmountMinor: 3500n,
      fxRateMicroPerThb: 28_500n,
      idempotencyKey: "pp-check-active",
      expiresAt: new Date(fixedNow + 60_000),
    });
    activeOrder.createdAt = new Date(fixedNow);

    // Missing receiverId -> 422 RECEIVER_MISMATCH
    const noRecv = await app.handle(
      new Request(`http://localhost/api/billing/topup/promptpay/${activeOrder.id}/verify-slip`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${adminToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ slip_reference: "SLIP-NO-RECV" }),
      }),
    );
    expect(noRecv.status).toBe(422);
    expect(((await noRecv.json()) as { error: { code: string } }).error.code).toBe(
      "RECEIVER_MISMATCH",
    );

    // Mismatched receiverId -> 422 RECEIVER_MISMATCH
    const wrongRecv = await app.handle(
      new Request(`http://localhost/api/billing/topup/promptpay/${activeOrder.id}/verify-slip`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${adminToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ slip_reference: "SLIP-WRONG-RECV" }),
      }),
    );
    expect(wrongRecv.status).toBe(422);
    expect(((await wrongRecv.json()) as { error: { code: string } }).error.code).toBe(
      "RECEIVER_MISMATCH",
    );

    // Transfer predating order creation -> 422 SLIP_PREDATES_ORDER
    const oldSlip = await app.handle(
      new Request(`http://localhost/api/billing/topup/promptpay/${activeOrder.id}/verify-slip`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${adminToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ slip_reference: "SLIP-OLD" }),
      }),
    );
    expect(oldSlip.status).toBe(422);
    expect(((await oldSlip.json()) as { error: { code: string } }).error.code).toBe(
      "SLIP_PREDATES_ORDER",
    );

    // Masked receiver format accepted when timestamp >= order.createdAt
    const maskedOk = await app.handle(
      new Request(`http://localhost/api/billing/topup/promptpay/${activeOrder.id}/verify-slip`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${adminToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ slip_reference: "SLIP-MASKED-OK" }),
      }),
    );
    expect(maskedOk.status).toBe(200);

    // Expired pending order rejected and marked expired
    const staleOrder = await repo.createOrder({
      teamId,
      userId: "u1",
      provider: "promptpay",
      amountMicro: 997_500n,
      fiatCurrency: "THB",
      fiatAmountMinor: 3500n,
      fxRateMicroPerThb: 28_500n,
      idempotencyKey: "pp-check-expired",
      expiresAt: new Date(fixedNow),
    });
    expect(staleOrder.status).toBe("pending");
    const expiredRes = await app.handle(
      new Request(`http://localhost/api/billing/topup/promptpay/${staleOrder.id}/verify-slip`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${adminToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ slip_reference: "SLIP-MASKED-OK-2" }),
      }),
    );
    expect(expiredRes.status).toBe(422);
    expect(((await expiredRes.json()) as { error: { code: string } }).error.code).toBe(
      "ORDER_EXPIRED",
    );
    expect((await repo.findOrderById(staleOrder.id))?.status).toBe("expired");
  });

  it("enforces Stripe payment_status, currency, and amount_total checks", async () => {
    const fixedNow = 1_766_130_000_000;
    const repo = new InMemoryBillingRepo();
    const redis = createMockRedis();
    const app = createBillingRoutes({
      repo,
      redisSync: new RedisSyncService(redis.store, TEST_CONFIG.secretEncryptionKey),
      config: TEST_CONFIG,
      nowMs: () => fixedNow,
    });
    const teamId = crypto.randomUUID();
    const order = await repo.createOrder({
      teamId,
      userId: "u1",
      provider: "stripe",
      amountMicro: 10_000_000n,
      fiatCurrency: "USD",
      fiatAmountMinor: 1000n,
      fxRateMicroPerThb: null,
      idempotencyKey: "stripe-check-1",
    });

    const sendEvent = async (event: Record<string, unknown>) => {
      const raw = JSON.stringify(event);
      const sig = signStripe(
        raw,
        TEST_CONFIG.stripeWebhookSecret,
        Math.floor(fixedNow / 1000),
      );
      return app.handle(
        new Request("http://localhost/api/billing/webhooks/stripe", {
          method: "POST",
          headers: { "stripe-signature": sig, "content-type": "application/json" },
          body: raw,
        }),
      );
    };

    // Unpaid checkout.session.completed ignored with 200 and no credit
    const unpaid = await sendEvent({
      id: "evt_unpaid_1",
      type: "checkout.session.completed",
      data: {
        object: {
          metadata: { order_id: order.id },
          payment_status: "unpaid",
          amount_total: 1000,
          currency: "usd",
        },
      },
    });
    expect(unpaid.status).toBe(200);
    expect(await unpaid.json()).toEqual({ received: true, ignored: true });
    expect(await repo.getTeamBalanceMicro(teamId)).toBe(0n);

    // Wrong amount_total -> 422 AMOUNT_MISMATCH
    const wrongAmt = await sendEvent({
      id: "evt_wrong_amt_1",
      type: "checkout.session.completed",
      data: {
        object: {
          metadata: { order_id: order.id },
          payment_status: "paid",
          amount_total: 500,
          currency: "usd",
        },
      },
    });
    expect(wrongAmt.status).toBe(422);
    expect(((await wrongAmt.json()) as { error: { code: string } }).error.code).toBe(
      "AMOUNT_MISMATCH",
    );

    // Float amount_total -> 422 AMOUNT_MISMATCH
    const floatAmt = await sendEvent({
      id: "evt_float_amt_1",
      type: "checkout.session.completed",
      data: {
        object: {
          metadata: { order_id: order.id },
          payment_status: "paid",
          amount_total: 1000.5,
          currency: "usd",
        },
      },
    });
    expect(floatAmt.status).toBe(422);
    expect(((await floatAmt.json()) as { error: { code: string } }).error.code).toBe(
      "AMOUNT_MISMATCH",
    );

    // Non-USD currency -> 422 AMOUNT_MISMATCH
    const wrongCurr = await sendEvent({
      id: "evt_wrong_curr_1",
      type: "checkout.session.completed",
      data: {
        object: {
          metadata: { order_id: order.id },
          payment_status: "paid",
          amount_total: 1000,
          currency: "thb",
        },
      },
    });
    expect(wrongCurr.status).toBe(422);
    expect(((await wrongCurr.json()) as { error: { code: string } }).error.code).toBe(
      "AMOUNT_MISMATCH",
    );
    expect(await repo.getTeamBalanceMicro(teamId)).toBe(0n);

    // async_payment_succeeded with unpaid status ignored
    const asyncUnpaid = await sendEvent({
      id: "evt_async_unpaid_1",
      type: "checkout.session.async_payment_succeeded",
      data: {
        object: {
          metadata: { order_id: order.id },
          payment_status: "unpaid",
          amount_total: 1000,
          currency: "usd",
        },
      },
    });
    expect(asyncUnpaid.status).toBe(200);
    expect(await asyncUnpaid.json()).toEqual({ received: true, ignored: true });
    expect(await repo.getTeamBalanceMicro(teamId)).toBe(0n);
  });

  it("requires slip_payload and parses timestamps in SlipOkVerifierProvider", async () => {
    let calls = 0;
    const provider = new SlipOkVerifierProvider({
      apiKey: "key",
      branchId: "branch-1",
      apiBase: "https://slipok.example",
      receiverId: "0812345678",
      allowMockBilling: false,
      fetchImpl: (async () => {
        calls += 1;
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              transRef: "TRANS-1",
              amount: "100.00",
              transTimestamp: "2026-12-19T08:00:00Z",
              receiver: { proxy: { value: "xxx-xxx-5678" } },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }) as unknown as typeof fetch,
    });

    const missing = await provider.verifySlip({
      slipReference: "REF-1",
      slipPayload: "   ",
      expectedAmountSatang: 10000n,
    });
    expect(missing.verified).toBe(false);
    expect(missing.transferredAt).toBeNull();
    expect(calls).toBe(0);

    const ok = await provider.verifySlip({
      slipReference: "REF-2",
      slipPayload: "00410006000001010300402...",
      expectedAmountSatang: 10000n,
    });
    expect(ok.verified).toBe(true);
    expect(ok.transferredAt?.toISOString()).toBe("2026-12-19T08:00:00.000Z");
    expect(calls).toBe(1);

    const ictProvider = new SlipOkVerifierProvider({
      apiKey: "key",
      branchId: "branch-1",
      apiBase: "https://slipok.example",
      receiverId: "0812345678",
      allowMockBilling: false,
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({
            success: true,
            data: {
              transRef: "TRANS-2",
              amount: "50.00",
              transDate: "20261219",
              transTime: "15:30:00",
              receiver: { proxy: { value: "081-xxx-5678" } },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        )) as unknown as typeof fetch,
    });
    const ictOk = await ictProvider.verifySlip({
      slipReference: "REF-3",
      slipPayload: "00410006000001010300403...",
      expectedAmountSatang: 5000n,
    });
    expect(ictOk.transferredAt?.toISOString()).toBe("2026-12-19T08:30:00.000Z");
  });

  it("refuses unsafe mock fallbacks and uses live provider QR payloads", async () => {
    const strictBase: ControlPlaneConfig = {
      ...TEST_CONFIG,
      allowMockBilling: false,
    };

    expect(() =>
      createPromptPayProvider({ ...strictBase, promptPayProvider: "mock" }),
    ).toThrow(/allowMockBilling/);

    expect(() =>
      createPromptPayProvider({
        ...strictBase,
        promptPayProvider: "unknown" as ControlPlaneConfig["promptPayProvider"],
      }),
    ).toThrow(/Unknown PromptPay provider/);

    expect(() =>
      createPromptPayProvider({
        ...strictBase,
        promptPayProvider: "omise",
        omiseSecretKey: "",
      }),
    ).toThrow(/OMISE_SECRET_KEY/);

    expect(() =>
      createPromptPayProvider({
        ...strictBase,
        promptPayProvider: "gbprime",
        gbPrimeToken: "",
      }),
    ).toThrow(/GBPRIME_TOKEN/);

    expect(() =>
      createPromptPayProvider({
        ...strictBase,
        promptPayProvider: "slipok",
        slipOkApiKey: "",
        slipOkBranchId: "",
      }),
    ).toThrow(/SLIPOK_API_KEY/);

    // Omise live mode uses download_uri and does not fabricate local receiverId payload
    const omise = new OmisePromptPayProvider({
      secretKey: "skey_test_123",
      apiBase: "https://omise.example",
      receiverId: "0812345678",
      allowMockBilling: false,
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({
            id: "chrg_test_1",
            source: {
              scannable_code: {
                image: { download_uri: "https://cdn.omise.example/qr/1.svg" },
              },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        )) as unknown as typeof fetch,
    });
    const omiseQr = await omise.createPromptPayQr({
      orderId: "ord-1",
      amountSatang: 10000n,
      idempotencyKey: "idem-1",
      expiresAt: new Date(1_766_130_900_000),
    });
    expect(omiseQr.qrSvgDataUrl).toBe("https://cdn.omise.example/qr/1.svg");
    expect(omiseQr.qrPayload).toBe("");
    expect(omiseQr.providerSessionId).toBe("chrg_test_1");

    // Omise live mode throws when neither download_uri nor value is returned
    const omiseEmpty = new OmisePromptPayProvider({
      secretKey: "skey_test_123",
      apiBase: "https://omise.example",
      receiverId: "0812345678",
      allowMockBilling: false,
      fetchImpl: (async () =>
        new Response(JSON.stringify({ id: "chrg_empty", source: {} }), {
          status: 200,
          headers: { "content-type": "application/json" },
        })) as unknown as typeof fetch,
    });
    await expect(
      omiseEmpty.createPromptPayQr({
        orderId: "ord-2",
        amountSatang: 10000n,
        idempotencyKey: "idem-2",
        expiresAt: new Date(1_766_130_900_000),
      }),
    ).rejects.toThrow(/scannable_code/);

    // GB Prime Pay live mode throws when qrcode is missing
    const gbPrimeEmpty = new GbPrimePromptPayProvider({
      token: "tok_test_123",
      apiBase: "https://gbprime.example",
      receiverId: "0812345678",
      allowMockBilling: false,
      fetchImpl: (async () =>
        new Response(JSON.stringify({ gbpReferenceNo: "gbp_1" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        })) as unknown as typeof fetch,
    });
    await expect(
      gbPrimeEmpty.createPromptPayQr({
        orderId: "ord-3",
        amountSatang: 10000n,
        idempotencyKey: "idem-3",
        expiresAt: new Date(1_766_130_900_000),
      }),
    ).rejects.toThrow(/qrcode/);
  });

  it("credits all 4 top-up paths via creditTeamBalance with deltaMicro and ledgerBalanceMicro", async () => {
    const fixedNow = 1_766_130_000_000;
    const repo = new InMemoryBillingRepo();
    const redis = createMockRedis();
    const creditCalls: Array<{
      teamId: string;
      deltaMicro: bigint;
      ledgerBalanceMicro: bigint;
    }> = [];
    const redisSync = new RedisSyncService(
      redis.store,
      TEST_CONFIG.secretEncryptionKey,
    );
    redisSync.creditTeamBalance = async (
      teamId,
      deltaMicro,
      ledgerBalanceMicro,
    ) => {
      creditCalls.push({ teamId, deltaMicro, ledgerBalanceMicro });
      // Simulate live in-flight hold (reserved=400, available=600) updated by delta only
      const key = `gw:bal:${teamId}`;
      const cur = redis.hashes.get(key) ?? {
        available_micro: "600",
        reserved_micro: "400",
        version: "1",
      };
      redis.hashes.set(key, {
        available_micro: (BigInt(cur.available_micro ?? "0") + deltaMicro).toString(),
        reserved_micro: cur.reserved_micro ?? "0",
        version: String(Number(cur.version ?? "0") + 1),
      });
    };

    const provider: PaymentProvider = {
      name: "test-delta-slip",
      async createPromptPayQr({ orderId, amountSatang, expiresAt }) {
        return {
          qrPayload: buildPromptPayPayload("0812345678", amountSatang),
          qrSvgDataUrl: "data:image/svg+xml;base64,PHN2Zy8+",
          providerSessionId: `sess_${orderId}`,
          expiresAt,
        };
      },
      async verifySlip({ slipReference, expectedAmountSatang }) {
        return {
          verified: true,
          slipReference,
          amountSatang: expectedAmountSatang,
          receiverId: "0812345678",
          transferredAt: new Date(fixedNow + 1000),
          reason: null,
        };
      },
    };

    const app = createBillingRoutes({
      repo,
      redisSync,
      config: TEST_CONFIG,
      promptPayProvider: provider,
      nowMs: () => fixedNow,
    });
    const teamId = crypto.randomUUID();
    redis.hashes.set(`gw:bal:${teamId}`, {
      available_micro: "600",
      reserved_micro: "400",
      version: "1",
    });
    const adminToken = await signAuthJwt(
      { sub: "u1", email: "a@t.io", name: "A", teamId, role: "admin" },
      TEST_CONFIG.jwtSecret,
    );

    // 1. Stripe webhook
    const sOrder = await repo.createOrder({
      teamId,
      userId: "u1",
      provider: "stripe",
      amountMicro: 500n,
      fiatCurrency: "USD",
      fiatAmountMinor: 100n,
      fxRateMicroPerThb: null,
      idempotencyKey: "delta-stripe-1",
    });
    const sBody = JSON.stringify({
      id: "evt_delta_1",
      type: "checkout.session.completed",
      data: {
        object: {
          metadata: { order_id: sOrder.id },
          payment_status: "paid",
          amount_total: 100,
          currency: "usd",
        },
      },
    });
    const sRes = await app.handle(
      new Request("http://localhost/api/billing/webhooks/stripe", {
        method: "POST",
        headers: {
          "stripe-signature": signStripe(
            sBody,
            TEST_CONFIG.stripeWebhookSecret,
            Math.floor(fixedNow / 1000),
          ),
          "content-type": "application/json",
        },
        body: sBody,
      }),
    );
    expect(sRes.status).toBe(200);

    // 2. PromptPay webhook
    const pOrder = await repo.createOrder({
      teamId,
      userId: "u1",
      provider: "promptpay",
      amountMicro: 200n,
      fiatCurrency: "THB",
      fiatAmountMinor: 100n,
      fxRateMicroPerThb: 20_000n,
      idempotencyKey: "delta-pp-1",
    });
    const pBody = JSON.stringify({
      event_id: "pp_delta_evt_1",
      order_id: pOrder.id,
      status: "paid",
      amount_satang: 100,
    });
    const pRes = await app.handle(
      new Request("http://localhost/api/billing/webhooks/promptpay", {
        method: "POST",
        headers: {
          "x-promptpay-signature": signPromptPay(
            pBody,
            TEST_CONFIG.promptPayWebhookSecret,
          ),
          "content-type": "application/json",
        },
        body: pBody,
      }),
    );
    expect(pRes.status).toBe(200);

    // 3. PromptPay verify-slip
    const vOrder = await repo.createOrder({
      teamId,
      userId: "u1",
      provider: "promptpay",
      amountMicro: 300n,
      fiatCurrency: "THB",
      fiatAmountMinor: 100n,
      fxRateMicroPerThb: 30_000n,
      idempotencyKey: "delta-pp-2",
      expiresAt: new Date(fixedNow + 60_000),
    });
    vOrder.createdAt = new Date(fixedNow);
    const vRes = await app.handle(
      new Request(`http://localhost/api/billing/topup/promptpay/${vOrder.id}/verify-slip`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${adminToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ slip_reference: "SLIP-DELTA-1" }),
      }),
    );
    expect(vRes.status).toBe(200);

    // 4. reconcilePendingPromptPayOrders
    await repo.createOrder({
      teamId,
      userId: "u1",
      provider: "promptpay",
      amountMicro: 400n,
      fiatCurrency: "THB",
      fiatAmountMinor: 100n,
      fxRateMicroPerThb: 40_000n,
      idempotencyKey: "delta-pp-3",
      expiresAt: new Date(fixedNow + 60_000),
    });
    const rec = await reconcilePendingPromptPayOrders({
      repo,
      redisSync,
      nowMs: fixedNow,
      confirmPaid: async () => ({ paid: true, providerEventId: "rec-delta-1" }),
    });
    expect(rec.creditedCount).toBe(1);

    expect(creditCalls).toEqual([
      { teamId, deltaMicro: 500n, ledgerBalanceMicro: 500n },
      { teamId, deltaMicro: 200n, ledgerBalanceMicro: 700n },
      { teamId, deltaMicro: 300n, ledgerBalanceMicro: 1000n },
      { teamId, deltaMicro: 400n, ledgerBalanceMicro: 1400n },
    ]);
    // Active in-flight hold reserved_micro=400 stayed untouched; available=600 + 500 + 200 + 300 + 400 = 2000
    expect(redis.hashes.get(`gw:bal:${teamId}`)).toEqual({
      available_micro: "2000",
      reserved_micro: "400",
      version: "5",
    });
  });
});
