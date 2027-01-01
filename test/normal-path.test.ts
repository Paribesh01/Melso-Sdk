import { expect, test } from "vitest";
import { ebro, order, useFakeMelso } from "./helpers.js";

const context = useFakeMelso();

test("customer, draft, read, issue", async () => {
  const { fake, melso } = context;
  const customer = await melso.customers.create(ebro);
  expect(customer).toMatchObject({ name: "Talleres Ebro S.L.", tax_id: "B12345674", kind: "company" });

  const draft = await melso.invoices.create(order(customer.id));
  expect(draft).toMatchObject({ status: "draft", number: null, external_id: "order-1001" });
  expect(draft.version).toMatch(/^[a-f0-9]{64}$/);

  expect(await melso.invoices.get(draft.id)).toEqual(draft);

  const issued = await melso.invoices.issue(draft.id, { expected_version: draft.version });
  expect(issued).toMatchObject({ id: draft.id, status: "issued", series: "2027", number: 1 });
  expect(fake.invoices.size).toBe(1);
});

test("money stays a decimal string, out and back", async () => {
  const { fake, melso } = context;
  const customer = await melso.customers.create(ebro);
  const draft = await melso.invoices.create({
    ...order(customer.id),
    lines: [{ description: "Hours", quantity: "3", unit_price: "0.10", vat_rate: "21" }],
  });

  expect(fake.received.at(-1)!.body.lines[0]).toMatchObject({ quantity: "3", unit_price: "0.10" });
  // With JavaScript numbers, 3 * 0.10 is 0.30000000000000004.
  expect(draft).toMatchObject({ subtotal: "0.30", vat_amount: "0.06", total: "0.36" });
});

test("sends the documented headers", async () => {
  const { fake, melso } = context;
  await melso.customers.create(ebro);
  const { headers } = fake.received[0]!;
  expect(headers.authorization).toBe(`Bearer ${fake.apiKey}`);
  expect(headers["melso-error-format"]).toBe("structured");
  expect(headers["content-type"]).toBe("application/json");
  expect(headers["idempotency-key"]).toMatch(/^[0-9a-f-]{36}$/);
});

test("each write gets its own Idempotency-Key, and a read gets none", async () => {
  const { fake, melso } = context;
  const customer = await melso.customers.create(ebro);
  const draft = await melso.invoices.create(order(customer.id));
  await melso.invoices.issue(draft.id, { expected_version: draft.version });
  await melso.invoices.get(draft.id);

  const keys = fake.received.map((request) => request.headers["idempotency-key"]);
  expect(new Set(keys.slice(0, 3)).size).toBe(3);
  expect(keys[3]).toBeUndefined();
});

test("your own Idempotency-Key: the same call twice creates one invoice", async () => {
  const { fake, melso } = context;
  const customer = await melso.customers.create(ebro);
  const first = await melso.invoices.create(order(customer.id), { idempotencyKey: "my-key" });
  const second = await melso.invoices.create(order(customer.id), { idempotencyKey: "my-key" });
  expect(second).toEqual(first);
  expect(fake.invoices.size).toBe(1);
});

test("the same tax ID gives back the customer that already exists", async () => {
  const { fake, melso } = context;
  const first = await melso.customers.create(ebro);
  const second = await melso.customers.create({ ...ebro, tax_id: "b-1234567-4" });
  expect(second.id).toBe(first.id);
  expect(fake.customers.size).toBe(1);
});
