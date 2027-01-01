import { MelsoConflictError, MelsoError, MelsoVersionConflictError } from "./errors.js";
import type { HttpClient } from "./http.js";
import { paginate, toQuery } from "./pagination.js";
import { nextStep, unknownOutcome, type Retrier } from "./retry.js";
import type {
  Invoice,
  InvoiceCreateInput,
  InvoiceIssueInput,
  InvoiceLineInput,
  InvoiceListFilters,
  InvoiceSummary,
  Page,
  WriteOptions,
} from "./types.js";

/** What a search by external_id gave. `invoice` is set when there is exactly one. */
interface Found {
  ids: string[];
  invoice?: Invoice;
}

export class Invoices {
  readonly #http: HttpClient;
  readonly #retrier: Retrier;

  constructor(http: HttpClient, retrier: Retrier) {
    this.#http = http;
    this.#retrier = retrier;
  }

  /**
   * Saves a draft. It has no number and is not a legal invoice until it is issued.
   * If this external_id already has the same invoice, you get that invoice.
   */
  async create(input: InvoiceCreateInput, options: WriteOptions = {}): Promise<Invoice> {
    checkExternalId(input);
    const idempotencyKey = options.idempotencyKey ?? crypto.randomUUID();

    return this.#retrier.write({
      operation: "create",
      send: () =>
        this.#http.request<Invoice>({ method: "POST", path: "/invoices", body: input, idempotencyKey }),
      look: {
        read: () => this.#find(input.external_id),
        decide: (found) => decideCreated(found, input),
      },
      external_id: input.external_id,
    });
  }

  /** Reads one invoice in full. */
  async get(id: string): Promise<Invoice> {
    const path = invoicePath(id);
    return this.#retrier.read(() => this.#http.request<Invoice>({ method: "GET", path }));
  }

  /** Every invoice that matches, newest first, drafts and void ones too. Use it with `for await`. */
  list(filters: InvoiceListFilters = {}): AsyncGenerator<InvoiceSummary, void, undefined> {
    const sameFilters = { ...filters }; // a copy, so nobody can change them between pages
    return paginate((cursor) =>
      this.#retrier.read(() =>
        this.#http.request<Page<InvoiceSummary>>({
          method: "GET",
          path: "/invoices",
          query: toQuery(sameFilters, cursor),
        }),
      ),
    );
  }

  /** Issues exactly the version you read. This is real: it reaches the Spanish tax agency. */
  async issue(id: string, input: InvoiceIssueInput, options: WriteOptions = {}): Promise<Invoice> {
    return this.#issue(id, input, options);
  }

  /**
   * Creates an invoice and issues it. Safe to call again with the same external_id,
   * also after your program crashed: you get the same invoice, and there is only one.
   */
  async createAndIssue(input: InvoiceCreateInput, options: WriteOptions = {}): Promise<Invoice> {
    checkExternalId(input);
    // Two requests need two keys, so we make both from yours.
    const keyFor = (step: string): WriteOptions =>
      options.idempotencyKey === undefined ? {} : { idempotencyKey: `${options.idempotencyKey}:${step}` };

    // An earlier run may have created it already.
    const existing = decideCreated(await this.#findEarlier(input.external_id), input);
    const invoice = existing ?? (await this.create(input, keyFor("create")));
    if (invoice.status !== "draft") return invoice;

    const version = { expected_version: invoice.version };
    const issued = await this.#issue(invoice.id, version, keyFor("issue"), input.external_id);
    // While an answer was lost, someone else may have changed the draft and issued it.
    return checkSame(issued, input);
  }

  async #issue(id: string, input: InvoiceIssueInput, options: WriteOptions, external_id?: string): Promise<Invoice> {
    const path = `${invoicePath(id)}/issue`;
    const body = { expected_version: input.expected_version };
    const idempotencyKey = options.idempotencyKey ?? crypto.randomUUID();

    return this.#retrier.write({
      operation: "issue",
      send: () => this.#http.request<Invoice>({ method: "POST", path, body, idempotencyKey }),
      look: {
        read: () => this.get(id),
        decide: (invoice) => decideIssued(invoice, input.expected_version),
      },
      external_id,
      invoice_id: id,
    });
  }

  /** If we cannot even search, an earlier run may still have created it. So we say "unknown". */
  async #findEarlier(external_id: string): Promise<Found> {
    try {
      return await this.#find(external_id);
    } catch (error) {
      const refused = !(error instanceof MelsoError) || nextStep("read", error) === "throw";
      throw refused ? error : unknownOutcome({ operation: "create", external_id }, error);
    }
  }

  async #find(external_id: string): Promise<Found> {
    const ids: string[] = [];
    for await (const row of this.list({ external_id })) ids.push(row.id);
    // The list has no lines and no version, so read the invoice in full.
    return ids.length === 1 ? { ids, invoice: await this.get(ids[0]!) } : { ids };
  }
}

/** Is the invoice we found the one we wanted to create? Undefined means there is none. */
function decideCreated(found: Found, input: InvoiceCreateInput): Invoice | undefined {
  const { ids, invoice } = found;

  if (ids.length > 1) {
    throw new MelsoConflictError({
      code: "several_invoices_found",
      message: `external_id ${input.external_id} belongs to more than one invoice: ${ids.join(", ")}. A person must check them`,
      details: { invoice_ids: ids },
    });
  }
  if (!invoice) return undefined;

  // Unknown: the docs do not say whether a voided invoice keeps its external_id. If it
  // does, we find it here. We never return it and never create a replacement.
  if (invoice.status === "void") throw voidError(invoice);
  return checkSame(invoice, input);
}

/** Gives the invoice back if it is what we asked for. Throws if it is not. */
function checkSame(invoice: Invoice, input: InvoiceCreateInput): Invoice {
  const different = differences(invoice, input);
  if (different.length > 0) {
    throw new MelsoConflictError({
      code: "invoice_mismatch",
      message: `external_id ${input.external_id} belongs to invoice ${invoice.id}, with a different ${different.join(", ")}`,
      details: { invoice_id: invoice.id, different },
    });
  }
  return invoice;
}

/** Was the invoice issued? Undefined means it is still the same draft. */
function decideIssued(invoice: Invoice, expectedVersion: string): Invoice | undefined {
  if (invoice.status === "void") throw voidError(invoice);
  if (invoice.status !== "draft") return invoice; // issued, sent or paid
  if (invoice.version !== expectedVersion) {
    // Never pick up the new version silently: nobody reviewed it.
    throw new MelsoVersionConflictError({
      code: "version_conflict",
      message: `Invoice ${invoice.id} changed after you read it. A person must review it`,
      param: "expected_version",
      details: { invoice_id: invoice.id, current_version: invoice.version },
    });
  }
  return undefined;
}

function voidError(invoice: Invoice): MelsoConflictError {
  return new MelsoConflictError({
    code: "invoice_void",
    message: `Invoice ${invoice.id} is void. A person must decide what to do`,
    details: { invoice_id: invoice.id },
  });
}

/**
 * The parts that are not what we sent. What the input leaves out must have its default
 * in Melso too, or we could issue an old draft with, for example, the wrong IRPF.
 */
function differences(invoice: Invoice, input: InvoiceCreateInput): string[] {
  const different: string[] = [];
  if (plainId(invoice.customer_id) !== plainId(input.customer_id)) different.push("customer_id");
  if (invoice.issue_date !== input.issue_date) different.push("issue_date");
  if (invoice.due_date !== (input.due_date ?? null)) different.push("due_date");
  if (!sameDecimal(invoice.irpf_rate, input.irpf_rate ?? "0")) different.push("irpf_rate");
  if (!sameDecimal(invoice.discount_percent ?? "0", input.discount_percent ?? "0")) different.push("discount_percent");
  if (invoice.notes !== (input.notes ?? "")) different.push("notes");
  const sameLines =
    invoice.lines.length === input.lines.length &&
    input.lines.every((line, i) => sameLine(line, invoice.lines[i]!));
  if (!sameLines) different.push("lines");
  return different;
}

function sameLine(a: InvoiceLineInput, b: Invoice["lines"][number]): boolean {
  return (
    a.description === b.description &&
    sameDecimal(a.quantity, b.quantity) &&
    sameDecimal(a.unit_price, b.unit_price) &&
    sameDecimal(a.vat_rate, b.vat_rate) &&
    sameDecimal(a.discount_percent ?? "0", b.discount_percent ?? "0") &&
    // The docs give no default for product_kind, so we only check it when we sent it.
    (a.product_kind === undefined || a.product_kind === b.product_kind)
  );
}

/** Compares by value, still as text: "1" equals "1.00", and nothing becomes a JavaScript number. */
function sameDecimal(a: string, b: string): boolean {
  return trimZeros(a) === trimZeros(b);
}

function trimZeros(decimal: string): string {
  const [whole = "", fraction = ""] = decimal.split(".");
  return `${whole.replace(/^(-?)0+(?=\d)/, "$1")}.${fraction.replace(/0+$/, "")}`;
}

/** Melso accepts an ID as a UUID or as cus_ plus 32 hex characters. Both mean the same customer. */
function plainId(id: string): string {
  return id.toLowerCase().replace(/^cus_/, "").replaceAll("-", "");
}

function checkExternalId(input: InvoiceCreateInput): void {
  // The API would accept a draft without one, and then we could never find it again.
  if (!input.external_id) throw new TypeError("external_id is required");
}

function invoicePath(id: string): string {
  // An empty ID would call the list endpoint by accident.
  if (!id) throw new TypeError("invoice id is missing");
  return `/invoices/${encodeURIComponent(id)}`;
}
