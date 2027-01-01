// One test for every cell of the retry table, and for every "look first" step.
import { describe, expect, test } from "vitest";
import {
  MelsoConflictError,
  MelsoError,
  MelsoPaymentRequiredError,
  MelsoRateLimitError,
  MelsoServerError,
  MelsoUnknownOutcomeError,
  MelsoValidationError,
  MelsoVersionConflictError,
  type InvoiceCreateInput,
} from "../src/index.js";
import type { Failure } from "./fake-melso.js";
import { ebro, errorOf, order, useFakeMelso } from "./helpers.js";

const context = useFakeMelso();

const CREATE = "POST /invoices";
const ISSUE = "POST /invoices/:id/issue";
const FIND = "GET /invoices";
const GET = "GET /invoices/:id";

/** A customer and a draft, made before anything breaks. */
async function setup() {
  const customer = await context.melso.customers.create(ebro);
  const draft = await context.melso.invoices.create(order(customer.id, "draft-1"));
  context.fake.received.length = 0;
  return { ...context, customer, draft, version: { expected_version: draft.version } };
}
const routes = () => context.fake.received.map((request) => request.route);
const keysSentTo = (route: string) =>
  context.fake.received.filter((r) => r.route === route).map((r) => r.headers["idempotency-key"]);
const withExternalId = (id: string) =>
  [...context.fake.invoices.values()].filter((invoice) => invoice.external_id === id);

describe("reads", () => {
  test("429: waits Retry-After, then retries", async () => {
    const { fake, melso, draft, waits } = await setup();
    fake.breakNext(GET, "429");
    expect((await melso.invoices.get(draft.id)).id).toBe(draft.id);
    expect(waits).toEqual([60_000]);
  });

  test.each<Failure>(["500-before", "drop-after"])("%s: retries with backoff", async (failure) => {
    const { fake, melso, draft, waits } = await setup();
    fake.breakNext(GET, failure, failure);
    expect((await melso.invoices.get(draft.id)).id).toBe(draft.id);
    expect(waits).toHaveLength(2);
  });

  test("timeout: retries", async () => {
    const { fake, client, draft } = await setup();
    fake.breakNext(GET, "slow-after");
    expect((await client({ timeoutMs: 50 }).invoices.get(draft.id)).id).toBe(draft.id);
    expect(routes()).toEqual([GET, GET]);
  });

  test("any other 4xx: throws without retrying", async () => {
    const { melso } = await setup();
    expect((await errorOf(melso.invoices.get("missing"))).status).toBe(404);
    expect(routes()).toEqual([GET]);
  });

  test("retries run out: throws the last error, because a read has no unknown outcome", async () => {
    const { fake, client, draft } = await setup();
    fake.breakNext(GET, "500-before", "500-before", "500-before");
    const error = await errorOf(client({ maxRetries: 2 }).invoices.get(draft.id));
    expect(error).toBeInstanceOf(MelsoServerError);
    expect(routes()).toHaveLength(3);
  });
});

describe("creating an invoice", () => {
  test("429: waits Retry-After, retries with the same key, and does not look", async () => {
    const { fake, melso, customer, waits } = await setup();
    fake.breakNext(CREATE, "429");
    await melso.invoices.create(order(customer.id));
    expect(waits).toEqual([60_000]);
    expect(routes()).toEqual([CREATE, CREATE]);
    expect(new Set(keysSentTo(CREATE)).size).toBe(1);
  });

  test("429 until retries run out: nothing was saved, so it is a plain rate limit error", async () => {
    const { fake, client, customer } = await setup();
    fake.breakNext(CREATE, "429", "429");
    const error = await errorOf(client({ maxRetries: 1 }).invoices.create(order(customer.id)));
    expect(error).toBeInstanceOf(MelsoRateLimitError);
  });

  test("409 idempotency_key_in_use: waits Retry-After and retries with the same key", async () => {
    const { fake, client, customer, waits } = await setup();
    // The first request stays running until the client has been told "in use" and waits 1 second.
    let finish = () => {};
    const running = new Promise<void>((resolve) => (finish = resolve));
    fake.slow = () => running;
    fake.breakNext(CREATE, "slow-before");
    const sleep = async (ms: number) => {
      waits.push(ms);
      if (ms === 1000) finish();
    };

    const invoice = await client({ timeoutMs: 100, sleep }).invoices.create(order(customer.id));
    expect(waits).toContain(1000);
    expect(new Set(keysSentTo(CREATE)).size).toBe(1);
    expect(withExternalId("order-1001").map((i) => i.id)).toEqual([invoice.id]);
  });

  test.each<Failure>(["500-before", "503-action-failed-before"])(
    "%s: looks, finds nothing, retries with the same key and body",
    async (failure) => {
      const { fake, melso, customer } = await setup();
      fake.breakNext(CREATE, failure);
      await melso.invoices.create(order(customer.id));
      expect(routes()).toEqual([CREATE, FIND, CREATE]);
      expect(new Set(keysSentTo(CREATE)).size).toBe(1);
      expect(fake.received[2]!.body).toEqual(fake.received[0]!.body);
      expect(withExternalId("order-1001")).toHaveLength(1);
    },
  );

  test.each<Failure>(["500-after", "503-action-failed-after", "drop-after", "slow-after"])(
    "%s: looks, finds it, reads it in full and returns it",
    async (failure) => {
      const { fake, client, customer } = await setup();
      fake.breakNext(CREATE, failure);
      const invoice = await client({ timeoutMs: 100 }).invoices.create(order(customer.id));
      expect(invoice).toMatchObject({ status: "draft", external_id: "order-1001" });
      expect(invoice.version).toHaveLength(64);
      expect(routes()).toEqual([CREATE, FIND, GET]); // no second create
      expect(withExternalId("order-1001")).toHaveLength(1);
    },
  );

  test("any other 4xx: throws without retrying", async () => {
    const { fake, melso, customer } = await setup();
    const bad = { ...order(customer.id), vat_rate: "21" } as never;
    expect(await errorOf(melso.invoices.create(bad))).toBeInstanceOf(MelsoValidationError);
    expect(routes()).toEqual([CREATE]);
    expect(withExternalId("order-1001")).toHaveLength(0);
    expect(fake.invoices.size).toBe(1);
  });

  test("a 4xx after an unclear try: still unknown, never 'it failed'", async () => {
    const { fake, client, customer } = await setup();
    fake.breakNext(CREATE, "500-before");
    // The plan stops being paid while the client waits to look.
    const sleep = async () => fake.breakNext(CREATE, "402");
    const error = await errorOf(client({ sleep }).invoices.create(order(customer.id)));
    expect(error).toBeInstanceOf(MelsoUnknownOutcomeError);
    expect(error).toMatchObject({ status: 402, code: "plan_required" });
  });

  test("retries run out: unknown outcome, with external_id and request_id", async () => {
    const { fake, client, customer } = await setup();
    fake.breakNext(CREATE, "500-before", "500-before", "500-before");
    const error = await errorOf(client({ maxRetries: 2 }).invoices.create(order(customer.id)));
    expect(error).toBeInstanceOf(MelsoUnknownOutcomeError);
    expect(error.external_id).toBe("order-1001");
    expect(error.requestId).toMatch(/^req_/);
    expect(error.message).toContain("order-1001");
  });

  test("the last try is checked too: saved on the last try means success", async () => {
    const { fake, client, customer } = await setup();
    fake.breakNext(CREATE, "500-before", "500-after");
    const invoice = await client({ maxRetries: 1 }).invoices.create(order(customer.id));
    expect(withExternalId("order-1001").map((i) => i.id)).toEqual([invoice.id]);
  });

  test("the look itself fails: unknown outcome", async () => {
    const { fake, client, customer } = await setup();
    fake.breakNext(CREATE, "500-after");
    fake.breakNext(FIND, "500-before", "500-before");
    const error = await errorOf(client({ maxRetries: 1 }).invoices.create(order(customer.id)));
    expect(error).toBeInstanceOf(MelsoUnknownOutcomeError);
  });
});

describe("the external_id already exists", () => {
  test("same invoice: returns it, and 1 equals 1.00", async () => {
    const { melso, customer } = await setup();
    const first = await melso.invoices.create(order(customer.id));
    const line = { ...order(customer.id).lines[0]!, quantity: "1.00", unit_price: "01200" };
    // The same customer ID, written the other way Melso accepts.
    const customer_id = `cus_${customer.id.replaceAll("-", "")}`;
    const again = await melso.invoices.createAndIssue({ ...order(customer_id), lines: [line] });
    expect(again.id).toBe(first.id);
  });

  test("409 invoice_external_id_taken: looks and returns the match", async () => {
    const { melso, customer } = await setup();
    const first = await melso.invoices.create(order(customer.id));
    context.fake.received.length = 0;
    expect((await melso.invoices.create(order(customer.id))).id).toBe(first.id);
    expect(routes()).toEqual([CREATE, FIND, GET]);
  });

  test.each([
    ["issue_date", { issue_date: "2027-01-03" }],
    ["lines", { lines: [{ description: "Website design", quantity: "1", unit_price: "1200.01", vat_rate: "21" as const }] }],
  ])("another %s: throws and names it", async (field, change) => {
    const { melso, customer } = await setup();
    await melso.invoices.create(order(customer.id));
    const error = await errorOf(melso.invoices.create({ ...order(customer.id), ...change }));
    expect(error).toBeInstanceOf(MelsoConflictError);
    expect(error).toMatchObject({ code: "invoice_mismatch", details: { different: [field] } });
    expect(withExternalId("order-1001")).toHaveLength(1);
  });

  // The old draft has something the new call does not ask for. Both ways round: a field
  // the new call leaves out must have its default.
  const line = { description: "Website design", quantity: "1", unit_price: "1200.00", vat_rate: "21" } as const;
  test.each<[string, Partial<InvoiceCreateInput>, Partial<InvoiceCreateInput>]>([
    ["irpf_rate", { irpf_rate: "15" }, {}],
    ["irpf_rate", {}, { irpf_rate: "15" }],
    ["discount_percent", { discount_percent: "10" }, {}],
    ["discount_percent", {}, { discount_percent: "10" }],
    ["due_date", { due_date: "2027-02-04" }, {}],
    ["due_date", {}, { due_date: "2027-02-04" }],
    ["notes", { notes: "Old note" }, {}],
    ["notes", {}, { notes: "New note" }],
    ["lines", { lines: [{ ...line, product_kind: "goods" }] }, { lines: [{ ...line, product_kind: "services" }] }],
    ["lines", {}, { lines: [{ ...line, product_kind: "services" }] }],
    ["lines", { lines: [{ ...line, discount_percent: "10" }] }, {}],
  ])("old draft with another %s (had %j, now %j): throws and does not issue it", async (field, had, now) => {
    const { fake, melso, customer } = await setup();
    const old = await melso.invoices.create({ ...order(customer.id), ...had });
    fake.received.length = 0;

    const error = await errorOf(melso.invoices.createAndIssue({ ...order(customer.id), ...now }));
    expect(error).toMatchObject({ code: "invoice_mismatch", details: { different: [field] } });
    expect(routes()).toEqual([FIND, GET]); // nothing was written
    expect(fake.invoices.get(old.id)!.status).toBe("draft");
  });

  test("the same values written another way: issues the old draft", async () => {
    const { melso, customer } = await setup();
    const rest = { irpf_rate: "15", due_date: "2027-02-04", notes: "Same note" } as const;
    const lines = [{ ...line, product_kind: "services" as const }];
    const old = await melso.invoices.create({ ...order(customer.id), ...rest, lines, discount_percent: "10" });
    // 1200 less 10% is 1080. Plus 226.80 VAT, less 162.00 IRPF.
    expect(old).toMatchObject({ subtotal: "1080.00", irpf_amount: "162.00", total: "1144.80" });
    const again = { ...order(customer.id), ...rest, discount_percent: "10.00" }; // product_kind left out
    expect(await melso.invoices.createAndIssue(again)).toMatchObject({ id: old.id, status: "issued" });
  });

  test("defaults written out or left out are the same", async () => {
    const { melso, customer } = await setup();
    const old = await melso.invoices.create(order(customer.id));
    const again = { ...order(customer.id), irpf_rate: "0", discount_percent: "0.00", notes: "" } as const;
    expect(await melso.invoices.createAndIssue(again)).toMatchObject({ id: old.id, status: "issued" });
  });

  test("another customer: throws and names it", async () => {
    const { melso, customer } = await setup();
    await melso.invoices.create(order(customer.id));
    const other = await melso.customers.create({ name: "Someone else" });
    const error = await errorOf(melso.invoices.create(order(other.id)));
    expect(error.details.different).toEqual(["customer_id"]);
  });

  test("void: throws, never returns it and never makes another one", async () => {
    const { fake, melso, customer } = await setup();
    const first = await melso.invoices.create(order(customer.id));
    fake.invoices.get(first.id)!.status = "void";
    for (const call of [melso.invoices.create, melso.invoices.createAndIssue]) {
      const error = await errorOf(call.call(melso.invoices, order(customer.id)));
      expect(error).toMatchObject({ name: "MelsoConflictError", code: "invoice_void" });
    }
    expect(withExternalId("order-1001")).toHaveLength(1);
  });

  test("more than one: throws and lists the IDs, never picks one", async () => {
    // Melso says this cannot happen, so we put the second one in by hand.
    const { fake, melso, customer } = await setup();
    const first = await melso.invoices.create(order(customer.id));
    fake.invoices.set("copy", { ...first, id: "copy" });
    const error = await errorOf(melso.invoices.createAndIssue(order(customer.id)));
    expect(error).toMatchObject({ code: "several_invoices_found", details: { invoice_ids: ["copy", first.id] } });
    expect(error.message).toContain(first.id);
  });
});

describe("issuing an invoice", () => {
  test("429: waits Retry-After and retries, without looking", async () => {
    const { fake, melso, draft, version, waits } = await setup();
    fake.breakNext(ISSUE, "429");
    expect((await melso.invoices.issue(draft.id, version)).status).toBe("issued");
    expect(waits).toEqual([60_000]);
    expect(routes()).toEqual([ISSUE, ISSUE]);
  });

  test("409 idempotency_key_in_use: waits Retry-After and retries with the same key", async () => {
    const { fake, client, draft, version, waits } = await setup();
    let finish = () => {};
    const running = new Promise<void>((resolve) => (finish = resolve));
    fake.slow = () => running;
    fake.breakNext(ISSUE, "slow-before");
    const sleep = async (ms: number) => {
      waits.push(ms);
      if (ms === 1000) finish();
    };
    const issued = await client({ timeoutMs: 100, sleep }).invoices.issue(draft.id, version);
    expect(issued).toMatchObject({ status: "issued", number: 1 });
    expect(waits).toContain(1000);
    expect(new Set(keysSentTo(ISSUE)).size).toBe(1);
  });

  test("502 invoicing_provider_pending: retries the same invoice, no new draft, no lost number", async () => {
    const { fake, melso, draft, version } = await setup();
    fake.breakNext(ISSUE, "502-pending", "502-pending");
    expect(await melso.invoices.issue(draft.id, version)).toMatchObject({ id: draft.id, number: 1 });
    expect(routes()).toEqual([ISSUE, ISSUE, ISSUE]);
    expect(fake.invoices.size).toBe(1);
  });

  test("502 until retries run out: unknown outcome, with the invoice ID", async () => {
    const { fake, client, draft, version } = await setup();
    fake.breakNext(ISSUE, "502-pending", "502-pending");
    const error = await errorOf(client({ maxRetries: 1 }).invoices.issue(draft.id, version));
    expect(error).toBeInstanceOf(MelsoUnknownOutcomeError);
    expect(error).toMatchObject({ code: "invoicing_provider_pending", details: { invoice_id: draft.id } });
  });

  test.each<Failure>(["500-before", "503-action-failed-before"])(
    "%s: looks, still the same draft, retries the same call",
    async (failure) => {
      const { fake, melso, draft, version } = await setup();
      fake.breakNext(ISSUE, failure);
      expect(await melso.invoices.issue(draft.id, version)).toMatchObject({ status: "issued", number: 1 });
      expect(routes()).toEqual([ISSUE, GET, ISSUE]);
      expect(new Set(keysSentTo(ISSUE)).size).toBe(1);
    },
  );

  test.each<Failure>(["500-after", "503-action-failed-after", "drop-after", "slow-after"])(
    "%s: looks, already issued, returns it",
    async (failure) => {
      const { fake, client, draft, version } = await setup();
      fake.breakNext(ISSUE, failure);
      const issued = await client({ timeoutMs: 100 }).invoices.issue(draft.id, version);
      expect(issued).toMatchObject({ id: draft.id, status: "issued", number: 1 });
      expect(routes()).toEqual([ISSUE, GET]); // not issued twice
    },
  );

  test.each(["issued", "sent", "paid"] as const)("look finds status %s: it worked", async (status) => {
    const { fake, melso, draft, version } = await setup();
    fake.breakNext(ISSUE, "500-before");
    fake.invoices.get(draft.id)!.status = status;
    expect((await melso.invoices.issue(draft.id, version)).status).toBe(status);
  });

  test("look finds another version: throws, and does not issue the new one", async () => {
    const { fake, melso, draft, version } = await setup();
    fake.breakNext(ISSUE, "500-before");
    fake.editDraft(draft.id, { notes: "changed by someone else" });
    const error = await errorOf(melso.invoices.issue(draft.id, version));
    expect(error).toBeInstanceOf(MelsoVersionConflictError);
    expect(routes()).toEqual([ISSUE, GET]);
    expect(fake.invoices.get(draft.id)!.status).toBe("draft");
  });

  test("look finds it void: throws", async () => {
    const { fake, melso, draft, version } = await setup();
    fake.breakNext(ISSUE, "500-before");
    fake.invoices.get(draft.id)!.status = "void";
    expect(await errorOf(melso.invoices.issue(draft.id, version))).toMatchObject({ code: "invoice_void" });
  });

  test("any other 4xx: throws without retrying or looking", async () => {
    const { fake, melso, draft, version } = await setup();
    fake.failNextWith(402, "plan_required");
    expect(await errorOf(melso.invoices.issue(draft.id, version))).toBeInstanceOf(MelsoPaymentRequiredError);
    expect(routes()).toEqual([ISSUE]);
  });

  // The docs do not say what this answers, so the library must be right either way.
  test.each([undefined, "conflict", "version_conflict", "a_code_nobody_documented"])(
    "issuing again when Melso answers %s (undefined means 200)",
    async (code) => {
      const { fake, melso, draft, version } = await setup();
      fake.issueAgainCode = code;
      const first = await melso.invoices.issue(draft.id, version);
      const second = await melso.invoices.issue(draft.id, version);
      expect(second).toMatchObject({ id: first.id, status: "issued", number: 1 });
    },
  );

  test("a 409 while it is still our draft: throws that 409", async () => {
    const { fake, melso, draft, version } = await setup();
    fake.failNextWith(409, "invoicing_not_ready");
    const error = await errorOf(melso.invoices.issue(draft.id, version));
    expect(error).toMatchObject({ name: "MelsoConflictError", code: "invoicing_not_ready" });
    expect(routes()).toEqual([ISSUE, GET]);
  });
});

describe("creating a customer", () => {
  const POST = "POST /customers";
  const SEARCH = "GET /customers";

  test.each<Failure>(["500-after", "drop-after", "slow-after"])("%s: finds it by tax ID", async (failure) => {
    const { fake, client } = context;
    fake.breakNext(POST, failure);
    const customer = await client({ timeoutMs: 100 }).customers.create({ ...ebro, tax_id: "b-1234567.4" });
    expect(customer.tax_id).toBe("B12345674");
    expect(routes()).toEqual([POST, SEARCH]);
    expect(fake.customers.size).toBe(1);
  });

  test("500 before saving: looks, finds nothing, retries with the same key", async () => {
    const { fake, melso } = context;
    fake.breakNext(POST, "500-before");
    await melso.customers.create(ebro);
    expect(routes()).toEqual([POST, SEARCH, POST]);
    expect(new Set(keysSentTo(POST)).size).toBe(1);
  });

  test("compares the tax ID exactly, on every page of the search", async () => {
    const { fake, melso } = context;
    fake.pageSize = 1;
    // Both are found by q, and neither is our customer.
    await melso.customers.create({ ...ebro, name: "A, pays for B12345674", tax_id: "A11111111" });
    await melso.customers.create({ ...ebro, name: "Another", tax_id: "XB12345674" });
    fake.received.length = 0;
    fake.breakNext(POST, "500-after");
    expect((await melso.customers.create(ebro)).name).toBe(ebro.name);
    expect(routes()).toEqual([POST, SEARCH, SEARCH, SEARCH]); // found on page 3, not sent again
  });

  test("the customer existed before, without what we sent: not done yet, so it retries", async () => {
    const { fake, melso } = context;
    await melso.customers.create({ name: ebro.name, tax_id: ebro.tax_id });
    fake.breakNext(POST, "500-before");
    expect((await melso.customers.create(ebro)).address).toBe(ebro.address);
    expect(fake.customers.size).toBe(1);
  });

  test("no tax ID: does not guess and does not retry", async () => {
    const { fake, melso } = context;
    fake.breakNext(POST, "500-after");
    const error = await errorOf(melso.customers.create({ name: "No tax ID" }));
    expect(error).toBeInstanceOf(MelsoUnknownOutcomeError);
    expect(routes()).toEqual([POST]);
  });
});

describe("createAndIssue", () => {
  test("creates once and issues once", async () => {
    const { melso, customer } = await setup();
    const invoice = await melso.invoices.createAndIssue(order(customer.id));
    expect(invoice).toMatchObject({ status: "issued", number: 1, external_id: "order-1001" });
    expect(routes()).toEqual([FIND, CREATE, ISSUE]);
  });

  test("the caller crashed after the draft: calling again issues that draft", async () => {
    const { melso, client, customer } = await setup();
    const draft = await melso.invoices.create(order(customer.id));
    const invoice = await client().invoices.createAndIssue(order(customer.id));
    expect(invoice).toMatchObject({ id: draft.id, status: "issued" });
    expect(withExternalId("order-1001")).toHaveLength(1);
  });

  test("called again, but the search for the earlier invoice keeps failing: unknown, not 'it failed'", async () => {
    const { fake, melso, client, customer } = await setup();
    await melso.invoices.createAndIssue(order(customer.id));
    fake.breakNext(FIND, "500-before", "500-before");
    const error = await errorOf(client({ maxRetries: 1 }).invoices.createAndIssue(order(customer.id)));
    expect(error).toBeInstanceOf(MelsoUnknownOutcomeError);
    expect(error.external_id).toBe("order-1001");
  });

  test("the search is refused, for example with a wrong key: throws that error", async () => {
    const { client, customer } = await setup();
    const error = await errorOf(client({ apiKey: "mk_live_wrong" }).invoices.createAndIssue(order(customer.id)));
    expect(error).toMatchObject({ name: "MelsoAuthError", status: 401 });
  });

  test("the caller crashed after issuing: calling again returns the same invoice", async () => {
    const { melso, client, customer } = await setup();
    const first = await melso.invoices.createAndIssue(order(customer.id));
    context.fake.received.length = 0;
    expect(await client().invoices.createAndIssue(order(customer.id))).toEqual(first);
    expect(routes()).toEqual([FIND, GET]); // nothing was written
  });

  test("two programs at the same time: one invoice, and both get it", async () => {
    const { melso, client, customer } = await setup();
    const both = await Promise.all([
      melso.invoices.createAndIssue(order(customer.id)),
      client().invoices.createAndIssue(order(customer.id)),
    ]);
    expect(both[0].id).toBe(both[1].id);
    expect(both[0].number).toBe(1);
    expect(withExternalId("order-1001")).toHaveLength(1);
  });

  test("your own key: makes one key for each of the two requests", async () => {
    const { melso, customer } = await setup();
    await melso.invoices.createAndIssue(order(customer.id), { idempotencyKey: "mine" });
    expect([...keysSentTo(CREATE), ...keysSentTo(ISSUE)]).toEqual(["mine:create", "mine:issue"]);
  });

  test("issuing stays unclear: the error has the external_id", async () => {
    const { fake, client, customer } = await setup();
    fake.breakNext(ISSUE, "500-before");
    const error = await errorOf(client({ maxRetries: 0 }).invoices.createAndIssue(order(customer.id)));
    expect(error).toBeInstanceOf(MelsoUnknownOutcomeError);
    expect(error.external_id).toBe("order-1001");
  });

  test("someone changed the draft and issued it meanwhile: throws instead of returning another invoice", async () => {
    const { fake, melso, customer } = await setup();
    const draft = await melso.invoices.create(order(customer.id));
    fake.slow = async () => {
      fake.editDraft(draft.id, { issue_date: "2027-01-02" });
      fake.invoices.get(draft.id)!.status = "issued";
    };
    fake.breakNext(ISSUE, "slow-before");
    const error = await errorOf(melso.invoices.createAndIssue(order(customer.id)));
    expect(error).toMatchObject({ code: "invoice_mismatch", details: { different: ["issue_date"] } });
  });
});

test("backoff: 500 ms, doubled each time, plus up to half at random, and 4 retries by default", async () => {
  const { fake, melso, draft, waits } = await setup();
  fake.breakNext(GET, ...Array<Failure>(5).fill("500-before"));
  expect(await errorOf(melso.invoices.get(draft.id))).toBeInstanceOf(MelsoError);
  expect(waits).toHaveLength(4);
  waits.forEach((ms, i) => {
    expect(ms).toBeGreaterThanOrEqual(500 * 2 ** i);
    expect(ms).toBeLessThanOrEqual(750 * 2 ** i);
  });
  expect(new Set(waits.map((ms, i) => ms / 2 ** i)).size).toBeGreaterThan(1); // really random
});
