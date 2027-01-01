import type { HttpClient } from "./http.js";
import { paginate, toQuery } from "./pagination.js";
import type { Retrier } from "./retry.js";
import type { Customer, CustomerCreateInput, CustomerListFilters, Page, WriteOptions } from "./types.js";

export class Customers {
  readonly #http: HttpClient;
  readonly #retrier: Retrier;

  constructor(http: HttpClient, retrier: Retrier) {
    this.#http = http;
    this.#retrier = retrier;
  }

  /**
   * Creates a customer. Melso keeps one contact for each tax ID: if that tax ID
   * already exists, Melso completes the existing contact and returns it instead.
   *
   * Without a tax_id we cannot check after a lost answer, so that throws
   * MelsoUnknownOutcomeError instead of trying again.
   */
  async create(input: CustomerCreateInput, options: WriteOptions = {}): Promise<Customer> {
    const idempotencyKey = options.idempotencyKey ?? crypto.randomUUID();
    const taxId = normalizeTaxId(input.tax_id ?? "");

    return this.#retrier.write({
      operation: "create",
      send: () =>
        this.#http.request<Customer>({ method: "POST", path: "/customers", body: input, idempotencyKey }),
      look: taxId === "" ? undefined : {
        read: () => this.#findByTaxId(taxId),
        decide: (found) => (found && hasEveryField(found, input) ? found : undefined),
      },
    });
  }

  /** Every customer that matches, by name. Use it with `for await`. */
  list(filters: CustomerListFilters = {}): AsyncGenerator<Customer, void, undefined> {
    const sameFilters = { ...filters }; // a copy, so nobody can change them between pages
    return paginate((cursor) =>
      this.#retrier.read(() =>
        this.#http.request<Page<Customer>>({
          method: "GET",
          path: "/customers",
          query: toQuery(sameFilters, cursor),
        }),
      ),
    );
  }

  /** `q` also matches names, emails and parts of a tax ID, so we compare the tax ID ourselves. */
  async #findByTaxId(taxId: string): Promise<Customer | undefined> {
    for await (const customer of this.list({ q: taxId, limit: 200 })) {
      if (normalizeTaxId(customer.tax_id) === taxId) return customer;
    }
    return undefined;
  }
}

/** The way Melso stores it: uppercase, without spaces, dots or dashes. */
function normalizeTaxId(taxId: string): string {
  return taxId.toUpperCase().replace(/[\s.-]/g, "");
}

/**
 * The customer may have existed before our request. If something we sent is still
 * empty there, our request did not work, and it must be sent again.
 */
function hasEveryField(customer: Customer, input: CustomerCreateInput): boolean {
  const fields = Object.keys(input) as (keyof CustomerCreateInput)[];
  return fields.every((field) => !input[field] || Boolean(customer[field]));
}
