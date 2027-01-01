import { Customers } from "./customers.js";
import { HttpClient } from "./http.js";
import { Invoices } from "./invoices.js";

export interface MelsoOptions {
  apiKey: string;
  companyId: string;
  /** Default: https://api.melso.ai/v1 */
  baseUrl?: string;
  /** Time limit for each request. Default: 30000. */
  timeoutMs?: number;
  /** Your own fetch. Default: the built-in one. */
  fetch?: typeof fetch;
}

export class Melso {
  readonly customers: Customers;
  readonly invoices: Invoices;

  constructor(options: MelsoOptions) {
    // Never print the key here, not even a wrong one.
    if (!/^[\x21-\x7e]+$/.test(options.apiKey ?? "")) {
      throw new TypeError("apiKey is missing or contains spaces or special characters");
    }
    if (!options.companyId) throw new TypeError("companyId is missing");

    const baseUrl = (options.baseUrl ?? "https://api.melso.ai/v1").replace(/\/+$/, "");
    const http = new HttpClient({
      apiKey: options.apiKey,
      companyUrl: `${baseUrl}/companies/${encodeURIComponent(options.companyId)}`,
      timeoutMs: options.timeoutMs ?? 30_000,
      fetch: options.fetch ?? globalThis.fetch,
    });
    this.customers = new Customers(http);
    this.invoices = new Invoices(http);
  }
}
