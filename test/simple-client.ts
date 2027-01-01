// The client most people would write first. It is here only to compare with.
// It waits and retries exactly as often as our library, always with the same
// Idempotency-Key. The one difference: it never looks at what Melso really has.
import type { Invoice, InvoiceCreateInput } from "../src/index.js";

export interface SimpleClientOptions {
  apiKey: string;
  companyUrl: string;
  timeoutMs: number;
  maxRetries: number;
  sleep: (ms: number) => Promise<void>;
  fetch: typeof fetch;
  /** Melso's own example sends no external_id, so we try both. */
  sendExternalId: boolean;
}

export async function simpleCreateAndIssue(options: SimpleClientOptions, input: InvoiceCreateInput): Promise<Invoice> {
  const { external_id, ...withoutExternalId } = input;
  const body = options.sendExternalId ? input : withoutExternalId;
  // Like Melso's example: the key is the order number, so it is the same after a crash too.
  const draft = await post(options, "/invoices", body, external_id);
  return post(options, `/invoices/${draft.id}/issue`, { expected_version: draft.version }, `${external_id}:issue`);
}

async function post(options: SimpleClientOptions, path: string, body: unknown, key: string): Promise<Invoice> {
  for (let retries = 0; ; retries++) {
    let problem: string;
    let retryAfter: string | null = null;
    try {
      const response = await options.fetch(options.companyUrl + path, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${options.apiKey}`,
          "Content-Type": "application/json",
          "Idempotency-Key": key,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(options.timeoutMs),
      });
      const answer = (await response.json()) as any;
      if (response.ok) return answer;
      problem = `${response.status} ${answer.code}`;
      retryAfter = response.headers.get("Retry-After");
      const canRetry = response.status >= 500 || response.status === 429 || answer.code === "idempotency_key_in_use";
      if (!canRetry) retries = options.maxRetries;
    } catch {
      problem = "no answer";
    }
    if (retries >= options.maxRetries) throw new Error(problem);
    const backoff = 500 * 2 ** retries;
    await options.sleep(retryAfter ? Number(retryAfter) * 1000 : backoff + Math.random() * (backoff / 2));
  }
}
