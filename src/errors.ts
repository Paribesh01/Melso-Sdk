export interface MelsoErrorInfo {
  /** HTTP status. Undefined when no complete answer arrived. */
  status?: number;
  /** The code to branch on, such as "version_conflict". */
  code: string;
  message: string;
  requestId?: string;
  /** The request field at fault, when the API names one. */
  param?: string;
  details?: Record<string, unknown>;
  /** Seconds to wait, from the Retry-After header. */
  retryAfter?: number;
}

/** The parent of every error this library throws for a request. */
export class MelsoError extends Error {
  readonly status: number | undefined;
  readonly code: string;
  readonly requestId: string | undefined;
  readonly param: string | undefined;
  readonly details: Record<string, unknown>;
  readonly retryAfter: number | undefined;

  constructor(info: MelsoErrorInfo) {
    super(info.message);
    this.name = new.target.name;
    this.status = info.status;
    this.code = info.code;
    this.requestId = info.requestId;
    this.param = info.param;
    this.details = info.details ?? {};
    this.retryAfter = info.retryAfter;
  }
}

/** 401 or 403 */
export class MelsoAuthError extends MelsoError {}

/** 402 */
export class MelsoPaymentRequiredError extends MelsoError {
  /** Where the company's owner pays the plan, when the API gives it. */
  get payment_url(): string | undefined {
    return asString(this.details.payment_url);
  }
}

/** 400 or 422 */
export class MelsoValidationError extends MelsoError {}

/** 404 */
export class MelsoNotFoundError extends MelsoError {}

/** 409 */
export class MelsoConflictError extends MelsoError {}

/** 409 version_conflict: the draft changed since it was read. */
export class MelsoVersionConflictError extends MelsoConflictError {}

/** 429 */
export class MelsoRateLimitError extends MelsoError {}

/** 5xx */
export class MelsoServerError extends MelsoError {}

/** We sent a write and cannot tell whether it worked. It is not a failure. */
export class MelsoUnknownOutcomeError extends MelsoError {
  /** Your own reference of the invoice, when there is one. Search for it in Melso. */
  get external_id(): string | undefined {
    return asString(this.details.external_id);
  }
}

/** Turns an HTTP error answer into the right class. `body` is undefined if it was not JSON. */
export function errorFromResponse(
  status: number,
  body: unknown,
  headers: Headers,
): MelsoError {
  const info = parseErrorBody(status, body);
  info.requestId ??= headers.get("X-Request-Id") ?? undefined;
  const retryAfter = headers.get("Retry-After");
  // The docs give whole seconds. Anything else is ignored, and we use our own backoff.
  if (retryAfter !== null && /^\d+$/.test(retryAfter)) info.retryAfter = Number(retryAfter);

  if (status === 401 || status === 403) return new MelsoAuthError(info);
  if (status === 402) return new MelsoPaymentRequiredError(info);
  if (status === 400 || status === 422) return new MelsoValidationError(info);
  if (status === 404) return new MelsoNotFoundError(info);
  if (status === 409 && info.code === "version_conflict") return new MelsoVersionConflictError(info);
  if (status === 409) return new MelsoConflictError(info);
  if (status === 429) return new MelsoRateLimitError(info);
  if (status >= 500) return new MelsoServerError(info);
  return new MelsoError(info);
}

function parseErrorBody(status: number, body: unknown): MelsoErrorInfo {
  const fallback = { status, code: `http_${status}`, message: `Melso answered HTTP ${status}` };
  if (!isObject(body)) return fallback;

  // Structured: { error: { code, message, param, request_id, details } }
  if (isObject(body.error)) {
    const error = body.error;
    return {
      status,
      code: asString(error.code) ?? fallback.code,
      message: asString(error.message) ?? fallback.message,
      requestId: asString(error.request_id),
      param: asString(error.param),
      details: isObject(error.details) ? error.details : {},
    };
  }

  // Flat: { error: "text", code, field, request_id, ...extras such as payment_url }
  const { error, code, field, request_id, ...extras } = body;
  return {
    status,
    code: asString(code) ?? fallback.code,
    message: asString(error) ?? fallback.message,
    requestId: asString(request_id),
    param: asString(field),
    details: extras,
  };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}
