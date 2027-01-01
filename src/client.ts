import { Customers } from "./customers.js";
import { HttpClient } from "./http.js";
import { Invoices } from "./invoices.js";
import { Retrier } from "./retry.js";

export interface MelsoOptions {
  apiKey: string;
  companyId: string;
  /** Default: https://api.melso.ai/v1 */
  baseUrl?: string;
  /** Time limit for each request. Default: 30000. */
  timeoutMs?: number;
  /** How many times to send a request again after the first try. Default: 4. */
  maxRetries?: number;
  /** How to wait between tries. Made for tests, so they do not really have to wait. */
  sleep?: (ms: number) => Promise<void>;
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

    const maxRetries = options.maxRetries ?? 4;
    if (!Number.isInteger(maxRetries) || maxRetries < 0) {
      throw new TypeError("maxRetries must be 0 or a whole number above it");
    }

    const baseUrl = (options.baseUrl ?? "https://api.melso.ai/v1").replace(/\/+$/, "");
    const http = new HttpClient({
      apiKey: options.apiKey,
      companyUrl: `${baseUrl}/companies/${encodeURIComponent(options.companyId)}`,
      timeoutMs: options.timeoutMs ?? 30_000,
      fetch: options.fetch ?? globalThis.fetch,
    });
    const retrier = new Retrier({
      maxRetries,
      sleep: options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))),
    });
    this.customers = new Customers(http, retrier);
    this.invoices = new Invoices(http, retrier);
  }
}
