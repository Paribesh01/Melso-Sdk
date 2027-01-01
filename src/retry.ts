import { MelsoError, MelsoUnknownOutcomeError } from "./errors.js";

export type Operation = "read" | "create" | "issue";

/**
 * What to do after a failed request:
 * - retry:      wait, then send the same request again
 * - look:       wait, read what Melso really has, and send again only if it is not there
 * - look-once:  read what Melso really has, and throw this error if it is not there
 * - throw:      give the error to the caller
 */
export type NextStep = "retry" | "look" | "look-once" | "throw";

/** The whole retry table. Everything else in this file only carries it out. */
export function nextStep(operation: Operation, error: MelsoError): NextStep {
  const { status, code } = error;

  // 429: Melso refused before doing anything, so sending again is safe.
  if (status === 429) return "retry";

  // No complete answer (timeout, lost connection), or Melso failed on its side.
  const unclear = status === undefined || status >= 500;

  // A read changes nothing, so it can always be sent again.
  if (operation === "read") return unclear ? "retry" : "throw";

  // Our first request with this key is still running. Ask again with the same key.
  if (status === 409 && code === "idempotency_key_in_use") return "retry";

  // The invoice already has its number, but is not finished. The docs say: retry this
  // same invoice, never create a new draft.
  if (operation === "issue" && status === 502 && code === "invoicing_provider_pending") return "retry";

  // The write may have worked. 5xx answers are not saved under the Idempotency-Key,
  // so a blind retry would run the write a second time. Look first.
  if (unclear) return "look";

  // An invoice with our external_id exists. It may be ours, from an answer we lost.
  if (operation === "create" && status === 409 && code === "invoice_external_id_taken") return "look-once";

  // Any conflict on issuing may mean "already issued". The docs do not give a code for
  // that, so the invoice's own status decides, not the error code.
  if (operation === "issue" && status === 409) return "look-once";

  // Any other 4xx: the same request would be refused again.
  return "throw";
}

/** A write, and how to find out whether it worked. */
export interface Write<Result, Seen> {
  operation: "create" | "issue";
  /** Sends the request. Called again on a retry, so it must use the same key and body. */
  send: () => Promise<Result>;
  /** Without it there is no safe way to check, so an unclear answer stops right away. */
  look?: {
    /** Only reads from Melso. */
    read: () => Promise<Seen>;
    /** Returns the result if the write worked, undefined if it did not. Throws if a person must check. */
    decide: (seen: Seen) => Result | undefined;
  };
  /** Put in MelsoUnknownOutcomeError, so the caller knows what to check. */
  external_id?: string;
  invoice_id?: string;
}

export interface RetryOptions {
  /** How many times to send again after the first try. */
  maxRetries: number;
  sleep: (ms: number) => Promise<void>;
}

export class Retrier {
  readonly #options: RetryOptions;

  constructor(options: RetryOptions) {
    this.#options = options;
  }

  async read<Result>(send: () => Promise<Result>): Promise<Result> {
    for (let retries = 0; ; retries++) {
      try {
        return await send();
      } catch (error) {
        if (!(error instanceof MelsoError)) throw error;
        if (nextStep("read", error) === "throw" || retries === this.#options.maxRetries) throw error;
        await this.#options.sleep(waitMs(error, retries));
      }
    }
  }

  async write<Result, Seen>(write: Write<Result, Seen>): Promise<Result> {
    // True once any try may have worked. From then on we never say "it failed".
    let mayHaveWorked = false;

    for (let retries = 0; ; retries++) {
      try {
        return await write.send();
      } catch (error) {
        if (!(error instanceof MelsoError)) throw error;
        const step = nextStep(write.operation, error);
        const isLast = step === "throw" || step === "look-once" || retries === this.#options.maxRetries;

        // A 429 did nothing. Every other error we go on from may hide a write that worked.
        if (step === "look" || (step === "retry" && error.status !== 429)) mayHaveWorked = true;

        if (step === "look" && !write.look) throw unknownOutcome(write, error);

        // Before a look, wait even on the last try: a slow request may still be finishing.
        if (step === "look" || !isLast) await this.#options.sleep(waitMs(error, retries));

        if ((step === "look" || step === "look-once") && write.look) {
          let seen: Seen;
          try {
            seen = await write.look.read();
          } catch {
            throw unknownOutcome(write, error); // We could not even look.
          }
          const result = write.look.decide(seen);
          if (result !== undefined) return result;
        }
        if (isLast) throw mayHaveWorked ? unknownOutcome(write, error) : error;
      }
    }
  }
}

/** Retry-After if Melso sent one. If not: 500 ms, doubled each time, plus up to half of it at random. */
function waitMs(error: MelsoError, retries: number): number {
  if (error.retryAfter !== undefined) return error.retryAfter * 1000;
  const backoff = 500 * 2 ** retries;
  return backoff + Math.random() * (backoff / 2); // random, so many clients do not retry together
}

export function unknownOutcome(
  write: Pick<Write<unknown, unknown>, "operation" | "external_id" | "invoice_id">,
  error: MelsoError,
): MelsoUnknownOutcomeError {
  const what = write.operation === "issue" ? `issuing invoice ${write.invoice_id}` : "creating";
  const reference = write.external_id === undefined ? "" : ` (external_id ${write.external_id})`;
  return new MelsoUnknownOutcomeError({
    status: error.status,
    code: error.code,
    message: `We cannot tell whether ${what}${reference} worked. Check in Melso before trying again. Last problem: ${error.message}`,
    requestId: error.requestId,
    param: error.param,
    details: { ...error.details, external_id: write.external_id, invoice_id: write.invoice_id },
  });
}
