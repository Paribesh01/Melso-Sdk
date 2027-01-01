// A small in-memory copy of the documented Melso behaviour. Tests only.
// Where the docs do not say what happens, it answers 501 "fake_undocumented"
// instead of inventing an answer that a test could then "prove".
import { createHash, randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { Customer, Invoice, InvoiceLineInput } from "../src/index.js";

type Json = Record<string, any>;

interface Answer {
  status: number;
  body: unknown;
  headers?: Record<string, string>;
}

/** What the fake server received, so tests can check what was really sent. */
export interface ReceivedRequest {
  method: string;
  path: string;
  headers: IncomingMessage["headers"];
  body: any;
}

interface SavedAnswer {
  fingerprint: string;
  answer: Answer;
  savedAt: number;
}

const DAY_MS = 24 * 60 * 60 * 1000;

const CUSTOMER_FIELDS = [
  "id", "name", "kind", "tax_id", "country", "address", "postal_code", "city",
  "province", "email", "phone", "notes", "equivalence_surcharge",
];
const INVOICE_FIELDS = [
  "type", "customer_id", "issue_date", "due_date", "lines", "irpf_rate", "notes",
  "activity_id", "discount_percent", "external_id", "invoice_series",
];

/** An error answer. Thrown inside the fake, then written in the format the client asked for. */
class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly extra: { param?: string; legacyCode?: string; details?: Json; headers?: Record<string, string> } = {},
  ) {
    super(message);
  }
}

export class FakeMelso {
  readonly apiKey = "mk_live_fake_key_for_tests";
  readonly companyId = "00000000-0000-4000-8000-000000000001";
  /** The fake's "today" in Spain, fixed so tests never depend on the date. */
  today = "2027-01-04";
  /** The fake's clock for the 24-hour key window. Tests can move it forward. */
  now = () => Date.now();

  readonly customers = new Map<string, Customer>();
  readonly invoices = new Map<string, Invoice>();
  readonly received: ReceivedRequest[] = [];

  #server: Server | undefined;
  #savedAnswers = new Map<string, SavedAnswer>();
  #lastNumber = new Map<string, number>();
  #nextAnswer: Answer | ApiError | undefined;

  async start(): Promise<void> {
    this.#server = createServer(async (req, res) => {
      const requestId = `req_${randomUUID().replaceAll("-", "").slice(0, 24)}`;
      const structured = req.headers["melso-error-format"] === "structured";
      let answer: Answer;
      try {
        answer = this.#handle(req, await readBody(req));
      } catch (error) {
        const apiError = error instanceof ApiError ? error : new ApiError(500, "fake_bug", String(error));
        answer = writeError(apiError, structured, requestId);
      }
      const body = typeof answer.body === "string" ? answer.body : JSON.stringify(answer.body);
      res.writeHead(answer.status, {
        "Content-Type": "application/json",
        "X-Request-Id": requestId,
        ...answer.headers,
      });
      res.end(body);
    });
    await new Promise<void>((resolve) => this.#server!.listen(0, "127.0.0.1", resolve));
  }

  async stop(): Promise<void> {
    this.#server?.closeAllConnections();
    await new Promise((resolve) => this.#server?.close(resolve));
  }

  get baseUrl(): string {
    return `http://127.0.0.1:${(this.#server!.address() as AddressInfo).port}/v1`;
  }

  /** The next request gets this error and does nothing else. */
  failNextWith(status: number, code: string, extra: ApiError["extra"] = {}): void {
    this.#nextAnswer = new ApiError(status, code, `fake ${code}`, extra);
  }

  /** The next request gets exactly this answer. A string body is sent as it is. */
  answerNextWith(answer: Answer): void {
    this.#nextAnswer = answer;
  }

  /** Someone else edits the draft, for example in the Melso app. Its version changes. */
  editDraft(id: string, changes: Partial<Pick<Invoice, "notes" | "issue_date">>): void {
    const invoice = this.invoices.get(id)!;
    Object.assign(invoice, changes);
    invoice.version = versionOf(invoice);
  }

  #handle(req: IncomingMessage, rawBody: string): Answer {
    const url = new URL(req.url ?? "/", "http://fake");
    const method = req.method ?? "GET";
    const body = rawBody === "" ? undefined : JSON.parse(rawBody);
    this.received.push({ method, path: url.pathname, headers: req.headers, body });

    if (this.#nextAnswer) {
      const next = this.#nextAnswer;
      this.#nextAnswer = undefined;
      if (next instanceof ApiError) throw next;
      return next;
    }

    if (req.headers.authorization !== `Bearer ${this.apiKey}`) {
      throw new ApiError(401, "invalid_api_key", "The API key is missing, revoked or invalid");
    }
    const prefix = `/v1/companies/${this.companyId}`;
    if (!url.pathname.startsWith(`${prefix}/`)) throw notFound("company");

    const run = () => this.#route(method, url.pathname.slice(prefix.length), body);
    const key = req.headers["idempotency-key"];
    if (method !== "POST" || typeof key !== "string") return run();
    return this.#runOnce(key, `${method} ${url.pathname} ${canonicalJson(body)}`, run);
  }

  #route(method: string, path: string, body: Json): Answer {
    if (method === "POST" && path === "/customers") return this.#saveCustomer(body);
    if (method === "POST" && path === "/invoices") return this.#createDraft(body);

    const [, id, action] = /^\/invoices\/([^/]+)(\/issue)?$/.exec(path) ?? [];
    if (id !== undefined) {
      const invoice = this.invoices.get(decodeURIComponent(id));
      if (!invoice) throw notFound("invoice");
      if (method === "GET" && !action) return { status: 200, body: invoice };
      if (method === "POST" && action) return this.#issue(invoice, body);
    }
    throw notFound("route");
  }

  /**
   * Idempotency-Key: for 24 hours the same key and body get the first answer again.
   * 402, 409, 429 and 5xx are not kept, so those requests run again.
   */
  #runOnce(key: string, fingerprint: string, run: () => Answer): Answer {
    const saved = this.#savedAnswers.get(key);
    if (saved && this.now() - saved.savedAt < DAY_MS) {
      if (saved.fingerprint !== fingerprint) {
        throw new ApiError(422, "idempotency_key_reused", "This Idempotency-Key was sent with another request", {
          param: "Idempotency-Key",
        });
      }
      return { ...saved.answer, headers: { "Idempotent-Replayed": "true" } };
    }
    const answer = run();
    // Copied, so later changes to the invoice do not change the first answer.
    this.#savedAnswers.set(key, { fingerprint, answer: structuredClone(answer), savedAt: this.now() });
    return answer;
  }

  #saveCustomer(input: Json): Answer {
    rejectUnknownFields(input, CUSTOMER_FIELDS);
    if (input.id !== undefined) throw undocumented("updating a customer by id is not built in this fake");
    if (!input.name) throw invalid("name", "name is required");

    const taxId = (input.tax_id ?? "").toUpperCase().replace(/[\s.-]/g, "");
    const existing = taxId && [...this.customers.values()].find((c) => c.tax_id === taxId);
    const now = new Date(this.now()).toISOString().replace(/\.\d+Z$/, "Z");
    if (existing) {
      // "Completes the contact with the same tax ID": here, only empty fields are filled.
      for (const [field, value] of Object.entries(input)) {
        if ((existing as Json)[field] === "") (existing as Json)[field] = value;
      }
      existing.updated_at = now;
      return { status: 200, body: existing };
    }

    const customer: Customer = {
      id: randomUUID(),
      name: input.name,
      kind: input.kind ?? (taxId ? "company" : "individual"),
      is_customer: true,
      is_supplier: false,
      tax_id: taxId,
      country: input.country ?? "ES",
      address: input.address ?? "",
      postal_code: input.postal_code ?? "",
      city: input.city ?? "",
      province: input.province ?? "",
      email: input.email ?? "",
      phone: input.phone ?? "",
      iban: "",
      notes: input.notes ?? "",
      equivalence_surcharge: input.equivalence_surcharge ?? false,
      created_at: now,
      updated_at: now,
    };
    this.customers.set(customer.id, customer);
    return { status: 201, body: customer };
  }

  #createDraft(input: Json): Answer {
    rejectUnknownFields(input, INVOICE_FIELDS);
    for (const field of ["type", "irpf_rate", "discount_percent"]) {
      if (input[field] !== undefined) throw undocumented(`${field} is not built in this fake`);
    }
    for (const field of ["customer_id", "issue_date", "lines"]) {
      if (!input[field]) throw invalid(field, `${field} is required`);
    }
    for (const line of input.lines as Json[]) {
      for (const field of ["quantity", "unit_price", "vat_rate"]) {
        if (typeof line[field] !== "string") throw invalid(field, `${field} must be a decimal string`);
      }
      if (!["21", "10", "4", "0", "7"].includes(line.vat_rate)) {
        throw new ApiError(400, "invalid_invoice", "vat_rate must be 21, 10, 4 or 0 (exempt)");
      }
    }
    const customer = this.customers.get(input.customer_id);
    if (!customer) throw notFound("customer");

    const externalId: string | null = input.external_id ?? null;
    if (externalId !== null && [...this.invoices.values()].some((i) => i.external_id === externalId)) {
      throw new ApiError(409, "invoice_external_id_taken", "Another invoice has this external_id", {
        param: "external_id",
      });
    }

    const now = new Date(this.now()).toISOString().replace(/\.\d+Z$/, "Z");
    const lines = (input.lines as InvoiceLineInput[]).map((line) => ({
      ...line,
      amount: fromCents(lineCents(line)),
    }));
    const subtotal = sum(input.lines.map(lineCents));
    const vat = sum(input.lines.map((line: InvoiceLineInput) => divideRounded(lineCents(line) * BigInt(line.vat_rate), 100n)));
    const invoice: Invoice = {
      id: randomUUID(),
      version: "",
      type: "standard",
      status: "draft",
      series: null,
      number: null,
      issue_date: input.issue_date,
      due_date: input.due_date ?? null,
      customer_id: customer.id,
      customer_name: customer.name,
      customer_tax_id: customer.tax_id,
      lines,
      subtotal: fromCents(subtotal),
      vat_amount: fromCents(vat),
      irpf_rate: "0",
      irpf_amount: "0.00",
      total: fromCents(subtotal + vat),
      currency: "EUR",
      notes: input.notes ?? "",
      external_id: externalId,
      verifactu_status: "pending",
      pdf_ready: false,
      outstanding: "0.00",
      created_at: now,
      updated_at: now,
    };
    invoice.version = versionOf(invoice);
    this.invoices.set(invoice.id, invoice);
    return { status: 201, body: invoice };
  }

  #issue(invoice: Invoice, input: Json): Answer {
    rejectUnknownFields(input, ["expected_version"]);
    if (invoice.status !== "draft") throw undocumented("the docs do not say what issuing a non-draft answers");
    if (input.expected_version !== invoice.version) {
      throw new ApiError(409, "version_conflict", "invoice changed: review the current draft", {
        param: "expected_version",
      });
    }
    if (invoice.issue_date > this.today) {
      throw new ApiError(409, "invoice_date_in_future", "The issue date is in the future");
    }
    const customer = this.customers.get(invoice.customer_id)!;
    if (customer.tax_id && !customer.address) {
      throw new ApiError(409, "invoice_customer_address_missing", "The invoice needs the customer's full address");
    }

    const series = invoice.issue_date.slice(0, 4);
    const number = (this.#lastNumber.get(series) ?? 0) + 1;
    this.#lastNumber.set(series, number);
    Object.assign(invoice, { status: "issued", series, number, outstanding: invoice.total });
    return { status: 200, body: invoice };
  }
}

// ---------- Helpers ----------

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

function writeError(error: ApiError, structured: boolean, requestId: string): Answer {
  const { param, legacyCode, details, headers } = error.extra;
  if (structured) {
    return {
      status: error.status,
      headers,
      body: {
        error: {
          type: "api_error",
          code: error.code,
          legacy_code: legacyCode,
          message: error.message,
          param,
          doc_url: `https://docs.melso.ai/api/errors#${error.code}`,
          request_id: requestId,
          details,
        },
      },
    };
  }
  return {
    status: error.status,
    headers: { Deprecation: "true", ...headers },
    body: { error: error.message, code: legacyCode ?? error.code, field: param, request_id: requestId, ...details },
  };
}

const notFound = (what: string) => new ApiError(404, "not_found", `${what} not found`);
const undocumented = (why: string) => new ApiError(501, "fake_undocumented", why);
const invalid = (param: string, message: string) =>
  new ApiError(400, "invalid_request", message, { param, legacyCode: "invalid_arguments" });

function rejectUnknownFields(input: Json, known: string[]): void {
  const unknown = Object.keys(input ?? {}).find((field) => !known.includes(field));
  if (unknown !== undefined) throw invalid(unknown, `Unknown field ${unknown}`);
}

/** The same JSON with its keys sorted, so key order does not matter. */
function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, v) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1)))
      : v,
  );
}

/** 64 hex characters, like Melso's. Changes when the content changes. */
function versionOf(invoice: Invoice): string {
  const { customer_id, issue_date, due_date, lines, notes } = invoice;
  return createHash("sha256")
    .update(canonicalJson({ customer_id, issue_date, due_date, lines, notes }))
    .digest("hex");
}

// Money is counted in whole cents with BigInt, never with JavaScript numbers.

/** "12.5" becomes 12500000n: the value in millionths. */
function toMillionths(decimal: string): bigint {
  const [whole = "0", fraction = ""] = decimal.split(".");
  return BigInt(whole + fraction.padEnd(6, "0"));
}
function lineCents(line: InvoiceLineInput): bigint {
  // millionths x millionths = 10^12 per euro, so 10^10 per cent.
  return divideRounded(toMillionths(line.quantity) * toMillionths(line.unit_price), 10n ** 10n);
}
function divideRounded(value: bigint, by: bigint): bigint {
  return (value + by / 2n) / by;
}
function sum(values: bigint[]): bigint {
  return values.reduce((a, b) => a + b, 0n);
}
function fromCents(cents: bigint): string {
  const digits = cents.toString().padStart(3, "0");
  return `${digits.slice(0, -2)}.${digits.slice(-2)}`;
}
