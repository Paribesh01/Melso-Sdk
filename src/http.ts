import { errorFromResponse, MelsoError, MelsoUnknownOutcomeError } from "./errors.js";

export interface HttpOptions {
  apiKey: string;
  /** Everything before the resource path, such as https://api.melso.ai/v1/companies/123 */
  companyUrl: string;
  timeoutMs: number;
  fetch: typeof fetch;
}

export interface HttpRequest {
  method: "GET" | "POST";
  /** Starts with a slash, such as /invoices */
  path: string;
  query?: Record<string, string>;
  body?: unknown;
  idempotencyKey?: string;
}

/** Sends one request and reads one answer. It never retries: retry.ts does that. */
export class HttpClient {
  // A real private field (#), so console.log(melso) cannot print the API key.
  readonly #options: HttpOptions;

  constructor(options: HttpOptions) {
    this.#options = options;
  }

  async request<T>(request: HttpRequest): Promise<T> {
    const { apiKey, companyUrl, timeoutMs, fetch } = this.#options;

    const headers: Record<string, string> = {
      Authorization: `Bearer ${apiKey}`,
      Accept: "application/json",
      "Melso-Error-Format": "structured",
    };
    if (request.body !== undefined) headers["Content-Type"] = "application/json";
    if (request.idempotencyKey !== undefined) {
      checkIdempotencyKey(request.idempotencyKey);
      headers["Idempotency-Key"] = request.idempotencyKey;
    }
    const body = request.body === undefined ? undefined : JSON.stringify(request.body);

    const query = request.query ? `?${new URLSearchParams(request.query)}` : "";

    let response: Response;
    let text: string;
    try {
      response = await fetch(companyUrl + request.path + query, {
        method: request.method,
        headers,
        body,
        // Covers reading the body too, not only waiting for the headers.
        signal: AbortSignal.timeout(timeoutMs),
      });
      text = await response.text();
    } catch (cause) {
      const timedOut = cause instanceof Error && cause.name === "TimeoutError";
      throw timedOut
        ? noAnswer(request, "timeout", `no complete answer after ${timeoutMs} ms`)
        : noAnswer(request, "connection_error", "the connection failed");
    }

    const json = parseJson(text);
    if (!response.ok) throw errorFromResponse(response.status, json, response.headers);
    if (json === undefined) {
      const requestId = response.headers.get("X-Request-Id") ?? undefined;
      throw noAnswer(request, "invalid_response", "the answer was not valid JSON", requestId);
    }
    return json as T;
  }
}

/** No usable answer. A lost read is only an error. A lost write may have worked. */
function noAnswer(request: HttpRequest, code: string, reason: string, requestId?: string): MelsoError {
  const what = `${request.method} ${request.path}: ${reason}`;
  if (request.method === "GET") return new MelsoError({ code, message: what, requestId });
  return new MelsoUnknownOutcomeError({
    code,
    message: `${what}. It may or may not have worked`,
    requestId,
  });
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

// Checked before sending. Otherwise fetch would refuse the header itself, and that
// would look like a lost connection.
function checkIdempotencyKey(key: string): void {
  if (!/^[\x20-\x7e]{1,255}$/.test(key)) {
    throw new TypeError("idempotencyKey must be 1 to 255 plain ASCII characters");
  }
}
