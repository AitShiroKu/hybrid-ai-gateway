import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
} from "node:crypto";
import { SECRET_ENC_PREFIX } from "@gateway/shared-types";

const ALGORITHM = "aes-256-gcm";
const NONCE_BYTES = 12;
const AUTH_TAG_BYTES = 16;
const KEY_HEX_RE = /^[0-9a-fA-F]{64}$/;

function decodeKey(hexKey: string): Buffer {
  if (!KEY_HEX_RE.test(hexKey)) {
    throw new Error(
      "SECRET_ENCRYPTION_KEY must be a 64-character hex string (32 bytes)",
    );
  }
  return Buffer.from(hexKey, "hex");
}

/**
 * Encrypts a secret string using AES-256-GCM.
 * Format: enc:v1:<12-byte-nonce-hex>:<ciphertext+16-byte-tag-hex>
 */
export function encryptSecret(plaintext: string, hexKey: string): string {
  const key = decodeKey(hexKey);
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv(ALGORITHM, key, nonce);
  const ciphertext = Buffer.concat([
    cipher.update(plaintext, "utf8"),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();
  const payload = Buffer.concat([ciphertext, tag]);
  return `${SECRET_ENC_PREFIX}${nonce.toString("hex")}:${payload.toString("hex")}`;
}

/**
 * Decrypts a secret produced by encryptSecret().
 * Rejects malformed envelopes, wrong keys, or tampered ciphertexts/tags.
 */
export function decryptSecret(encrypted: string, hexKey: string): string {
  const key = decodeKey(hexKey);
  if (!encrypted.startsWith(SECRET_ENC_PREFIX)) {
    throw new Error("Invalid encrypted secret prefix (expected enc:v1:)");
  }
  const body = encrypted.slice(SECRET_ENC_PREFIX.length);
  const parts = body.split(":");
  if (parts.length !== 2) {
    throw new Error("Invalid encrypted secret envelope structure");
  }
  const [nonceHex, payloadHex] = parts;
  if (!nonceHex || !payloadHex) {
    throw new Error("Missing nonce or ciphertext in encrypted secret");
  }
  if (!/^[0-9a-fA-F]+$/.test(nonceHex) || !/^[0-9a-fA-F]+$/.test(payloadHex)) {
    throw new Error("Encrypted secret contains non-hex characters");
  }
  if (nonceHex.length % 2 !== 0 || payloadHex.length % 2 !== 0) {
    throw new Error("Encrypted secret hex fields must have even length");
  }
  const nonce = Buffer.from(nonceHex, "hex");
  const payload = Buffer.from(payloadHex, "hex");
  if (nonce.length !== NONCE_BYTES) {
    throw new Error(`Invalid AES-GCM nonce length: ${nonce.length}`);
  }
  if (payload.length < AUTH_TAG_BYTES) {
    throw new Error("Encrypted secret payload shorter than auth tag");
  }
  const ciphertext = payload.subarray(0, payload.length - AUTH_TAG_BYTES);
  const tag = payload.subarray(payload.length - AUTH_TAG_BYTES);

  const decipher = createDecipheriv(ALGORITHM, key, nonce);
  decipher.setAuthTag(tag);
  const plaintext = Buffer.concat([
    decipher.update(ciphertext),
    decipher.final(),
  ]);
  return plaintext.toString("utf8");
}

/**
 * Masks secrets for logs and API responses without leaking key material.
 */
export function maskSecret(secret: string): string {
  if (secret.length === 0) {
    return "";
  }
  if (secret.length <= 12) {
    return "****";
  }
  return `${secret.slice(0, 4)}...${secret.slice(-4)}`;
}
