import type { ErrorEnvelope } from "@gateway/shared-types";

export class AppError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: Record<string, unknown>;

  constructor(
    status: number,
    code: string,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "AppError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export function errorEnvelope(
  code: string,
  message: string,
  details?: Record<string, unknown>,
  requestId: string = crypto.randomUUID(),
): ErrorEnvelope {
  return {
    error: details ? { code, message, details } : { code, message },
    request_id: requestId,
  };
}

export function handleRouteError(
  err: unknown,
  set: { status?: number | string },
): ErrorEnvelope {
  if (err instanceof AppError) {
    set.status = err.status;
    return errorEnvelope(err.code, err.message, err.details);
  }
  const pgCode = extractPgErrorCode(err);
  if (pgCode === "23505") {
    set.status = 409;
    return errorEnvelope("CONFLICT", "Resource already exists");
  }
  if (pgCode === "23503") {
    set.status = 400;
    return errorEnvelope("INVALID_REFERENCE", "Referenced resource does not exist");
  }
  if (pgCode === "22P02") {
    set.status = 400;
    return errorEnvelope("VALIDATION_ERROR", "Malformed identifier or parameter");
  }
  console.error("[control-plane] unhandled error:", err instanceof Error ? err.message : String(err));
  set.status = 500;
  return errorEnvelope("INTERNAL_ERROR", "An internal server error occurred");
}

export function extractPgErrorCode(err: unknown): string | undefined {
  if (!err || typeof err !== "object") return undefined;
  const direct = (err as { code?: unknown }).code;
  if (typeof direct === "string") return direct;
  const cause = (err as { cause?: unknown }).cause;
  if (cause && typeof cause === "object") {
    const nested = (cause as { code?: unknown }).code;
    if (typeof nested === "string") return nested;
  }
  return undefined;
}

export function badRequest(
  message: string,
  details?: Record<string, unknown>,
): AppError {
  return new AppError(400, "VALIDATION_ERROR", message, details);
}

export function unauthorized(message = "Authentication required"): AppError {
  return new AppError(401, "UNAUTHORIZED", message);
}

export function forbidden(message = "Insufficient permissions"): AppError {
  return new AppError(403, "FORBIDDEN", message);
}

export function notFound(message = "Resource not found"): AppError {
  return new AppError(404, "NOT_FOUND", message);
}

export function conflict(
  message: string,
  code = "CONFLICT",
  details?: Record<string, unknown>,
): AppError {
  return new AppError(409, code, message, details);
}

export function unprocessable(
  code: string,
  message: string,
  details?: Record<string, unknown>,
): AppError {
  return new AppError(422, code, message, details);
}

export function badGateway(code: string, message: string): AppError {
  return new AppError(502, code, message);
}

export function isValidUuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
    value,
  );
}
