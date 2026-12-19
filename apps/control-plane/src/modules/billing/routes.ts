import { Elysia } from "elysia";
import {
  PromptPayTopupRequestSchema,
  PromptPayVerifySlipRequestSchema,
  StripeTopupRequestSchema,
  thbSatangToMicroUsd,
  usdCentsToMicroUsd,
} from "@gateway/shared-types";
import {
  authenticateRequest,
  requireAdmin,
  requireRole,
} from "../../lib/auth-guard";
import type { ControlPlaneConfig } from "../../lib/config";
import { assertUuid, parsePagination } from "../../lib/db-utils";
import {
  badRequest,
  conflict,
  handleRouteError,
  notFound,
  unauthorized,
  unprocessable,
} from "../../lib/errors";
import type { RedisSyncService } from "../../lib/redis-sync";
import {
  createPromptPayProvider,
  matchesPromptPayReceiver,
  parseThbDecimalToSatang,
  verifyPromptPayWebhookSignature,
  type PaymentProvider,
} from "./promptpay";
import { renderQrSvgDataUrl } from "./qr";
import {
  toLedgerEntryDTO,
  toTopupOrderDTO,
  type BillingRepository,
} from "./repository";
import {
  createStripeCheckoutSession,
  verifyStripeWebhookSignature,
} from "./stripe";

export interface BillingRoutesDeps {
  repo: BillingRepository;
  redisSync: RedisSyncService;
  config: ControlPlaneConfig;
  promptPayProvider?: PaymentProvider;
  stripeFetchImpl?: typeof fetch;
  nowMs?: () => number;
}

export interface ReconcileSummary {
  expiredCount: number;
  creditedCount: number;
  checkedCount: number;
}

/**
 * Reconciles pending PromptPay orders: marks expired QR orders as `expired`,
 * and optionally credits orders confirmed by an external status probe.
 */
export async function reconcilePendingPromptPayOrders(deps: {
  repo: BillingRepository;
  redisSync: RedisSyncService;
  nowMs?: number;
  confirmPaid?: (
    orderId: string,
  ) => Promise<{ paid: boolean; providerEventId?: string }>;
}): Promise<ReconcileSummary> {
  const now = deps.nowMs ?? Date.now();
  const pending = await deps.repo.listPendingPromptPayOrders();
  let expiredCount = 0;
  let creditedCount = 0;

  for (const order of pending) {
    if (order.status !== "pending") continue;
    if (deps.confirmPaid) {
      const check = await deps.confirmPaid(order.id);
      if (check.paid) {
        const result = await deps.repo.completeOrderWithDoubleEntry({
          orderId: order.id,
          providerEventId: check.providerEventId ?? `reconcile:${order.id}`,
          description: "PromptPay order credited via reconciliation",
        });
        if (!result.duplicate) {
          await deps.redisSync.creditTeamBalance(
            result.order.teamId,
            result.order.amountMicro,
            result.newTeamBalanceMicro,
          );
          creditedCount += 1;
        }
        continue;
      }
    }
    if (order.expiresAt && order.expiresAt.getTime() <= now) {
      const expired = await deps.repo.markOrderExpired(order.id);
      if (expired) expiredCount += 1;
    }
  }

  return {
    expiredCount,
    creditedCount,
    checkedCount: pending.length,
  };
}

export function createBillingRoutes(deps: BillingRoutesDeps) {
  const provider =
    deps.promptPayProvider ?? createPromptPayProvider(deps.config);
  const nowMs = deps.nowMs ?? (() => Date.now());

  return new Elysia({ name: "billing" })
    .get("/api/billing/balance", async ({ headers, set }) => {
      try {
        const claims = await authenticateRequest(headers, deps.config.jwtSecret);
        requireRole(claims, "viewer");
        const availableMicro = await deps.repo.getTeamBalanceMicro(claims.teamId);
        return {
          team_id: claims.teamId,
          available_micro: availableMicro.toString(),
          reserved_micro: "0",
          currency: "USD" as const,
        };
      } catch (err) {
        return handleRouteError(err, set);
      }
    })
    .get("/api/billing/ledger", async ({ headers, query, set }) => {
      try {
        const claims = await authenticateRequest(headers, deps.config.jwtSecret);
        requireRole(claims, "viewer");
        const { limit, offset } = parsePagination({
          limit: typeof query.limit === "string" ? query.limit : undefined,
          offset: typeof query.offset === "string" ? query.offset : undefined,
        });
        const result = await deps.repo.listLedgerEntries(
          claims.teamId,
          limit,
          offset,
        );
        return {
          items: result.items.map(toLedgerEntryDTO),
          total: result.total,
        };
      } catch (err) {
        return handleRouteError(err, set);
      }
    })
    .get("/api/billing/orders", async ({ headers, query, set }) => {
      try {
        const claims = await authenticateRequest(headers, deps.config.jwtSecret);
        requireRole(claims, "viewer");
        const { limit, offset } = parsePagination({
          limit: typeof query.limit === "string" ? query.limit : undefined,
          offset: typeof query.offset === "string" ? query.offset : undefined,
        });
        const result = await deps.repo.listOrders(claims.teamId, limit, offset);
        return {
          items: result.items.map(toTopupOrderDTO),
          total: result.total,
        };
      } catch (err) {
        return handleRouteError(err, set);
      }
    })
    .post("/api/billing/topup/stripe", async ({ headers, body, set }) => {
      try {
        const claims = await authenticateRequest(headers, deps.config.jwtSecret);
        requireAdmin(claims);
        const parsed = StripeTopupRequestSchema.safeParse(body);
        if (!parsed.success) {
          throw badRequest("Invalid Stripe top-up request", {
            issues: parsed.error.issues,
          });
        }

        const existing = await deps.repo.findOrderByIdempotencyKey(
          parsed.data.idempotency_key,
        );
        if (existing) {
          if (existing.teamId !== claims.teamId) {
            throw conflict("Idempotency key already in use", "IDEMPOTENCY_CONFLICT");
          }
          set.status = 200;
          return {
            order: toTopupOrderDTO(existing),
            checkout_url: existing.checkoutUrl ?? "",
          };
        }

        const amountCents = BigInt(parsed.data.amount_cents);
        const amountMicro = usdCentsToMicroUsd(amountCents);
        const orderId = crypto.randomUUID();
        const expiresAt = new Date(nowMs() + 3_600_000);

        const session = await createStripeCheckoutSession(
          {
            orderId,
            teamId: claims.teamId,
            amountCents,
            idempotencyKey: parsed.data.idempotency_key,
            successUrl:
              parsed.data.success_url ??
              `${deps.config.controlPlanePublicUrl}/billing?status=success&order_id=${orderId}`,
            cancelUrl:
              parsed.data.cancel_url ??
              `${deps.config.controlPlanePublicUrl}/billing?status=cancelled&order_id=${orderId}`,
          },
          {
            secretKey: deps.config.stripeSecretKey,
            apiBase: deps.config.stripeApiBase,
            allowMock: deps.config.allowMockBilling,
            fetchImpl: deps.stripeFetchImpl,
          },
        );

        const order = await deps.repo.createOrder({
          id: orderId,
          teamId: claims.teamId,
          userId: claims.sub,
          provider: "stripe",
          amountMicro,
          fiatCurrency: "USD",
          fiatAmountMinor: amountCents,
          fxRateMicroPerThb: null,
          idempotencyKey: parsed.data.idempotency_key,
          providerSessionId: session.sessionId,
          checkoutUrl: session.checkoutUrl,
          expiresAt,
          metadata: { mock: session.mock },
        });

        set.status = 201;
        return {
          order: toTopupOrderDTO(order),
          checkout_url: session.checkoutUrl,
        };
      } catch (err) {
        return handleRouteError(err, set);
      }
    })
    .post(
      "/api/billing/webhooks/stripe",
      async ({ request, headers, set }) => {
        try {
          const rawBody = await request.text();
          const signature =
            headers["stripe-signature"] ?? headers["Stripe-Signature"];
          const sigCheck = verifyStripeWebhookSignature(
            rawBody,
            signature,
            deps.config.stripeWebhookSecret,
            {
              toleranceSeconds: deps.config.stripeWebhookToleranceSeconds,
              nowSeconds: Math.floor(nowMs() / 1000),
            },
          );
          if (!sigCheck.valid) {
            throw unauthorized(
              `Invalid Stripe webhook signature (${sigCheck.reason ?? "invalid"})`,
            );
          }

          let event: {
            id?: string;
            type?: string;
            data?: {
              object?: {
                id?: string;
                client_reference_id?: string;
                metadata?: { order_id?: string };
                amount_total?: number | string | null;
                currency?: string | null;
                payment_status?: string;
              };
            };
          };
          try {
            event = JSON.parse(rawBody);
          } catch {
            throw badRequest("Malformed Stripe webhook JSON body");
          }

          if (!event.id || !event.type) {
            throw badRequest("Stripe event missing id or type");
          }

          const existingByEvent = await deps.repo.findOrderByProviderEventId(
            event.id,
          );
          if (existingByEvent) {
            return { received: true, duplicate: true };
          }

          if (
            event.type === "checkout.session.completed" ||
            event.type === "checkout.session.async_payment_succeeded"
          ) {
            const obj = event.data?.object;
            if (
              event.type === "checkout.session.completed" &&
              obj?.payment_status !== "paid"
            ) {
              return { received: true, ignored: true };
            }
            if (
              event.type === "checkout.session.async_payment_succeeded" &&
              obj?.payment_status !== undefined &&
              obj.payment_status !== "paid"
            ) {
              return { received: true, ignored: true };
            }

            const orderId =
              obj?.metadata?.order_id ?? obj?.client_reference_id ?? "";
            if (!orderId) {
              throw badRequest("Stripe session event missing order_id");
            }
            const order = await deps.repo.findOrderById(orderId);
            if (!order) {
              throw notFound("Top-up order not found");
            }

            if (
              typeof obj?.currency !== "string" ||
              obj.currency.toLowerCase() !== "usd"
            ) {
              throw unprocessable(
                "AMOUNT_MISMATCH",
                `Stripe session currency (${String(obj?.currency ?? "")}) does not match expected USD`,
              );
            }

            const rawAmount = obj?.amount_total;
            let paidCents: bigint;
            if (
              typeof rawAmount === "number" &&
              Number.isSafeInteger(rawAmount) &&
              rawAmount >= 0
            ) {
              paidCents = BigInt(rawAmount);
            } else if (typeof rawAmount === "string" && /^\d+$/.test(rawAmount)) {
              paidCents = BigInt(rawAmount);
            } else {
              throw unprocessable(
                "AMOUNT_MISMATCH",
                "Stripe session amount_total is missing or invalid",
              );
            }

            if (paidCents !== order.fiatAmountMinor) {
              throw unprocessable(
                "AMOUNT_MISMATCH",
                `Stripe session amount_total (${paidCents} cents) does not match order (${order.fiatAmountMinor} cents)`,
              );
            }

            const result = await deps.repo.completeOrderWithDoubleEntry({
              orderId: order.id,
              providerEventId: event.id,
              description: `Stripe checkout completed (${event.id})`,
              metadata: { stripe_event_type: event.type },
            });
            if (!result.duplicate) {
              await deps.redisSync.creditTeamBalance(
                result.order.teamId,
                result.order.amountMicro,
                result.newTeamBalanceMicro,
              );
            }
            return { received: true, duplicate: result.duplicate };
          }

          return { received: true };
        } catch (err) {
          return handleRouteError(err, set);
        }
      },
      { parse: "none" },
    )
    .post("/api/billing/topup/promptpay", async ({ headers, body, set }) => {
      try {
        const claims = await authenticateRequest(headers, deps.config.jwtSecret);
        requireAdmin(claims);
        const parsed = PromptPayTopupRequestSchema.safeParse(body);
        if (!parsed.success) {
          throw badRequest("Invalid PromptPay top-up request", {
            issues: parsed.error.issues,
          });
        }

        const existing = await deps.repo.findOrderByIdempotencyKey(
          parsed.data.idempotency_key,
        );
        if (existing) {
          if (existing.teamId !== claims.teamId) {
            throw conflict("Idempotency key already in use", "IDEMPOTENCY_CONFLICT");
          }
          const qrPayload = existing.qrPayload ?? "";
          set.status = 200;
          return {
            order: toTopupOrderDTO(existing),
            qr_payload: qrPayload,
            qr_svg_data_url: qrPayload ? renderQrSvgDataUrl(qrPayload) : "",
            expected_micro_usd: existing.amountMicro.toString(),
            fx_rate_micro_per_thb: (
              existing.fxRateMicroPerThb ?? deps.config.thbToMicroUsdRate
            ).toString(),
          };
        }

        const amountSatang = BigInt(parsed.data.amount_satang);
        const fxRate = deps.config.thbToMicroUsdRate;
        const expectedMicroUsd = thbSatangToMicroUsd(amountSatang, fxRate);
        if (expectedMicroUsd <= 0n) {
          throw badRequest("Amount too small to convert to at least 1 micro_usd");
        }

        const orderId = crypto.randomUUID();
        const expiresAt = new Date(
          nowMs() + deps.config.promptPayQrTtlSeconds * 1000,
        );
        const qrResult = await provider.createPromptPayQr({
          orderId,
          amountSatang,
          idempotencyKey: parsed.data.idempotency_key,
          expiresAt,
        });

        const order = await deps.repo.createOrder({
          id: orderId,
          teamId: claims.teamId,
          userId: claims.sub,
          provider: "promptpay",
          amountMicro: expectedMicroUsd,
          fiatCurrency: "THB",
          fiatAmountMinor: amountSatang,
          fxRateMicroPerThb: fxRate,
          idempotencyKey: parsed.data.idempotency_key,
          providerSessionId: qrResult.providerSessionId,
          qrPayload: qrResult.qrPayload,
          expiresAt: qrResult.expiresAt,
          metadata: { promptpay_provider: provider.name },
        });

        set.status = 201;
        return {
          order: toTopupOrderDTO(order),
          qr_payload: qrResult.qrPayload,
          qr_svg_data_url: qrResult.qrSvgDataUrl,
          expected_micro_usd: expectedMicroUsd.toString(),
          fx_rate_micro_per_thb: fxRate.toString(),
        };
      } catch (err) {
        return handleRouteError(err, set);
      }
    })
    .post(
      "/api/billing/webhooks/promptpay",
      async ({ request, headers, set }) => {
        try {
          const rawBody = await request.text();
          const signature =
            headers["x-promptpay-signature"] ??
            headers["X-PromptPay-Signature"];
          if (
            !verifyPromptPayWebhookSignature(
              rawBody,
              signature,
              deps.config.promptPayWebhookSecret,
            )
          ) {
            throw unauthorized("Invalid PromptPay webhook signature");
          }

          let payload: {
            event_id?: string;
            order_id?: string;
            status?: string;
            amount_satang?: string | number;
            amount_thb?: string;
            slip_reference?: string;
          };
          try {
            payload = JSON.parse(rawBody);
          } catch {
            throw badRequest("Malformed PromptPay webhook JSON body");
          }

          if (!payload.event_id || !payload.order_id) {
            throw badRequest("PromptPay webhook missing event_id or order_id");
          }

          const existingByEvent = await deps.repo.findOrderByProviderEventId(
            payload.event_id,
          );
          if (existingByEvent) {
            return { received: true, duplicate: true };
          }

          const status = (payload.status ?? "paid").toLowerCase();
          if (status !== "paid" && status !== "completed" && status !== "succeeded") {
            return { received: true };
          }

          const order = await deps.repo.findOrderById(payload.order_id);
          if (!order) {
            throw notFound("Top-up order not found");
          }

          if (payload.amount_satang !== undefined) {
            const paidSatang = BigInt(String(payload.amount_satang));
            if (paidSatang !== order.fiatAmountMinor) {
              throw unprocessable(
                "AMOUNT_MISMATCH",
                `Webhook amount_satang (${paidSatang}) does not match order (${order.fiatAmountMinor})`,
              );
            }
          } else if (payload.amount_thb !== undefined) {
            const paidSatang = parseThbDecimalToSatang(payload.amount_thb);
            if (paidSatang !== order.fiatAmountMinor) {
              throw unprocessable(
                "AMOUNT_MISMATCH",
                `Webhook amount_thb (${paidSatang} satang) does not match order (${order.fiatAmountMinor} satang)`,
              );
            }
          }

          const result = await deps.repo.completeOrderWithDoubleEntry({
            orderId: order.id,
            providerEventId: payload.event_id,
            slipReference: payload.slip_reference ?? null,
            description: `PromptPay webhook paid (${payload.event_id})`,
          });

          if (!result.duplicate) {
            await deps.redisSync.creditTeamBalance(
              result.order.teamId,
              result.order.amountMicro,
              result.newTeamBalanceMicro,
            );
          }

          return { received: true, duplicate: result.duplicate };
        } catch (err) {
          return handleRouteError(err, set);
        }
      },
      { parse: "none" },
    )
    .post(
      "/api/billing/topup/promptpay/:orderId/verify-slip",
      async ({ headers, params, body, set }) => {
        try {
          const claims = await authenticateRequest(headers, deps.config.jwtSecret);
          requireAdmin(claims);
          const orderId = assertUuid(params.orderId, "orderId");
          const parsed = PromptPayVerifySlipRequestSchema.safeParse(body);
          if (!parsed.success) {
            throw badRequest("Invalid slip verification payload", {
              issues: parsed.error.issues,
            });
          }

          const order = await deps.repo.findOrderById(orderId);
          if (!order || order.teamId !== claims.teamId) {
            throw notFound("Top-up order not found");
          }
          if (order.provider !== "promptpay") {
            throw badRequest("Slip verification is only supported for PromptPay orders");
          }
          if (order.status === "expired") {
            throw unprocessable("ORDER_EXPIRED", "PromptPay order has expired");
          }
          if (order.status === "completed") {
            if (
              order.slipReference &&
              order.slipReference !== parsed.data.slip_reference
            ) {
              throw conflict("Order already completed with a different slip", "ORDER_ALREADY_COMPLETED");
            }
            return {
              order: toTopupOrderDTO(order),
              credited_micro_usd: order.amountMicro.toString(),
              duplicate: true,
            };
          }
          if (order.expiresAt && order.expiresAt.getTime() <= nowMs()) {
            await deps.repo.markOrderExpired(order.id);
            throw unprocessable("ORDER_EXPIRED", "PromptPay order has expired");
          }

          const existingSlip = await deps.repo.findOrderBySlipReference(
            parsed.data.slip_reference,
          );
          if (existingSlip && existingSlip.id !== order.id) {
            throw conflict(
              "Slip reference has already been redeemed",
              "SLIP_ALREADY_USED",
            );
          }

          if (!provider.verifySlip) {
            throw unprocessable(
              "SLIP_VERIFICATION_UNSUPPORTED",
              `Active provider "${provider.name}" does not support slip verification`,
            );
          }

          const verifyResult = await provider.verifySlip({
            slipReference: parsed.data.slip_reference,
            slipPayload: parsed.data.slip_payload,
            expectedAmountSatang: order.fiatAmountMinor,
          });

          if (!verifyResult.verified) {
            throw unprocessable(
              "SLIP_VERIFICATION_FAILED",
              verifyResult.reason ?? "Bank slip could not be verified",
            );
          }

          if (
            !matchesPromptPayReceiver(
              verifyResult.receiverId,
              deps.config.promptPayReceiverId,
            )
          ) {
            throw unprocessable(
              "RECEIVER_MISMATCH",
              "Slip receiver does not match configured PromptPay receiver",
            );
          }

          if (
            verifyResult.transferredAt &&
            verifyResult.transferredAt.getTime() < order.createdAt.getTime()
          ) {
            throw unprocessable(
              "SLIP_PREDATES_ORDER",
              "Slip transfer timestamp predates order creation",
            );
          }

          if (verifyResult.amountSatang !== order.fiatAmountMinor) {
            throw unprocessable(
              "AMOUNT_MISMATCH",
              `Slip amount (${verifyResult.amountSatang} satang) does not match order (${order.fiatAmountMinor} satang)`,
            );
          }

          // Check canonical slip reference returned by provider (transRef) too
          if (verifyResult.slipReference !== parsed.data.slip_reference) {
            const existingCanonical = await deps.repo.findOrderBySlipReference(
              verifyResult.slipReference,
            );
            if (existingCanonical && existingCanonical.id !== order.id) {
              throw conflict(
                "Slip transaction reference has already been redeemed",
                "SLIP_ALREADY_USED",
              );
            }
          }

          const completed = await deps.repo.completeOrderWithDoubleEntry({
            orderId: order.id,
            slipReference: verifyResult.slipReference,
            description: `PromptPay slip verified (${verifyResult.slipReference})`,
          });

          if (!completed.duplicate) {
            await deps.redisSync.creditTeamBalance(
              completed.order.teamId,
              completed.order.amountMicro,
              completed.newTeamBalanceMicro,
            );
          }

          return {
            order: toTopupOrderDTO(completed.order),
            credited_micro_usd: completed.order.amountMicro.toString(),
            duplicate: completed.duplicate,
          };
        } catch (err) {
          return handleRouteError(err, set);
        }
      },
    );
}
