import { expect, test } from "vitest";
import { MelsoNotFoundError } from "../src/index.js";
import { ebro, errorOf, order, useFakeMelso } from "./helpers.js";

const context = useFakeMelso();

/** Creates this many issued invoices, plus one draft that "outstanding" must leave out. */
async function setup(count: number) {
  const { fake, melso } = context;
  const customer = await melso.customers.create(ebro);
  for (let i = 1; i <= count; i++) await melso.invoices.createAndIssue(order(customer.id, `order-${i}`));
  await melso.invoices.create(order(customer.id, "a-draft"));
  fake.received.length = 0;
  return { ...context, customer };
}
const queries = () => context.fake.received.map((r) => Object.fromEntries(new URLSearchParams(r.query)));

async function all<Row>(rows: AsyncIterable<Row>): Promise<Row[]> {
  const result: Row[] = [];
  for await (const row of rows) result.push(row);
  return result;
}

test("no rows: one request and nothing to loop over", async () => {
  const { melso } = await setup(0);
  expect(await all(melso.invoices.list({ status: "outstanding" }))).toEqual([]);
  expect(queries()).toHaveLength(1);
});

test("one page: one request", async () => {
  const { melso } = await setup(2);
  const rows = await all(melso.invoices.list({ status: "outstanding" }));
  expect(rows.map((row) => row.document_number)).toEqual(["2027/2", "2027/1"]);
  expect(rows[0]).toMatchObject({ total: "1452.00", payments_pending: "1452.00", payment_status: "pending" });
  expect(queries()).toHaveLength(1);
});

test("three pages: every row once, and the same filters on every page", async () => {
  const { melso, customer } = await setup(5);
  const filters = { status: "outstanding", customer_id: customer.id, limit: 2 } as const;
  const rows = await all(melso.invoices.list(filters));
  expect(rows.map((row) => row.document_number)).toEqual(["2027/5", "2027/4", "2027/3", "2027/2", "2027/1"]);

  expect(queries()).toHaveLength(3);
  const withoutCursor = queries().map(({ cursor, ...rest }) => rest);
  for (const query of withoutCursor) {
    expect(query).toEqual({ status: "outstanding", customer_id: customer.id, limit: "2" });
  }
  const cursors = queries().map((query) => query.cursor);
  expect(cursors[0]).toBeUndefined();
  expect(new Set(cursors).size).toBe(3);
});

test("changing your filters object halfway does not change the pages", async () => {
  const { melso } = await setup(5);
  const filters: { status: "outstanding" | "completed"; limit: number } = { status: "outstanding", limit: 2 };
  let count = 0;
  for await (const _row of melso.invoices.list(filters)) {
    filters.status = "completed";
    count++;
  }
  expect(count).toBe(5);
});

test("stopping early does not ask for the next page", async () => {
  const { melso } = await setup(5);
  for await (const _row of melso.invoices.list({ limit: 2 })) break;
  expect(queries()).toHaveLength(1);
});

test("a page that fails is retried, with no row lost or repeated", async () => {
  const { fake, melso } = await setup(5);
  const rows = [];
  for await (const row of melso.invoices.list({ status: "outstanding", limit: 2 })) {
    if (rows.length === 0) fake.breakNext("GET /invoices", "500-before", "drop-after");
    rows.push(row.id);
  }
  expect(new Set(rows).size).toBe(5);
  expect(rows).toHaveLength(5);
});

test("an error that cannot be retried reaches your loop", async () => {
  const { fake, melso } = await setup(1);
  fake.failNextWith(404, "not_found");
  expect(await errorOf(all(melso.invoices.list()))).toBeInstanceOf(MelsoNotFoundError);
});

test("has_more without a cursor: throws instead of looping forever or hiding rows", async () => {
  const { fake, melso } = await setup(1);
  fake.answerNextWith({ status: 200, body: { object: "list", data: [], has_more: true, next_cursor: null } });
  expect(await errorOf(all(melso.invoices.list()))).toMatchObject({ code: "invalid_response" });
});

test("customers: three pages with the same q", async () => {
  const { fake, melso } = context;
  for (const name of ["Ana", "Berta", "Carla"]) await melso.customers.create({ name, city: "Zaragoza" });
  await melso.customers.create({ name: "Diego", city: "Madrid" });
  fake.received.length = 0;
  const rows = await all(melso.customers.list({ q: "zaragoza", limit: 1 }));
  expect(rows.map((row) => row.name)).toEqual(["Ana", "Berta", "Carla"]);
  expect(queries().map((query) => query.q)).toEqual(["zaragoza", "zaragoza", "zaragoza"]);
});
