import { scryptSync, timingSafeEqual } from "node:crypto";
import { jwtVerify, SignJWT } from "jose";
import { ROLE_RANK, TEAM_ROLES, type TeamRole } from "@gateway/shared-types";
import { forbidden, unauthorized } from "./errors";

export interface AuthClaims {
  sub: string;
  email: string;
  name: string;
  teamId: string;
  role: TeamRole;
}

const SCRYPT_PREFIX = "scrypt:";

function encodeJwtSecret(secret: string): Uint8Array {
  return new TextEncoder().encode(secret);
}

/**
 * Hashes password using Bun.password.hash (Argon2id by default).
 */
export async function hashPassword(password: string): Promise<string> {
  return Bun.password.hash(password);
}

/**
 * Verifies password hashes produced by Bun.password.hash (Argon2/bcrypt)
 * and the scrypt:<salt>:<hex> format produced by packages/db/src/seed.ts.
 */
export async function verifyPassword(
  password: string,
  storedHash: string,
): Promise<boolean> {
  if (!password || !storedHash) return false;
  if (storedHash.startsWith(SCRYPT_PREFIX)) {
    const parts = storedHash.slice(SCRYPT_PREFIX.length).split(":");
    if (parts.length !== 2) return false;
    const [salt, expectedHex] = parts;
    if (!salt || !expectedHex || !/^[0-9a-fA-F]+$/.test(expectedHex)) {
      return false;
    }
    const derived = scryptSync(password, salt, 64);
    const expected = Buffer.from(expectedHex, "hex");
    if (derived.length !== expected.length) return false;
    return timingSafeEqual(derived, expected);
  }
  try {
    return await Bun.password.verify(password, storedHash);
  } catch {
    return false;
  }
}

export async function signAuthJwt(
  claims: AuthClaims,
  secret: string,
  expiresIn = "24h",
): Promise<string> {
  return new SignJWT({
    email: claims.email,
    name: claims.name,
    teamId: claims.teamId,
    role: claims.role,
  })
    .setProtectedHeader({ alg: "HS256", typ: "JWT" })
    .setSubject(claims.sub)
    .setIssuedAt()
    .setExpirationTime(expiresIn)
    .sign(encodeJwtSecret(secret));
}

function isTeamRole(value: unknown): value is TeamRole {
  return (
    typeof value === "string" &&
    (TEAM_ROLES as readonly string[]).includes(value)
  );
}

export async function verifyAuthJwt(
  token: string,
  secret: string,
): Promise<AuthClaims> {
  try {
    const { payload } = await jwtVerify(token, encodeJwtSecret(secret), {
      algorithms: ["HS256"],
    });
    const sub = payload.sub;
    const email = payload.email;
    const name = typeof payload.name === "string" ? payload.name : "";
    const teamId =
      typeof payload.teamId === "string"
        ? payload.teamId
        : typeof payload.team_id === "string"
          ? payload.team_id
          : "";
    const role = payload.role;

    if (
      typeof sub !== "string" ||
      !sub ||
      typeof email !== "string" ||
      !email ||
      !teamId ||
      !isTeamRole(role)
    ) {
      throw unauthorized("Invalid token claims");
    }

    return { sub, email, name, teamId, role };
  } catch (err) {
    if (err instanceof Error && err.name === "AppError") {
      throw err;
    }
    throw unauthorized("Invalid or expired authentication token");
  }
}

export function extractBearerToken(
  authHeader: string | undefined | null,
): string {
  if (!authHeader) {
    throw unauthorized("Missing Authorization header");
  }
  const match = /^Bearer\s+(\S+)$/i.exec(authHeader.trim());
  if (!match || !match[1]) {
    throw unauthorized("Invalid Authorization header format (expected Bearer <token>)");
  }
  return match[1];
}

export async function authenticateRequest(
  headers: Record<string, string | undefined>,
  jwtSecret: string,
): Promise<AuthClaims> {
  const token = extractBearerToken(
    headers.authorization ?? headers.Authorization,
  );
  return verifyAuthJwt(token, jwtSecret);
}

export function hasRole(role: TeamRole, minimum: TeamRole): boolean {
  return ROLE_RANK[role] >= ROLE_RANK[minimum];
}

export function requireRole(claims: AuthClaims, minimum: TeamRole): void {
  if (!hasRole(claims.role, minimum)) {
    throw forbidden(`Role "${minimum}" or higher required`);
  }
}

export function requireAdmin(claims: AuthClaims): void {
  requireRole(claims, "admin");
}
