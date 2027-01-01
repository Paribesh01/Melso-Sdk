// A small in-memory copy of the documented Melso behaviour. Tests only.
// Where the docs do not say what happens, it answers 501 "fake_undocumented"
// instead of inventing an answer that a test could then "prove".
import { createHash, randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { Customer, Invoice, InvoiceLineInput, InvoiceSummary } from "../src/index.js";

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
  /** Method and route, such as "POST /invoices/:id/issue". */
  route: string;
  query: string;
  headers: IncomingMessage["headers"];
  body: any;
}

interface SavedAnswer {
  fingerprint: string;
  answer: Answer | ApiError;
  savedAt: number;
}

/** Ways to break a request on purpose. */
export type Failure =
  | "500-before" // fails before saving anything
  | "500-after" // saves, then answers 500: the dangerous one
  | "503-action-failed-before" // invoice_action_failed, and nothing was saved
  | "503-action-failed-after" // invoice_action_failed, but it was saved
  | "drop-after" // saves, then closes the connection with no answer
  | "slow-before" // waits before working: the client times out while it is still running
  | "slow-after" // works, then answers too late
  | "402" // refuses: the plan is not paid
  | "429" // refuses, with Retry-After
  | "502-pending"; // issue only: reserves the number, but does not finish

/** What can go wrong with each kind of request in the chaos test. */
const RANDOM_FAILURES: Record<string, Failure[]> = {
  read: ["500-before", "drop-after", "slow-after", "429"],
  "POST /invoices": ["500-before", "500-after", "drop-after", "slow-before", "slow-after", "429"],
  "POST /invoices/:id/issue": [
    "500-before", "500-after", "503-action-failed-before", "503-action-failed-after",
    "drop-after", "slow-before", "slow-after", "429", "502-pending",
  ],
};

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
  /** How many of them we broke on purpose. */
  brokenRequests = 0;

  #server: Server | undefined;
  #savedAnswers = new Map<string, SavedAnswer>();
  #lastNumber = new Map<string, number>();
  #reservedNumbers = new Map<string, number>();
  #runningKeys = new Set<string>();
  #random: { seed: number; rate: number } | undefined;
  #timesSeen = new Map<string, number>();
  #working = 0;
  #planned: { on: string | undefined; how: Failure | Answer | ApiError }[] = [];

  /** What a "slow" request waits for. Tests can replace it to decide the exact moment. */
  slow: () => Promise<unknown> = () => new Promise((resolve) => setTimeout(resolve, 200));
  /**
   * Issuing an invoice that is already issued. The docs do not give the answer, only that
   * issue is "safe to retry directly". Default: 200 with the invoice. Set a code for a 409.
   */
  issueAgainCode: string | undefined;
  /** Seconds sent with a 429. The docs say 60. */
  rateLimitRetryAfter = 60;
  /** The most rows in one page. Melso allows 200. Tests make it smaller. */
  pageSize = 200;

  async start(): Promise<void> {
    this.#server = createServer(async (req, res) => {
      const requestId = `req_${randomUUID().replaceAll("-", "").slice(0, 24)}`;
      const structured = req.headers["melso-error-format"] === "structured";
      let answer: Answer;
      try {
        this.#working++;
        answer = await this.#handle(req, await readBody(req));
      } catch (error) {
        const apiError = error instanceof ApiError ? error : new ApiError(500, "fake_bug", String(error));
        answer = writeError(apiError, structured, requestId);
      } finally {
        this.#working--;
      }
      if (answer === NO_ANSWER) {
        req.socket.destroy();
        return;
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
    this.#planned.push({ on: undefined, how: new ApiError(status, code, `fake ${code}`, extra) });
  }

  /** The next request gets exactly this answer. A string body is sent as it is. */
  answerNextWith(answer: Answer): void {
    this.#planned.push({ on: undefined, how: answer });
  }

  /** Breaks the next request to one route, such as "POST /invoices" or "GET /invoices/:id". */
  breakNext(on: string, ...failures: Failure[]): void {
    for (const how of failures) this.#planned.push({ on, how });
  }

  /** Someone else edits the draft, for example in the Melso app. Its version changes. */
  editDraft(id: string, changes: Partial<Pick<Invoice, "notes" | "issue_date">>): void {
    const invoice = this.invoices.get(id)!;
    Object.assign(invoice, changes);
    invoice.version = versionOf(invoice);
  }

  /** Breaks about `rate` of all requests (0.3 is 30%), in a way that `seed` decides. */
  breakRandomly(seed: number, rate: number): void {
    this.#random = { seed, rate };
  }

  /** Waits until no request is being worked on, also those whose client is gone. */
  async idle(): Promise<void> {
    while (this.#working > 0) await new Promise((resolve) => setTimeout(resolve, 5));
  }

  /**
   * Picks a failure from the seed, the order, the route and how often we have seen them.
   * So the choice does not depend on which of 20 parallel requests arrives first.
   */
  #randomFailure(route: string, url: URL, body: Json | undefined): Failure | undefined {
    if (!this.#random) return undefined;
    const id = url.pathname.split("/invoices/")[1]?.split("/")[0];
    const order = body?.external_id ?? url.searchParams.get("external_id") ?? this.#orderOf(id, body);
    const what = `${this.#random.seed}|${order}|${route}`;
    const times = (this.#timesSeen.get(what) ?? 0) + 1;
    this.#timesSeen.set(what, times);

    const hash = createHash("sha256").update(`${what}|${times}`).digest();
    if (hash.readUInt32BE(0) / 2 ** 32 >= this.#random.rate) return undefined;
    const choices = RANDOM_FAILURES[route] ?? RANDOM_FAILURES.read!;
    return choices[hash.readUInt32BE(4) % choices.length];
  }

  /** Which order a request is about, when the request itself has no external_id. */
  #orderOf(id: string | undefined, body: Json | undefined): string {
    const invoice = id === undefined ? undefined : this.invoices.get(id);
    return invoice?.external_id ?? invoice?.lines[0]?.description ?? body?.lines?.[0]?.description ?? "";
  }

  async #handle(req: IncomingMessage, rawBody: string): Promise<Answer> {
    const url = new URL(req.url ?? "/", "http://fake");
    const method = req.method ?? "GET";
    const body = rawBody === "" ? undefined : JSON.parse(rawBody);
    const route = `${method} ${routeName(url.pathname)}`;
    this.received.push({ method, path: url.pathname, route, query: url.search, headers: req.headers, body });

    const index = this.#planned.findIndex((plan) => plan.on === undefined || plan.on === route);
    const how = index === -1 ? this.#randomFailure(route, url, body) : this.#planned.splice(index, 1)[0]!.how;
    if (how !== undefined) this.brokenRequests++;
    if (how instanceof ApiError) throw how;
    if (typeof how === "object") return how;
    if (how === "402") throw new ApiError(402, "plan_required", "The plan is not paid");
    if (how === "429") {
      throw new ApiError(429, "rate_limited", "Too many requests", { headers: { "Retry-After": String(this.rateLimitRetryAfter) } });
    }

    if (req.headers.authorization !== `Bearer ${this.apiKey}`) {
      throw new ApiError(401, "invalid_api_key", "The API key is missing, revoked or invalid");
    }
    const prefix = `/v1/companies/${this.companyId}`;
    if (!url.pathname.startsWith(`${prefix}/`)) throw notFound("company");

    const run = async () => {
      if (how === "500-before") throw new ApiError(500, "internal_error", "An unexpected internal error occurred");
      if (how === "503-action-failed-before") throw actionFailed();
      if (how === "slow-before") await this.slow();
      if (how === "502-pending") this.#reserveNumber(url.pathname);
      const answer = this.#route(method, url.pathname.slice(prefix.length), url.searchParams, body);
      if (how === "500-after") throw new ApiError(500, "internal_error", "An unexpected internal error occurred");
      if (how === "503-action-failed-after") throw actionFailed();
      return answer;
    };
    const key = req.headers["idempotency-key"];
    const answer =
      method === "POST" && typeof key === "string"
        ? await this.#runOnce(key, `${method} ${url.pathname} ${canonicalJson(body)}`, run)
        : await run();

    // From here on the server finished its work, and only the answer gets lost.
    if (how === "drop-after") return NO_ANSWER;
    if (how === "slow-after") await this.slow();
    return answer;
  }

  /** Keeps a number for this invoice, then answers 502. The next issue call uses that number. */
  #reserveNumber(path: string): void {
    const invoice = this.invoices.get(path.split("/").at(-2)!)!;
    if (invoice.status !== "draft") return; // it already has its number
    if (!this.#reservedNumbers.has(invoice.id)) {
      this.#reservedNumbers.set(invoice.id, this.#takeNumber(seriesOf(invoice)));
    }
    throw new ApiError(502, "invoicing_provider_pending", "The invoice number is reserved. Retry this same invoice");
  }

  #takeNumber(series: string): number {
    const number = (this.#lastNumber.get(series) ?? 0) + 1;
    this.#lastNumber.set(series, number);
    return number;
  }

  #route(method: string, path: string, query: URLSearchParams, body: Json): Answer {
    if (method === "GET" && path === "/customers") return this.#listCustomers(query);
    if (method === "GET" && path === "/invoices") return this.#listInvoices(query);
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
   * While the first request runs: 409. 402, 409, 429 and 5xx are not kept, so those run again.
   */
  async #runOnce(key: string, fingerprint: string, run: () => Promise<Answer>): Promise<Answer> {
    const saved = this.#savedAnswers.get(key);
    if (saved && this.now() - saved.savedAt < DAY_MS) {
      if (saved.fingerprint !== fingerprint) {
        throw new ApiError(422, "idempotency_key_reused", "This Idempotency-Key was sent with another request", {
          param: "Idempotency-Key",
        });
      }
      const headers = { "Idempotent-Replayed": "true" };
      if (saved.answer instanceof ApiError) {
        const { status, code, message, extra } = saved.answer;
        throw new ApiError(status, code, message, { ...extra, headers });
      }
      return { ...saved.answer, headers };
    }
    if (this.#runningKeys.has(key)) {
      throw new ApiError(409, "idempotency_key_in_use", "Another request with this Idempotency-Key is running", {
        headers: { "Retry-After": "1" },
      });
    }

    this.#runningKeys.add(key);
    try {
      const answer = await run();
      // Copied, so later changes to the invoice do not change the first answer.
      this.#savedAnswers.set(key, { fingerprint, answer: structuredClone(answer), savedAt: this.now() });
      return answer;
    } catch (error) {
      if (error instanceof ApiError && [400, 404, 422].includes(error.status)) {
        this.#savedAnswers.set(key, { fingerprint, answer: error, savedAt: this.now() });
      }
      throw error;
    } finally {
      this.#runningKeys.delete(key);
    }
  }

  #listCustomers(query: URLSearchParams): Answer {
    rejectUnknownFields(Object.fromEntries(query), ["q", "limit", "cursor"]);
    const q = (query.get("q") ?? "").toLowerCase();
    const rows = [...this.customers.values()]
      .filter((c) => [c.name, c.email, c.city, c.tax_id].some((text) => text.toLowerCase().includes(q)))
      .sort((a, b) => (a.name < b.name ? -1 : 1));
    return this.#page(rows, query);
  }

  #listInvoices(query: URLSearchParams): Answer {
    rejectUnknownFields(Object.fromEntries(query), ["external_id", "customer_id", "status", "limit", "cursor"]);
    const filter = (name: string, value: string | null | undefined) => (query.get(name) ?? value) === value;
    const rows = [...this.invoices.values()]
      .reverse() // the newest first
      .filter((invoice) => filter("external_id", invoice.external_id) && filter("customer_id", invoice.customer_id))
      .map(summaryOf)
      .filter((row) => matchesPaymentStatus(row, query.get("status")));
    return this.#page(rows, query);
  }

  /** A cursor only works with the filters it was made for, like Melso's `invalid_cursor`. */
  #page(rows: unknown[], query: URLSearchParams): Answer {
    const filters = Object.fromEntries([...query].filter(([name]) => name !== "cursor" && name !== "limit"));
    let start = 0;
    const cursor = query.get("cursor");
    if (cursor !== null) {
      const from = JSON.parse(Buffer.from(cursor, "base64url").toString());
      if (canonicalJson(from.filters) !== canonicalJson(filters)) {
        throw new ApiError(400, "invalid_cursor", "The cursor does not match the current query", { param: "cursor" });
      }
      start = from.end;
    }
    const end = start + Math.min(Number(query.get("limit") ?? 50), this.pageSize);
    const has_more = end < rows.length;
    const next_cursor = has_more ? Buffer.from(JSON.stringify({ end, filters })).toString("base64url") : null;
    return { status: 200, body: { object: "list", data: rows.slice(start, end), has_more, next_cursor } };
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
    if (input.type !== undefined) throw undocumented("type is not built in this fake");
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
      amount: fromCents(lineCents(line, input.discount_percent)),
    }));
    const bases = (input.lines as InvoiceLineInput[]).map((line) => lineCents(line, input.discount_percent));
    const subtotal = sum(bases);
    const vat = sum(bases.map((base, i) => divideRounded(base * BigInt(input.lines[i].vat_rate), 100n)));
    const irpf = divideRounded(subtotal * BigInt(input.irpf_rate ?? "0"), 100n);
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
      irpf_rate: input.irpf_rate ?? "0",
      irpf_amount: fromCents(irpf),
      discount_percent: input.discount_percent,
      total: fromCents(subtotal + vat - irpf),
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
    if (invoice.status === "void") throw new ApiError(409, "conflict", "The invoice is void");
    if (invoice.status !== "draft") {
      if (this.issueAgainCode === undefined) return { status: 200, body: invoice };
      throw new ApiError(409, this.issueAgainCode, "The invoice is already issued");
    }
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

    const series = seriesOf(invoice);
    const number = this.#reservedNumbers.get(invoice.id) ?? this.#takeNumber(series);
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

/** Stands for a closed connection. */
const NO_ANSWER: Answer = { status: 0, body: "" };

function routeName(path: string): string {
  return path.replace(/^\/v1\/companies\/[^/]+/, "").replace(/^\/invoices\/[^/]+/, "/invoices/:id");
}

function summaryOf(invoice: Invoice): InvoiceSummary {
  const isPaid = invoice.status === "paid";
  const owesNothing = invoice.status === "draft" || invoice.status === "void";
  return {
    id: invoice.id,
    date: invoice.issue_date,
    party: invoice.customer_name,
    tax_id: invoice.customer_tax_id,
    document_number: invoice.number === null ? "" : `${invoice.series}/${invoice.number}`,
    total: invoice.total,
    due_date: invoice.due_date,
    status: invoice.status,
    payments_total: isPaid ? invoice.total : "0.00",
    payments_pending: isPaid || owesNothing ? "0" : invoice.total,
    payment_status: owesNothing ? "not_applicable" : isPaid ? "completed" : "pending",
  };
}

function matchesPaymentStatus(row: InvoiceSummary, status: string | null): boolean {
  if (status === null) return true;
  if (status === "outstanding") return row.payment_status === "pending"; // this fake has no partial payments
  if (status === "pending" || status === "completed") return row.payment_status === status;
  throw undocumented(`status ${status} is not built in this fake`);
}

const seriesOf = (invoice: Invoice) => invoice.issue_date.slice(0, 4);
const actionFailed = () =>
  new ApiError(503, "invoice_action_failed", "Melso could not confirm the action. Read the invoice before retrying.");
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
  const { customer_id, issue_date, due_date, lines, notes, irpf_rate, discount_percent } = invoice;
  return createHash("sha256")
    .update(canonicalJson({ customer_id, issue_date, due_date, lines, notes, irpf_rate, discount_percent }))
    .digest("hex");
}

// Money is counted in whole cents with BigInt, never with JavaScript numbers.

/** "12.5" becomes 12500000n: the value in millionths. */
function toMillionths(decimal: string): bigint {
  const [whole = "0", fraction = ""] = decimal.split(".");
  return BigInt(whole + fraction.padEnd(6, "0"));
}
/** The line's base, after its own discount and then the invoice's. */
function lineCents(line: InvoiceLineInput, invoiceDiscount = "0"): bigint {
  const all = toMillionths("100");
  const left = (all - toMillionths(line.discount_percent ?? "0")) * (all - toMillionths(invoiceDiscount));
  // millionths x millionths = 10^12 per euro, so 10^10 per cent.
  return divideRounded(toMillionths(line.quantity) * toMillionths(line.unit_price) * left, 10n ** 10n * all * all);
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
