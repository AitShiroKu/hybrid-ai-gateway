import { createHmac, timingSafeEqual } from "node:crypto";
import type { ControlPlaneConfig } from "../../lib/config";
import { formatSatangDecimal } from "../../lib/db-utils";
import { renderQrSvgDataUrl } from "./qr";

const PROMPTPAY_AID = "A000000677010111";
const THB_CURRENCY_CODE = "764";

function tlv(tag: string, value: string): string {
  const len = value.length.toString().padStart(2, "0");
  return `${tag}${len}${value}`;
}

/**
 * CRC16-CCITT (FALSE): polynomial 0x1021, initial value 0xFFFF, no final XOR.
 * Standard check vector: crc16Ccitt("123456789") === "29B1".
 */
export function crc16Ccitt(input: string): string {
  let crc = 0xffff;
  for (let i = 0; i < input.length; i++) {
    crc ^= input.charCodeAt(i) << 8;
    for (let bit = 0; bit < 8; bit++) {
      if ((crc & 0x8000) !== 0) {
        crc = ((crc << 1) ^ 0x1021) & 0xffff;
      } else {
        crc = (crc << 1) & 0xffff;
      }
    }
  }
  return crc.toString(16).toUpperCase().padStart(4, "0");
}

export type PromptPayTargetKind = "phone" | "national_id" | "ewallet";

export function normalizePromptPayTarget(receiverId: string): {
  kind: PromptPayTargetKind;
  subtag: "01" | "02" | "03";
  value: string;
} {
  const digits = receiverId.replace(/\D/g, "");
  if (digits.length === 15) {
    return { kind: "ewallet", subtag: "03", value: digits };
  }
  if (digits.length === 13) {
    // Already normalized Thai phone (0066XXXXXXXXX) vs 13-digit national/tax ID
    if (digits.startsWith("0066")) {
      return { kind: "phone", subtag: "01", value: digits };
    }
    return { kind: "national_id", subtag: "02", value: digits };
  }
  if (digits.length === 10 && digits.startsWith("0")) {
    return { kind: "phone", subtag: "01", value: `0066${digits.slice(1)}` };
  }
  if (digits.length === 11 && digits.startsWith("66")) {
    return { kind: "phone", subtag: "01", value: `00${digits}` };
  }
  if (digits.length === 9) {
    return { kind: "phone", subtag: "01", value: `0066${digits}` };
  }
  throw new Error(
    `Invalid PromptPay receiver ID "${receiverId}" (expected Thai phone, 13-digit tax/national ID, or 15-digit e-Wallet ID)`,
  );
}

/**
 * Pure EMVCo Merchant-Presented PromptPay QR Payload generator.
 * ZERO IEEE-754 floats: accepts integer satang as bigint.
 */
export function buildPromptPayPayload(
  receiverId: string,
  amountSatang?: bigint,
): string {
  const target = normalizePromptPayTarget(receiverId);
  const merchantInfo = tlv("00", PROMPTPAY_AID) + tlv(target.subtag, target.value);

  const isDynamic = amountSatang !== undefined && amountSatang > 0n;
  const parts = [
    tlv("00", "01"), // Payload Format Indicator
    tlv("01", isDynamic ? "12" : "11"), // 12=Dynamic, 11=Static
    tlv("29", merchantInfo), // PromptPay Merchant Account Info
    tlv("53", THB_CURRENCY_CODE), // THB (764)
  ];

  if (amountSatang !== undefined) {
    if (amountSatang <= 0n) {
      throw new RangeError("PromptPay amountSatang must be strictly positive");
    }
    parts.push(tlv("54", formatSatangDecimal(amountSatang)));
  }

  parts.push(tlv("58", "TH"));
  const withoutCrc = `${parts.join("")}6304`;
  return `${withoutCrc}${crc16Ccitt(withoutCrc)}`;
}

export function verifyPromptPayWebhookSignature(
  rawBody: string,
  signatureHeader: string | undefined,
  secret: string,
): boolean {
  if (!signatureHeader || !secret) return false;
  const providedHex = signatureHeader.trim().replace(/^sha256=/i, "");
  if (!/^[0-9a-fA-F]{64}$/.test(providedHex)) return false;
  const expected = createHmac("sha256", secret).update(rawBody, "utf8").digest();
  const provided = Buffer.from(providedHex, "hex");
  return expected.length === provided.length && timingSafeEqual(expected, provided);
}

// ── Pluggable PromptPay Provider Adapters ────────────────────────────────────

export interface PromptPayChargeResult {
  qrPayload: string;
  qrSvgDataUrl: string;
  providerSessionId: string;
  expiresAt: Date;
}

export interface SlipVerificationResult {
  verified: boolean;
  slipReference: string;
  amountSatang: bigint;
  receiverId: string | null;
  reason: string | null;
}

export interface PaymentProvider {
  readonly name: string;
  createPromptPayQr(input: {
    orderId: string;
    amountSatang: bigint;
    idempotencyKey: string;
    expiresAt: Date;
  }): Promise<PromptPayChargeResult>;
  verifySlip?(input: {
    slipReference: string;
    slipPayload?: string;
    expectedAmountSatang: bigint;
  }): Promise<SlipVerificationResult>;
}

/**
 * Parses a decimal THB string (e.g. "100.5", "350.00") into integer satang (bigint)
 * with zero IEEE-754 floating-point math.
 */
export function parseThbDecimalToSatang(value: unknown): bigint {
  if (typeof value === "bigint") return value * 100n;
  const str = String(value).trim();
  const match = /^(\d+)(?:\.(\d{1,2}))?$/.exec(str);
  if (!match || !match[1]) {
    throw new Error(`Invalid THB amount string: "${str}"`);
  }
  const baht = BigInt(match[1]);
  const fracStr = (match[2] ?? "").padEnd(2, "0");
  return baht * 100n + BigInt(fracStr);
}

/**
 * Local EMVCo PromptPay generator + deterministic dev/mock slip verifier.
 */
export class MockPromptPayProvider implements PaymentProvider {
  readonly name = "mock";
  constructor(private readonly receiverId: string) {}

  async createPromptPayQr(input: {
    orderId: string;
    amountSatang: bigint;
    idempotencyKey: string;
    expiresAt: Date;
  }): Promise<PromptPayChargeResult> {
    const qrPayload = buildPromptPayPayload(this.receiverId, input.amountSatang);
    return {
      qrPayload,
      qrSvgDataUrl: renderQrSvgDataUrl(qrPayload),
      providerSessionId: `mock_pp_${input.orderId}`,
      expiresAt: input.expiresAt,
    };
  }

  async verifySlip(input: {
    slipReference: string;
    slipPayload?: string;
    expectedAmountSatang: bigint;
  }): Promise<SlipVerificationResult> {
    return {
      verified: true,
      slipReference: input.slipReference,
      amountSatang: input.expectedAmountSatang,
      receiverId: this.receiverId,
      reason: null,
    };
  }
}

/**
 * Omise PromptPay charge adapter (uses Omise Sources API when secret key is configured).
 */
export class OmisePromptPayProvider implements PaymentProvider {
  readonly name = "omise";
  constructor(
    private readonly options: {
      secretKey: string;
      apiBase: string;
      receiverId: string;
      fetchImpl?: typeof fetch;
    },
  ) {}

  async createPromptPayQr(input: {
    orderId: string;
    amountSatang: bigint;
    idempotencyKey: string;
    expiresAt: Date;
  }): Promise<PromptPayChargeResult> {
    if (!this.options.secretKey) {
      const qrPayload = buildPromptPayPayload(
        this.options.receiverId,
        input.amountSatang,
      );
      return {
        qrPayload,
        qrSvgDataUrl: renderQrSvgDataUrl(qrPayload),
        providerSessionId: `omise_local_${input.orderId}`,
        expiresAt: input.expiresAt,
      };
    }

    const fetchFn = this.options.fetchImpl ?? fetch;
    const auth = Buffer.from(`${this.options.secretKey}:`, "utf8").toString(
      "base64",
    );
    const body = new URLSearchParams({
      amount: input.amountSatang.toString(),
      currency: "THB",
      "source[type]": "promptpay",
      "metadata[order_id]": input.orderId,
    });
    const res = await fetchFn(`${this.options.apiBase}/charges`, {
      method: "POST",
      headers: {
        authorization: `Basic ${auth}`,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: body.toString(),
    });
    if (!res.ok) {
      throw new Error(`Omise charge creation failed with HTTP ${res.status}`);
    }
    const data = (await res.json()) as {
      id?: string;
      source?: { scannable_code?: { image?: { download_uri?: string } } };
    };
    const qrPayload = buildPromptPayPayload(
      this.options.receiverId,
      input.amountSatang,
    );
    return {
      qrPayload,
      qrSvgDataUrl:
        data.source?.scannable_code?.image?.download_uri ??
        renderQrSvgDataUrl(qrPayload),
      providerSessionId: data.id ?? `omise_${input.orderId}`,
      expiresAt: input.expiresAt,
    };
  }
}

/**
 * GB Prime Pay PromptPay QR adapter.
 */
export class GbPrimePromptPayProvider implements PaymentProvider {
  readonly name = "gbprime";
  constructor(
    private readonly options: {
      token: string;
      apiBase: string;
      receiverId: string;
      fetchImpl?: typeof fetch;
    },
  ) {}

  async createPromptPayQr(input: {
    orderId: string;
    amountSatang: bigint;
    idempotencyKey: string;
    expiresAt: Date;
  }): Promise<PromptPayChargeResult> {
    if (!this.options.token) {
      const qrPayload = buildPromptPayPayload(
        this.options.receiverId,
        input.amountSatang,
      );
      return {
        qrPayload,
        qrSvgDataUrl: renderQrSvgDataUrl(qrPayload),
        providerSessionId: `gbprime_local_${input.orderId}`,
        expiresAt: input.expiresAt,
      };
    }

    const fetchFn = this.options.fetchImpl ?? fetch;
    const body = new URLSearchParams({
      token: this.options.token,
      referenceNo: input.orderId.replace(/-/g, "").slice(0, 15),
      amount: formatSatangDecimal(input.amountSatang),
      detail: `Gateway Top-up ${input.orderId}`,
    });
    const res = await fetchFn(`${this.options.apiBase}/v3/qrcode/text`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: body.toString(),
    });
    if (!res.ok) {
      throw new Error(`GB Prime Pay QR request failed with HTTP ${res.status}`);
    }
    const data = (await res.json()) as {
      qrcode?: string;
      gbpReferenceNo?: string;
    };
    const qrPayload =
      data.qrcode ??
      buildPromptPayPayload(this.options.receiverId, input.amountSatang);
    return {
      qrPayload,
      qrSvgDataUrl: renderQrSvgDataUrl(qrPayload),
      providerSessionId: data.gbpReferenceNo ?? `gbprime_${input.orderId}`,
      expiresAt: input.expiresAt,
    };
  }
}

/**
 * SlipOK Thai bank transfer slip verification adapter.
 */
export class SlipOkVerifierProvider implements PaymentProvider {
  readonly name = "slipok";
  constructor(
    private readonly options: {
      apiKey: string;
      branchId: string;
      apiBase: string;
      receiverId: string;
      fetchImpl?: typeof fetch;
    },
  ) {}

  async createPromptPayQr(input: {
    orderId: string;
    amountSatang: bigint;
    idempotencyKey: string;
    expiresAt: Date;
  }): Promise<PromptPayChargeResult> {
    const qrPayload = buildPromptPayPayload(
      this.options.receiverId,
      input.amountSatang,
    );
    return {
      qrPayload,
      qrSvgDataUrl: renderQrSvgDataUrl(qrPayload),
      providerSessionId: `slipok_${input.orderId}`,
      expiresAt: input.expiresAt,
    };
  }

  async verifySlip(input: {
    slipReference: string;
    slipPayload?: string;
    expectedAmountSatang: bigint;
  }): Promise<SlipVerificationResult> {
    if (!this.options.apiKey || !this.options.branchId) {
      throw new Error("SLIPOK_API_KEY and SLIPOK_BRANCH_ID are required for live slip verification");
    }

    const fetchFn = this.options.fetchImpl ?? fetch;
    const url = `${this.options.apiBase}/${encodeURIComponent(this.options.branchId)}`;
    const res = await fetchFn(url, {
      method: "POST",
      headers: {
        "x-authorization": this.options.apiKey,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        ...(input.slipPayload ? { data: input.slipPayload } : {}),
        amount: formatSatangDecimal(input.expectedAmountSatang),
        log: true,
      }),
    });

    if (!res.ok) {
      return {
        verified: false,
        slipReference: input.slipReference,
        amountSatang: 0n,
        receiverId: null,
        reason: `SlipOK returned HTTP ${res.status}`,
      };
    }

    const payload = (await res.json()) as {
      success?: boolean;
      data?: {
        transRef?: string;
        amount?: string | number;
        receiver?: { proxy?: { value?: string }; account?: { value?: string } };
      };
      message?: string;
    };

    if (!payload.success || !payload.data) {
      return {
        verified: false,
        slipReference: input.slipReference,
        amountSatang: 0n,
        receiverId: null,
        reason: payload.message ?? "Slip verification failed",
      };
    }

    const amountSatang = parseThbDecimalToSatang(payload.data.amount ?? "0");
    return {
      verified: true,
      slipReference: payload.data.transRef ?? input.slipReference,
      amountSatang,
      receiverId:
        payload.data.receiver?.proxy?.value ??
        payload.data.receiver?.account?.value ??
        null,
      reason: null,
    };
  }
}

export function createPromptPayProvider(
  config: ControlPlaneConfig,
): PaymentProvider {
  switch (config.promptPayProvider) {
    case "omise":
      return new OmisePromptPayProvider({
        secretKey: config.omiseSecretKey,
        apiBase: config.omiseApiBase,
        receiverId: config.promptPayReceiverId,
      });
    case "gbprime":
      return new GbPrimePromptPayProvider({
        token: config.gbPrimeToken,
        apiBase: config.gbPrimeApiBase,
        receiverId: config.promptPayReceiverId,
      });
    case "slipok":
      return new SlipOkVerifierProvider({
        apiKey: config.slipOkApiKey,
        branchId: config.slipOkBranchId,
        apiBase: config.slipOkApiBase,
        receiverId: config.promptPayReceiverId,
      });
    case "mock":
    default:
      return new MockPromptPayProvider(config.promptPayReceiverId);
  }
}
