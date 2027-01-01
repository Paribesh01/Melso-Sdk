// 1,000 invoices for each seed, 20 at a time, with about 30% of all requests broken.
// At the end we count what the fake server really has. We never trust the client's answers.
import { createHash } from "node:crypto";
import { afterAll, describe, expect, test } from "vitest";
import { Melso, MelsoUnknownOutcomeError, type Invoice, type InvoiceCreateInput } from "../src/index.js";
import { FakeMelso } from "./fake-melso.js";
import { ebro, order } from "./helpers.js";
import { simpleCreateAndIssue } from "./simple-client.js";

const SEEDS = [1, 2, 3, 4, 5];
const ORDERS = 1000;
const AT_A_TIME = 20;
const BROKEN = 0.3;
const CRASHED = 0.1;
/** A program whose call failed or crashed calls again. All three clients get the same number of calls. */
const MAX_CALLS = 3;

// Time runs 50 times faster than in real life, for every client.
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms / 50));
// The time limit is not that short: on a busy machine, healthy requests would run into it.
const TIMEOUT_MS = 600;
const SLOW_MS = 630;

type ClientName = "this library" | "simple, with external_id" | "simple, no external_id";

interface Result {
  client: ClientName;
  seed: number;
  /** Orders with no issued invoice. */
  missing: number;
  /** Invoices beyond the first one of an order, drafts too. */
  duplicates: number;
  /** The duplicates that were issued, so they are legal invoices. */
  duplicatesIssued: number;
  /** Calls that said "failed", although the invoice existed at that moment. */
  falseFailures: number;
  /** Calls that said "I cannot tell" (only our library can say that), although the invoice existed. */
  unknown: number;
  /** Orders whose last call still threw. The program never got its invoice. */
  neverAnswered: number;
  crashed: number;
  brokenShare: number;
  numbersWithoutGaps: boolean;
}

const results: Result[] = [];

async function run(client: ClientName, seed: number): Promise<Result> {
  const fake = new FakeMelso();
  await fake.start();
  const customer = await new Melso({ apiKey: fake.apiKey, companyId: fake.companyId, baseUrl: fake.baseUrl })
    .customers.create(ebro);
  fake.slow = () => new Promise((resolve) => setTimeout(resolve, SLOW_MS));
  fake.rateLimitRetryAfter = 1;
  fake.received.length = 0;
  fake.breakRandomly(seed, BROKEN);

  let crashed = 0;
  let falseFailures = 0;
  let unknown = 0;
  let neverAnswered = 0;

  async function oneOrder(number: number): Promise<void> {
    const reference = `order-${number}`;
    const input = order(customer.id, reference);
    input.lines[0]!.description = reference; // so we can count without an external_id too

    for (let call = 1; call <= MAX_CALLS; call++) {
      // Each call is a new program: nothing is remembered from the one before.
      const crash = call === 1 && random(seed, reference, "crash") < CRASHED;
      const crashAt = crash ? 1 + Math.floor(random(seed, reference, "when") * 4) : Infinity;
      const program = startProgram(crashAt);
      const outcome = await Promise.race([
        callClient(client, fake, program.fetch, input).then(() => "ok" as const, (error: Error) => error),
        program.crashed,
      ]);
      if (outcome === "ok") return;
      if (outcome === "crashed") {
        crashed++;
        continue;
      }
      const exists = [...fake.invoices.values()].some((invoice) => invoice.lines[0]!.description === reference);
      if (exists && outcome instanceof MelsoUnknownOutcomeError) unknown++;
      else if (exists) falseFailures++;
    }
    neverAnswered++;
  }

  const waiting = Array.from({ length: ORDERS }, (_, i) => i + 1);
  await Promise.all(
    Array.from({ length: AT_A_TIME }, async () => {
      for (let next = waiting.shift(); next !== undefined; next = waiting.shift()) await oneOrder(next);
    }),
  );
  await fake.idle(); // requests from crashed programs may still be running
  await fake.stop();

  // From here on: only the fake server's own data.
  const byOrder = new Map<string, Invoice[]>();
  for (const invoice of fake.invoices.values()) {
    const reference = invoice.lines[0]!.description;
    byOrder.set(reference, [...(byOrder.get(reference) ?? []), invoice]);
  }
  const perOrder = Array.from({ length: ORDERS }, (_, i) => byOrder.get(`order-${i + 1}`) ?? []);
  const issued = (invoices: Invoice[]) => invoices.filter((invoice) => invoice.status === "issued");
  const sum = (values: number[]) => values.reduce((a, b) => a + b, 0);
  const numbers = issued([...fake.invoices.values()]).map((invoice) => invoice.number!).sort((a, b) => a - b);

  const result: Result = {
    client,
    seed,
    missing: perOrder.filter((invoices) => issued(invoices).length === 0).length,
    duplicates: sum(perOrder.map((invoices) => Math.max(0, invoices.length - 1))),
    duplicatesIssued: sum(perOrder.map((invoices) => Math.max(0, issued(invoices).length - 1))),
    falseFailures,
    unknown,
    neverAnswered,
    crashed,
    brokenShare: fake.brokenRequests / fake.received.length,
    numbersWithoutGaps: numbers.every((number, i) => number === i + 1),
  };
  results.push(result);
  return result;
}

function callClient(client: ClientName, fake: FakeMelso, fetch: typeof globalThis.fetch, input: InvoiceCreateInput) {
  const same = { apiKey: fake.apiKey, timeoutMs: TIMEOUT_MS, maxRetries: 4, sleep, fetch };
  if (client === "this library") {
    return new Melso({ ...same, companyId: fake.companyId, baseUrl: fake.baseUrl }).invoices.createAndIssue(input);
  }
  const companyUrl = `${fake.baseUrl}/companies/${fake.companyId}`;
  return simpleCreateAndIssue({ ...same, companyUrl, sendExternalId: client === "simple, with external_id" }, input);
}

/** A program that stops dead right after it sent its request number `crashAt`. */
function startProgram(crashAt: number) {
  let sent = 0;
  let crash = (_: "crashed") => {};
  const crashed = new Promise<"crashed">((resolve) => (crash = resolve));
  const programFetch: typeof fetch = (url, init) => {
    sent++;
    if (sent < crashAt) return fetch(url, init);
    fetch(url, init).catch(() => {}); // it still reaches the server, but nobody reads the answer
    setTimeout(() => crash("crashed"), 2);
    return new Promise(() => {}); // the program never goes on
  };
  return { fetch: programFetch, crashed };
}

/** A number from 0 to 1 that is always the same for the same seed and order. */
function random(seed: number, reference: string, what: string): number {
  return createHash("sha256").update(`${seed}|${reference}|${what}`).digest().readUInt32BE(0) / 2 ** 32;
}

describe.concurrent("chaos", () => {
  test.each(SEEDS)("this library, seed %i: one issued invoice for each order", async (seed) => {
    const result = await run("this library", seed);
    expect(result).toMatchObject({
      missing: 0,
      duplicates: 0,
      duplicatesIssued: 0,
      falseFailures: 0,
      neverAnswered: 0,
      numbersWithoutGaps: true,
    });
    // Make sure the test was really hard.
    expect(result.unknown).toBeLessThan(ORDERS / 100); // "I cannot tell" must stay rare
    expect(result.brokenShare).toBeGreaterThan(0.25);
    expect(result.crashed).toBeGreaterThan(50);
  }, 60_000);

  // No expectations here: we only report what really happens.
  test.each(SEEDS)("simple client with external_id, seed %i: report only", async (seed) => {
    await run("simple, with external_id", seed);
  }, 60_000);
  test.each(SEEDS)("simple client without external_id, seed %i: report only", async (seed) => {
    await run("simple, no external_id", seed);
  }, 60_000);
});

afterAll(() => {
  const clients: ClientName[] = ["this library", "simple, with external_id", "simple, no external_id"];
  results.sort((a, b) => clients.indexOf(a.client) - clients.indexOf(b.client) || a.seed - b.seed);
  const lines = [
    "| Client | Seed | Missing | Duplicates | of those, issued | False failures | Said \"unknown\" | Never got an answer | Crashes | Broken requests |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
    ...results.map((r) =>
      `| ${r.client} | ${r.seed} | ${r.missing} | ${r.duplicates} | ${r.duplicatesIssued} | ${r.falseFailures} | ${r.unknown} | ${r.neverAnswered} | ${r.crashed} | ${Math.round(r.brokenShare * 100)}% |`),
  ];
  const totals = clients.map((client) => {
    const own = results.filter((r) => r.client === client);
    const total = (pick: (r: Result) => number) => own.reduce((sum, r) => sum + pick(r), 0);
    const cells = [
      own.length * ORDERS, total((r) => r.missing), total((r) => r.duplicates), total((r) => r.duplicatesIssued),
      total((r) => r.falseFailures), total((r) => r.unknown), total((r) => r.neverAnswered),
    ];
    return `| ${client} | ${cells.join(" | ")} |`;
  });
  lines.push(
    "",
    "All seeds together:",
    "",
    '| Client | Orders | Missing | Duplicates | of those, issued | False failures | Said "unknown" | Never got an answer |',
    "| --- | --- | --- | --- | --- | --- | --- | --- |",
    ...totals,
  );
  console.log(`\nOut of ${ORDERS} orders for each seed:\n\n${lines.join("\n")}\n`);
});
