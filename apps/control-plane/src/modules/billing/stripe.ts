import { createHmac, timingSafeEqual } from "node:crypto";

export interface StripeCheckoutInput {
  orderId: string;
  teamId: string;
  amountCents: bigint;
  idempotencyKey: string;
  successUrl: string;
  cancelUrl: string;
}

export interface StripeCheckoutResult {
  sessionId: string;
  checkoutUrl: string;
  mock: boolean;
}

export interface StripeAdapterOptions {
  secretKey: string;
  apiBase: string;
  allowMock: boolean;
  fetchImpl?: typeof fetch;
}

function isPlaceholderStripeKey(key: string): boolean {
  return (
    !key ||
    key.includes("replace_me") ||
    key === "mock" ||
    key.startsWith("sk_mock_")
  );
}

export async function createStripeCheckoutSession(
  input: StripeCheckoutInput,
  options: StripeAdapterOptions,
): Promise<StripeCheckoutResult> {
  if (isPlaceholderStripeKey(options.secretKey)) {
    if (!options.allowMock) {
      throw new Error("STRIPE_SECRET_KEY is not configured");
    }
    const sessionId = `cs_mock_${input.orderId.replace(/-/g, "").slice(0, 24)}`;
    return {
      sessionId,
      checkoutUrl: `https://checkout.stripe.test/pay/${sessionId}?amount_cents=${input.amountCents}`,
      mock: true,
    };
  }

  const fetchFn = options.fetchImpl ?? fetch;
  const params = new URLSearchParams({
    mode: "payment",
    success_url: input.successUrl,
    cancel_url: input.cancelUrl,
    client_reference_id: input.orderId,
    "line_items[0][quantity]": "1",
    "line_items[0][price_data][currency]": "usd",
    "line_items[0][price_data][unit_amount]": input.amountCents.toString(),
    "line_items[0][price_data][product_data][name]": "Hybrid AI Gateway Credits",
    "metadata[order_id]": input.orderId,
    "metadata[team_id]": input.teamId,
  });

  const res = await fetchFn(`${options.apiBase}/v1/checkout/sessions`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${options.secretKey}`,
      "content-type": "application/x-www-form-urlencoded",
      "idempotency-key": input.idempotencyKey,
    },
    body: params.toString(),
  });

  if (!res.ok) {
    throw new Error(`Stripe checkout session creation failed with HTTP ${res.status}`);
  }

  const data = (await res.json()) as { id?: string; url?: string };
  if (!data.id || !data.url) {
    throw new Error("Stripe response missing session id or url");
  }

  return {
    sessionId: data.id,
    checkoutUrl: data.url,
    mock: false,
  };
}

export interface StripeSigVerifyResult {
  valid: boolean;
  reason?: string;
  timestampSeconds?: number;
}

/**
 * Verifies Stripe-Signature HMAC-SHA256 header (`t=<ts>,v1=<hex>[,v1=<hex>]`)
 * against the exact raw request body with constant-time comparison and timestamp tolerance.
 */
export function verifyStripeWebhookSignature(
  rawBody: string,
  signatureHeader: string | undefined,
  webhookSecret: string,
  options?: { toleranceSeconds?: number; nowSeconds?: number },
): StripeSigVerifyResult {
  if (!signatureHeader || !webhookSecret) {
    return { valid: false, reason: "missing_signature_or_secret" };
  }

  const tolerance = options?.toleranceSeconds ?? 300;
  const nowSeconds = options?.nowSeconds ?? Math.floor(Date.now() / 1000);

  let timestampRaw: string | undefined;
  const signatures: string[] = [];

  for (const part of signatureHeader.split(",")) {
    const eqIdx = part.indexOf("=");
    if (eqIdx === -1) continue;
    const key = part.slice(0, eqIdx).trim();
    const val = part.slice(eqIdx + 1).trim();
    if (key === "t") {
      timestampRaw = val;
    } else if (key === "v1" && val.length > 0) {
      signatures.push(val);
    }
  }

  if (!timestampRaw || !/^\d+$/.test(timestampRaw) || signatures.length === 0) {
    return { valid: false, reason: "malformed_signature_header" };
  }

  const timestampSeconds = Number(timestampRaw);
  if (Math.abs(nowSeconds - timestampSeconds) > tolerance) {
    return {
      valid: false,
      reason: "timestamp_outside_tolerance",
      timestampSeconds,
    };
  }

  const signedPayload = `${timestampRaw}.${rawBody}`;
  const expected = createHmac("sha256", webhookSecret)
    .update(signedPayload, "utf8")
    .digest();

  for (const sigHex of signatures) {
    if (!/^[0-9a-fA-F]{64}$/.test(sigHex)) continue;
    const provided = Buffer.from(sigHex, "hex");
    if (provided.length === expected.length && timingSafeEqual(expected, provided)) {
      return { valid: true, timestampSeconds };
    }
  }

  return { valid: false, reason: "signature_mismatch", timestampSeconds };
}
