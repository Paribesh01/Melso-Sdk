import type { HttpClient } from "./http.js";
import type { Customer, CustomerCreateInput, WriteOptions } from "./types.js";

export class Customers {
  readonly #http: HttpClient;

  constructor(http: HttpClient) {
    this.#http = http;
  }

  /**
   * Creates a customer. Melso keeps one contact for each tax ID: if that tax ID
   * already exists, Melso completes the existing contact and returns it instead.
   */
  create(input: CustomerCreateInput, options: WriteOptions = {}): Promise<Customer> {
    return this.#http.request<Customer>({
      method: "POST",
      path: "/customers",
      body: input,
      idempotencyKey: options.idempotencyKey ?? crypto.randomUUID(),
    });
  }
}
