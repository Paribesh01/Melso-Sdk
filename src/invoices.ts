import type { HttpClient } from "./http.js";
import type { Invoice, InvoiceCreateInput, InvoiceIssueInput, WriteOptions } from "./types.js";

export class Invoices {
  readonly #http: HttpClient;

  constructor(http: HttpClient) {
    this.#http = http;
  }

  /** Saves a draft. It has no number and is not a legal invoice until it is issued. */
  async create(input: InvoiceCreateInput, options: WriteOptions = {}): Promise<Invoice> {
    // The API would accept a draft without one, and then we could never find it again.
    if (!input.external_id) throw new TypeError("external_id is required");

    return this.#http.request<Invoice>({
      method: "POST",
      path: "/invoices",
      body: input,
      idempotencyKey: options.idempotencyKey ?? crypto.randomUUID(),
    });
  }

  /** Reads one invoice in full. */
  async get(id: string): Promise<Invoice> {
    return this.#http.request<Invoice>({ method: "GET", path: invoicePath(id) });
  }

  /** Issues exactly the version you read. This is real: it reaches the Spanish tax agency. */
  async issue(id: string, input: InvoiceIssueInput, options: WriteOptions = {}): Promise<Invoice> {
    return this.#http.request<Invoice>({
      method: "POST",
      path: `${invoicePath(id)}/issue`,
      body: { expected_version: input.expected_version },
      idempotencyKey: options.idempotencyKey ?? crypto.randomUUID(),
    });
  }
}

function invoicePath(id: string): string {
  // An empty ID would call the list endpoint by accident.
  if (!id) throw new TypeError("invoice id is missing");
  return `/invoices/${encodeURIComponent(id)}`;
}
