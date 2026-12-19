import { createHash, createHmac } from "node:crypto";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { decryptSecret } from "@gateway/db";
import { REDIS_CHANNELS, RedisKeys, thbSatangToMicroUsd, usdCentsToMicroUsd } from "@gateway/shared-types";
import { createApp } from "../../apps/control-plane/src/index";
import { signAuthJwt } from "../../apps/control-plane/src/lib/auth-guard";
import { IoRedisStore, RedisSyncService } from "../../apps/control-plane/src/lib/redis-sync";
import {
  buildPromptPayPayload,
  crc16Ccitt,
  type PaymentProvider,
} from "../../apps/control-plane/src/modules/billing/promptpay";
import { renderQrSvgDataUrl } from "../../apps/control-plane/src/modules/billing/qr";
import {
  InMemoryAuthRepo,
  InMemoryBillingRepo,
  InMemoryPoolsRepo,
  makeTestControlPlaneConfig,
  TEST_ENC_KEY,
  TEST_JWT_SECRET,
} from "../mocks/in-memory-repos";
import { MockRedisServer } from "../mocks/mock-redis";

function signStripeHeader(rawBody: string, secret: string, tsSec: number): string {
  const sig = createHmac("sha256", secret)
    .update(`${tsSec}.${rawBody}`, "utf8")
    .digest("hex");
  return `t=${tsSec},v1=${sig}`;
}

function signPromptPayHeader(rawBody: string, secret: string): string {
  return createHmac("sha256", secret).update(rawBody, "utf8").digest("hex");
}

function parseEmvTlv(payload: string): Map<string, string> {
  const tags = new Map<string, string>();
  let idx = 0;
  while (idx + 4 <= payload.length) {
    const tag = payload.slice(idx, idx + 2);
    const len = Number.parseInt(payload.slice(idx + 2, idx + 4), 10);
    const val = payload.slice(idx + 4, idx + 4 + len);
    tags.set(tag, val);
    idx += 4 + len;
  }
  return tags;
}

describe("E2E 04 — Idempotent Billing (Stripe + PromptPay), RBAC, 1-Click Sync & Pools Secret Masking", () => {
  let mockRedis: MockRedisServer;
  let redisSync: RedisSyncService;
  let authRepo: InMemoryAuthRepo;
  let poolsRepo: InMemoryPoolsRepo;
  let billingRepo: InMemoryBillingRepo;
  let cpApp: ReturnType<typeof createApp>;
  let cpUrl: string;

  const config = makeTestControlPlaneConfig({
    thbToMicroUsdRate: 28_500n, // 1 THB = $0.028500
    gatewayPublicUrl: "https://gw.example.test",
  });
  const slipAmounts = new Map<string, bigint>();
  const slipReceivers = new Map<string, string | null>();

  const testPromptPayProvider: PaymentProvider = {
    name: "mock",
    async createPromptPayQr({ orderId, amountSatang, expiresAt }) {
      const qrPayload = buildPromptPayPayload(config.promptPayReceiverId, amountSatang);
      return {
        qrPayload,
        qrSvgDataUrl: renderQrSvgDataUrl(qrPayload),
        providerSessionId: `mock_pp_${orderId}`,
        expiresAt,
      };
    },
    async verifySlip({ slipReference, expectedAmountSatang }) {
      return {
        verified: true,
        slipReference,
        amountSatang: slipAmounts.get(slipReference) ?? expectedAmountSatang,
        receiverId: slipReceivers.has(slipReference)
          ? slipReceivers.get(slipReference)!
          : config.promptPayReceiverId,
        reason: null,
      };
    },
  };

  let ownerToken = "";
  let teamId = "";
  let memberToken = "";

  beforeAll(async () => {
    mockRedis = new MockRedisServer();
    await mockRedis.start();
    const ioStore = new IoRedisStore(mockRedis.url);
    redisSync = new RedisSyncService(ioStore, TEST_ENC_KEY);
    authRepo = new InMemoryAuthRepo();
    poolsRepo = new InMemoryPoolsRepo();
    billingRepo = new InMemoryBillingRepo();

    cpApp = createApp({
      config,
      authRepo,
      poolsRepo,
      billingRepo,
      redisSync,
      promptPayProvider: testPromptPayProvider,
    });
    cpApp.listen({ hostname: "127.0.0.1", port: 0 });
    cpUrl = `http://127.0.0.1:${cpApp.server!.port}`;

    const regRes = await fetch(`${cpUrl}/api/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: "billing-owner@example.com",
        password: "strong-password-1234",
        name: "Billing Owner",
        team_name: "Billing Team",
      }),
    });
    expect(regRes.status).toBe(201);
    const regJson = (await regRes.json()) as {
      token: string;
      team: { id: string; role: string };
    };
    ownerToken = regJson.token;
    teamId = regJson.team.id;

    memberToken = await signAuthJwt(
      {
        sub: crypto.randomUUID(),
        email: "member@example.com",
        name: "Regular Member",
        teamId,
        role: "member",
      },
      TEST_JWT_SECRET,
      "1h",
    );
  });

  afterAll(async () => {
    await cpApp?.stop();
    await redisSync?.quit();
    await mockRedis?.close();
  });

  function assertDoubleEntryInvariant() {
    let totalDebits = 0n;
    let totalCredits = 0n;
    for (const line of billingRepo.ledger) {
      expect(line.amountMicro).toBeGreaterThan(0n);
      if (line.direction === "debit") totalDebits += line.amountMicro;
      else totalCredits += line.amountMicro;
    }
    expect(totalDebits).toBe(totalCredits);
  }

  test("Stripe checkout + HMAC webhook replay credits balance ONCE, rejects tampered/expired signatures, keeps SUM(debits)==SUM(credits)", async () => {
    const createRes = await fetch(`${cpUrl}/api/billing/topup/stripe`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${ownerToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        amount_cents: 1250, // $12.50 = 12_500_000 micro_usd
        idempotency_key: "stripe-idem-0001",
      }),
    });
    expect(createRes.status).toBe(201);
    const { order, checkout_url } = (await createRes.json()) as {
      order: { id: string; amount_micro: string };
      checkout_url: string;
    };
    expect(BigInt(order.amount_micro)).toBe(usdCentsToMicroUsd(1250n));
    expect(checkout_url.length).toBeGreaterThan(0);

    const eventBody = JSON.stringify({
      id: "evt_stripe_e2e_001",
      type: "checkout.session.completed",
      data: {
        object: {
          id: "cs_1",
          payment_status: "paid",
          amount_total: 1250,
          currency: "usd",
          metadata: { order_id: order.id },
        },
      },
    });
    const nowSec = Math.floor(Date.now() / 1000);

    // 1. Tampered signature -> 401
    const badSigRes = await fetch(`${cpUrl}/api/billing/webhooks/stripe`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Stripe-Signature": `t=${nowSec},v1=${"0".repeat(64)}`,
      },
      body: eventBody,
    });
    expect(badSigRes.status).toBe(401);

    // 2. Expired signature timestamp -> 401
    const expiredTs = nowSec - 9999;
    const expiredRes = await fetch(`${cpUrl}/api/billing/webhooks/stripe`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Stripe-Signature": signStripeHeader(eventBody, config.stripeWebhookSecret, expiredTs),
      },
      body: eventBody,
    });
    expect(expiredRes.status).toBe(401);

    // 3. Valid webhook -> credited
    const validSig = signStripeHeader(eventBody, config.stripeWebhookSecret, nowSec);
    const okRes1 = await fetch(`${cpUrl}/api/billing/webhooks/stripe`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Stripe-Signature": validSig,
      },
      body: eventBody,
    });
    expect(okRes1.status).toBe(200);
    expect((await okRes1.json()) as { received: boolean; duplicate?: boolean }).toEqual({
      received: true,
      duplicate: false,
    });

    // 4. Duplicate replay -> idempotent no-op
    const okRes2 = await fetch(`${cpUrl}/api/billing/webhooks/stripe`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Stripe-Signature": validSig,
      },
      body: eventBody,
    });
    expect(okRes2.status).toBe(200);
    expect((await okRes2.json()) as { received: boolean; duplicate?: boolean }).toEqual({
      received: true,
      duplicate: true,
    });

    const bal = mockRedis.getHashSnapshot(RedisKeys.teamBalance(teamId));
    expect(BigInt(bal.available_micro!)).toBe(12_500_000n);
    assertDoubleEntryInvariant();
  });

  test("Stripe webhook ignores unpaid sessions and rejects amount_total mismatch with 422 AMOUNT_MISMATCH", async () => {
    const startBalance = await billingRepo.getTeamBalanceMicro(teamId);
    const createRes = await fetch(`${cpUrl}/api/billing/topup/stripe`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${ownerToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        amount_cents: 2500,
        idempotency_key: "stripe-idem-regression-0001",
      }),
    });
    expect(createRes.status).toBe(201);
    const { order } = (await createRes.json()) as { order: { id: string } };
    const nowSec = Math.floor(Date.now() / 1000);

    // 1. Unpaid checkout.session.completed -> ignored, balance untouched
    const unpaidBody = JSON.stringify({
      id: "evt_stripe_unpaid_001",
      type: "checkout.session.completed",
      data: {
        object: {
          id: "cs_unpaid_1",
          payment_status: "unpaid",
          amount_total: 2500,
          currency: "usd",
          metadata: { order_id: order.id },
        },
      },
    });
    const unpaidRes = await fetch(`${cpUrl}/api/billing/webhooks/stripe`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Stripe-Signature": signStripeHeader(unpaidBody, config.stripeWebhookSecret, nowSec),
      },
      body: unpaidBody,
    });
    expect(unpaidRes.status).toBe(200);
    expect(await unpaidRes.json()).toEqual({ received: true, ignored: true });
    expect(await billingRepo.getTeamBalanceMicro(teamId)).toBe(startBalance);

    // 2. Paid session with mismatched amount_total -> 422 AMOUNT_MISMATCH
    const mismatchBody = JSON.stringify({
      id: "evt_stripe_mismatch_001",
      type: "checkout.session.completed",
      data: {
        object: {
          id: "cs_mismatch_1",
          payment_status: "paid",
          amount_total: 2499,
          currency: "usd",
          metadata: { order_id: order.id },
        },
      },
    });
    const mismatchRes = await fetch(`${cpUrl}/api/billing/webhooks/stripe`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Stripe-Signature": signStripeHeader(mismatchBody, config.stripeWebhookSecret, nowSec),
      },
      body: mismatchBody,
    });
    expect(mismatchRes.status).toBe(422);
    const mismatchJson = (await mismatchRes.json()) as { error: { code: string } };
    expect(mismatchJson.error.code).toBe("AMOUNT_MISMATCH");
    expect(await billingRepo.getTeamBalanceMicro(teamId)).toBe(startBalance);
    assertDoubleEntryInvariant();
  });

  test("Thai PromptPay dynamic EMVCo QR + webhook & slip verification enforce CRC16, exact satang math, idempotency, and mismatch rejection", async () => {
    const startBalance = await billingRepo.getTeamBalanceMicro(teamId);

    // Order 1: 350.50 THB (35050 satang) -> (35050 * 28500) / 100 = 9_989_250 micro_usd
    const ppRes1 = await fetch(`${cpUrl}/api/billing/topup/promptpay`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${ownerToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        amount_satang: 35050,
        idempotency_key: "pp-idem-e2e-0001",
      }),
    });
    expect(ppRes1.status).toBe(201);
    const pp1 = (await ppRes1.json()) as {
      order: { id: string };
      qr_payload: string;
      qr_svg_data_url: string;
      expected_micro_usd: string;
      fx_rate_micro_per_thb: string;
    };

    const expectedMicro1 = thbSatangToMicroUsd(35050n, 28_500n);
    expect(expectedMicro1).toBe(9_989_250n);
    expect(pp1.expected_micro_usd).toBe("9989250");
    expect(pp1.fx_rate_micro_per_thb).toBe("28500");
    expect(pp1.qr_svg_data_url.startsWith("data:image/svg+xml;base64,")).toBe(true);

    // Validate EMVCo PromptPay tags & CRC16-CCITT
    const tags = parseEmvTlv(pp1.qr_payload);
    expect(tags.get("00")).toBe("01");
    expect(tags.get("01")).toBe("12"); // Dynamic QR
    expect(tags.get("29")).toContain("A000000677010111"); // PromptPay AID
    expect(tags.get("53")).toBe("764"); // THB
    expect(tags.get("54")).toBe("350.50");
    expect(tags.get("58")).toBe("TH");
    const withoutCrc = pp1.qr_payload.slice(0, -4);
    const embeddedCrc = pp1.qr_payload.slice(-4);
    expect(embeddedCrc).toBe(crc16Ccitt(withoutCrc));

    // Webhook with mismatched satang -> 422 AMOUNT_MISMATCH
    const badAmtBody = JSON.stringify({
      event_id: "evt_pp_mismatch",
      order_id: pp1.order.id,
      status: "paid",
      amount_satang: 35049,
    });
    const mismatchRes = await fetch(`${cpUrl}/api/billing/webhooks/promptpay`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-PromptPay-Signature": signPromptPayHeader(badAmtBody, config.promptPayWebhookSecret),
      },
      body: badAmtBody,
    });
    expect(mismatchRes.status).toBe(422);

    // Valid PromptPay webhook + duplicate replay -> credits ONCE
    const okPpBody = JSON.stringify({
      event_id: "evt_pp_ok_001",
      order_id: pp1.order.id,
      status: "paid",
      amount_satang: 35050,
    });
    const ppSig = signPromptPayHeader(okPpBody, config.promptPayWebhookSecret);
    const wh1 = await fetch(`${cpUrl}/api/billing/webhooks/promptpay`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-PromptPay-Signature": ppSig },
      body: okPpBody,
    });
    expect(wh1.status).toBe(200);
    const wh2 = await fetch(`${cpUrl}/api/billing/webhooks/promptpay`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-PromptPay-Signature": ppSig },
      body: okPpBody,
    });
    expect(wh2.status).toBe(200);
    expect(((await wh2.json()) as { duplicate?: boolean }).duplicate).toBe(true);
    expect(await billingRepo.getTeamBalanceMicro(teamId)).toBe(startBalance + expectedMicro1);

    // Order 2: slip verification path (100.00 THB = 10000 satang -> 2_850_000 micro_usd)
    const ppRes2 = await fetch(`${cpUrl}/api/billing/topup/promptpay`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${ownerToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        amount_satang: 10000,
        idempotency_key: "pp-idem-e2e-0002",
      }),
    });
    const pp2 = (await ppRes2.json()) as { order: { id: string } };

    // Wrong slip amount in satang -> 422
    slipAmounts.set("SLIP-WRONG-AMT", 9999n);
    const wrongSlipRes = await fetch(
      `${cpUrl}/api/billing/topup/promptpay/${pp2.order.id}/verify-slip`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${ownerToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ slip_reference: "SLIP-WRONG-AMT" }),
      },
    );
    expect(wrongSlipRes.status).toBe(422);

    // Valid slip -> credited once
    slipAmounts.set("SLIP-OK-001", 10000n);
    const okSlip1 = await fetch(
      `${cpUrl}/api/billing/topup/promptpay/${pp2.order.id}/verify-slip`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${ownerToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ slip_reference: "SLIP-OK-001" }),
      },
    );
    expect(okSlip1.status).toBe(200);
    expect(((await okSlip1.json()) as { credited_micro_usd: string }).credited_micro_usd).toBe("2850000");

    // Duplicate slip replay on same order -> duplicate: true, NO double credit
    const dupSlipSameOrder = await fetch(
      `${cpUrl}/api/billing/topup/promptpay/${pp2.order.id}/verify-slip`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${ownerToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ slip_reference: "SLIP-OK-001" }),
      },
    );
    expect(dupSlipSameOrder.status).toBe(200);
    expect(((await dupSlipSameOrder.json()) as { duplicate?: boolean }).duplicate).toBe(true);

    // Order 3: reusing SLIP-OK-001 on another order -> 409 SLIP_ALREADY_USED
    const ppRes3 = await fetch(`${cpUrl}/api/billing/topup/promptpay`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${ownerToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        amount_satang: 10000,
        idempotency_key: "pp-idem-e2e-0003",
      }),
    });
    const pp3 = (await ppRes3.json()) as { order: { id: string } };
    const reusedSlip = await fetch(
      `${cpUrl}/api/billing/topup/promptpay/${pp3.order.id}/verify-slip`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${ownerToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ slip_reference: "SLIP-OK-001" }),
      },
    );
    expect(reusedSlip.status).toBe(409);

    const finalBal = await billingRepo.getTeamBalanceMicro(teamId);
    expect(finalBal).toBe(startBalance + expectedMicro1 + 2_850_000n);
    assertDoubleEntryInvariant();
  });

  test("PromptPay slip verification rejects mismatched receiverId with 422 RECEIVER_MISMATCH and expired pending orders with 422 ORDER_EXPIRED", async () => {
    const startBalance = await billingRepo.getTeamBalanceMicro(teamId);

    // Order A: mismatched receiverId -> 422 RECEIVER_MISMATCH
    const createA = await fetch(`${cpUrl}/api/billing/topup/promptpay`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${ownerToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        amount_satang: 15000,
        idempotency_key: "pp-idem-recv-mismatch-0001",
      }),
    });
    expect(createA.status).toBe(201);
    const ppA = (await createA.json()) as { order: { id: string } };

    slipReceivers.set("SLIP-WRONG-RECV", "0899999999");
    const badRecvRes = await fetch(
      `${cpUrl}/api/billing/topup/promptpay/${ppA.order.id}/verify-slip`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${ownerToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ slip_reference: "SLIP-WRONG-RECV" }),
      },
    );
    expect(badRecvRes.status).toBe(422);
    const badRecvJson = (await badRecvRes.json()) as { error: { code: string } };
    expect(badRecvJson.error.code).toBe("RECEIVER_MISMATCH");
    expect(await billingRepo.getTeamBalanceMicro(teamId)).toBe(startBalance);

    // Order B: expiresAt <= nowMs() while status is still "pending" -> 422 ORDER_EXPIRED
    const createB = await fetch(`${cpUrl}/api/billing/topup/promptpay`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${ownerToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        amount_satang: 15000,
        idempotency_key: "pp-idem-expired-pending-0001",
      }),
    });
    expect(createB.status).toBe(201);
    const ppB = (await createB.json()) as { order: { id: string } };
    const storedB = billingRepo.orders.get(ppB.order.id)!;
    expect(storedB.status).toBe("pending");
    storedB.expiresAt = new Date(Date.now() - 1000);

    const expRes = await fetch(
      `${cpUrl}/api/billing/topup/promptpay/${ppB.order.id}/verify-slip`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${ownerToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ slip_reference: "SLIP-AFTER-EXPIRY" }),
      },
    );
    expect(expRes.status).toBe(422);
    const expJson = (await expRes.json()) as { error: { code: string } };
    expect(expJson.error.code).toBe("ORDER_EXPIRED");
    expect(billingRepo.orders.get(ppB.order.id)!.status).toBe("expired");
    expect(await billingRepo.getTeamBalanceMicro(teamId)).toBe(startBalance);
    assertDoubleEntryInvariant();
  });

  test("RBAC blocks member from /api/admin/* & key deletion; 1-Click Sync generates claude-code/codex/vscode; Pools CRUD masks secrets and publishes Redis snapshot", async () => {
    // RBAC checks
    for (const path of ["/api/admin/pools", "/api/admin/accounts", "/api/admin/proxies"]) {
      const r = await fetch(`${cpUrl}${path}`, {
        headers: { Authorization: `Bearer ${memberToken}` },
      });
      expect(r.status).toBe(403);
    }

    // Mint virtual key as member
    const keyRes = await fetch(`${cpUrl}/api/keys`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${memberToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        name: "sync-key",
        allowed_models: ["gpt-4o-mini"],
      }),
    });
    expect(keyRes.status).toBe(201);
    const { key, plaintext_key } = (await keyRes.json()) as {
      key: { id: string };
      plaintext_key: string;
    };
    const keyHash = createHash("sha256").update(plaintext_key).digest("hex");
    expect(mockRedis.getStringSnapshot(RedisKeys.vkey(keyHash))).not.toBeNull();

    // Member blocked from DELETE /api/keys/:id
    const delForbidden = await fetch(`${cpUrl}/api/keys/${key.id}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${memberToken}` },
    });
    expect(delForbidden.status).toBe(403);

    // 1-Click Agent Sync for all 3 targets
    for (const client of ["claude-code", "codex", "vscode"] as const) {
      const getRes = await fetch(
        `${cpUrl}/api/client-sync/config?client=${client}&key_id=${key.id}`,
        { headers: { Authorization: `Bearer ${memberToken}` } },
      );
      expect(getRes.status).toBe(200);
      const getJson = (await getRes.json()) as {
        client: string;
        filename: string;
        content: string;
      };
      expect(getJson.client).toBe(client);
      expect(getJson.content).toContain("gw.example.test");

      const postRes = await fetch(`${cpUrl}/api/client-sync/generate`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${memberToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ client, key_id: key.id, raw_key: plaintext_key }),
      });
      expect(postRes.status).toBe(200);
      const postJson = (await postRes.json()) as {
        content: string;
        env_vars: Record<string, string>;
      };
      if (client === "codex") {
        // Codex TOML intentionally references env_key rather than hardcoding secret inline
        expect(postJson.content).toContain('env_key = "OPENAI_API_KEY"');
        expect(postJson.content).not.toContain(plaintext_key);
        expect(postJson.env_vars.OPENAI_API_KEY).toBe(plaintext_key);
      } else {
        expect(postJson.content).toContain(plaintext_key);
      }
    }

    // Admin CRUD secret encryption + masking + Redis snapshot publish
    const proxyRes = await fetch(`${cpUrl}/api/admin/proxies`, {
      method: "POST",
      headers: { Authorization: `Bearer ${ownerToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "jp-proxy",
        protocol: "http",
        host: "127.0.0.1",
        port: 8888,
        username: "pxuser",
        password: "super-secret-proxy-pass",
      }),
    });
    expect(proxyRes.status).toBe(201);
    const { proxy } = (await proxyRes.json()) as {
      proxy: { id: string; password_masked: string; has_password: boolean };
    };
    expect(proxy.has_password).toBe(true);
    expect(proxy.password_masked).toBe("****");
    expect(JSON.stringify(proxy)).not.toContain("super-secret-proxy-pass");

    const poolRes = await fetch(`${cpUrl}/api/admin/pools`, {
      method: "POST",
      headers: { Authorization: `Bearer ${ownerToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ name: "prod-pool" }),
    });
    expect(poolRes.status).toBe(201);
    const { pool } = (await poolRes.json()) as { pool: { id: string } };

    const acctRes = await fetch(`${cpUrl}/api/admin/accounts`, {
      method: "POST",
      headers: { Authorization: `Bearer ${ownerToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        pool_id: pool.id,
        name: "openai-secret-acct",
        provider_type: "openai",
        protocol: "openai_chat",
        base_url: "https://api.openai.com",
        api_key: "sk-super-secret-upstream-key-1234",
        proxy_id: proxy.id,
        plugin_config: {
          plugin: "xingchi",
          checkin_token: "chk-super-secret-token-5678",
        },
      }),
    });
    expect(acctRes.status).toBe(201);
    const acctRawText = await acctRes.text();
    expect(acctRawText).not.toContain("sk-super-secret-upstream-key-1234");
    expect(acctRawText).not.toContain("chk-super-secret-token-5678");

    const { account } = JSON.parse(acctRawText) as {
      account: { id: string; api_key_masked: string };
    };
    const storedAcct = await poolsRepo.findAccountById(account.id);
    expect(storedAcct!.apiKeyEncrypted.startsWith("enc:v1:")).toBe(true);
    expect(decryptSecret(storedAcct!.apiKeyEncrypted, TEST_ENC_KEY)).toBe(
      "sk-super-secret-upstream-key-1234",
    );

    // Private Redis gw:pools:snapshot contains decrypted runtime credentials & emitted pool_updated
    const snapRaw = mockRedis.getStringSnapshot(RedisKeys.poolsSnapshot());
    expect(snapRaw).not.toBeNull();
    const snap = JSON.parse(snapRaw!) as {
      pools: Array<{ accounts: Array<{ api_key: string; proxy_url: string }> }>;
    };
    expect(snap.pools[0]?.accounts[0]?.api_key).toBe("sk-super-secret-upstream-key-1234");
    expect(snap.pools[0]?.accounts[0]?.proxy_url).toBe(
      "http://pxuser:super-secret-proxy-pass@127.0.0.1:8888",
    );

    const events = mockRedis.published.filter(
      (p) => p.channel === REDIS_CHANNELS.CONFIG_INVALIDATE,
    );
    expect(
      events.some((e) => (JSON.parse(e.message) as { event: string }).event === "pool_updated"),
    ).toBe(true);
  });
});
