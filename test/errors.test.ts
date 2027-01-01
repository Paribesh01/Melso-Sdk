import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { inspect } from "node:util";
import { expect, test } from "vitest";
import {
  Melso,
  MelsoAuthError,
  MelsoConflictError,
  MelsoError,
  MelsoNotFoundError,
  MelsoPaymentRequiredError,
  MelsoRateLimitError,
  MelsoServerError,
  MelsoUnknownOutcomeError,
  MelsoValidationError,
  MelsoVersionConflictError,
} from "../src/index.js";
import { ebro, errorOf, order, useFakeMelso } from "./helpers.js";

const context = useFakeMelso();

// ---------- Errors the fake server gives by following the documented rules ----------

test("401: a wrong key", async () => {
  const error = await errorOf(context.client({ apiKey: "mk_live_wrong" }).invoices.get("x"));
  expect(error).toBeInstanceOf(MelsoAuthError);
  expect(error).toMatchObject({ name: "MelsoAuthError", status: 401, code: "invalid_api_key" });
  expect(error.requestId).toMatch(/^req_/);
});

test("400: names the field at fault", async () => {
  const error = await errorOf(context.melso.customers.create({ name: "" }));
  expect(error).toBeInstanceOf(MelsoValidationError);
  expect(error).toMatchObject({ status: 400, code: "invalid_request", param: "name" });
});

test("422: the same Idempotency-Key with another body", async () => {
  const options = { idempotencyKey: "same-key" };
  await context.melso.customers.create(ebro, options);
  const error = await errorOf(context.melso.customers.create({ name: "Someone else" }, options));
  expect(error).toBeInstanceOf(MelsoValidationError);
  expect(error).toMatchObject({ status: 422, code: "idempotency_key_reused" });
});

test("404: no such invoice", async () => {
  const error = await errorOf(context.melso.invoices.get("missing"));
  expect(error).toBeInstanceOf(MelsoNotFoundError);
  expect(error).toMatchObject({ status: 404, code: "not_found" });
});

test("409: a conflict that is not about the version", async () => {
  const { fake, melso } = context;
  const customer = await melso.customers.create(ebro);
  const draft = await melso.invoices.create({ ...order(customer.id), issue_date: "2027-02-01" });
  const error = await errorOf(melso.invoices.issue(draft.id, { expected_version: draft.version }));
  expect(error.constructor).toBe(MelsoConflictError);
  expect(error).toMatchObject({ status: 409, code: "invoice_date_in_future" });
  expect(fake.invoices.get(draft.id)!.status).toBe("draft");
});

test("409 version_conflict: the draft changed, and nothing is issued", async () => {
  const { fake, melso } = context;
  const customer = await melso.customers.create(ebro);
  const draft = await melso.invoices.create(order(customer.id));
  fake.editDraft(draft.id, { notes: "changed by someone else" });

  const error = await errorOf(melso.invoices.issue(draft.id, { expected_version: draft.version }));
  expect(error).toBeInstanceOf(MelsoVersionConflictError);
  expect(error).toBeInstanceOf(MelsoConflictError);
  expect(error).toMatchObject({ code: "version_conflict", param: "expected_version" });
  expect(fake.invoices.get(draft.id)!.status).toBe("draft");
});

// ---------- Errors we ask the fake server to give ----------

test("402: gives the payment_url", async () => {
  const payment_url = "https://app.example/pay";
  context.fake.failNextWith(402, "plan_required", { details: { payment_url } });
  const error = await errorOf(context.melso.customers.create(ebro));
  expect(error).toBeInstanceOf(MelsoPaymentRequiredError);
  expect(error).toMatchObject({ status: 402, code: "plan_required", payment_url });
});

test.each([
  [403, "onboarding_required", MelsoAuthError],
  [429, "rate_limited", MelsoRateLimitError],
  [500, "internal_error", MelsoServerError],
  [502, "invoicing_provider_pending", MelsoServerError],
  [503, "service_unavailable", MelsoServerError],
  [405, "method_not_allowed", MelsoError],
])("%i %s", async (status, code, errorClass) => {
  context.fake.failNextWith(status, code);
  const error = await errorOf(context.client({ maxRetries: 0 }).invoices.get("x"));
  expect(error.constructor).toBe(errorClass);
  expect(error).toBeInstanceOf(MelsoError);
  expect(error).toMatchObject({ status, code, message: `fake ${code}` });
});

test("reads the flat error format too", async () => {
  context.fake.answerNextWith({
    status: 402,
    body: {
      error: "The plan is not paid",
      code: "plan_required",
      field: "body",
      request_id: "req_flat",
      next_action: "review_plan",
      payment_url: "https://app.example/pay",
    },
  });
  const error = await errorOf(context.melso.customers.create(ebro));
  expect(error).toBeInstanceOf(MelsoPaymentRequiredError);
  expect(error).toMatchObject({
    message: "The plan is not paid",
    code: "plan_required",
    param: "body",
    requestId: "req_flat",
    payment_url: "https://app.example/pay",
    details: { next_action: "review_plan" },
  });
});

test("an error page that is not JSON still gives a clear error", async () => {
  context.fake.answerNextWith({ status: 502, body: "<h1>Bad gateway</h1>" });
  const error = await errorOf(context.client({ maxRetries: 0 }).invoices.get("x"));
  expect(error).toBeInstanceOf(MelsoServerError);
  expect(error).toMatchObject({ status: 502, code: "http_502", message: "Melso answered HTTP 502" });
  expect(error.requestId).toMatch(/^req_/); // from the X-Request-Id header
});

// ---------- No usable answer ----------

test("a lost answer: a write is an unknown outcome, a read is a plain error", async () => {
  // A server that accepts the request, then drops the connection.
  const server = createServer((req) => req.socket.destroy());
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  const melso = context.client({ baseUrl });

  const write = await errorOf(melso.customers.create(ebro));
  expect(write).toBeInstanceOf(MelsoUnknownOutcomeError);
  expect(write).toMatchObject({ status: undefined, code: "connection_error" });

  const read = await errorOf(melso.invoices.get("x"));
  expect(read.constructor).toBe(MelsoError);
  server.close();
});

test("the time limit also covers a body that stops halfway", async () => {
  const server = createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.write('{"id":'); // and then nothing more
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;

  const error = await errorOf(context.client({ baseUrl, timeoutMs: 100 }).customers.create(ebro));
  expect(error).toBeInstanceOf(MelsoUnknownOutcomeError);
  expect(error.code).toBe("timeout");
  server.closeAllConnections();
  server.close();
});

test("a 2xx answer that is not JSON: the write may have worked", async () => {
  context.fake.answerNextWith({ status: 201, body: "not json" });
  const error = await errorOf(context.melso.customers.create({ name: "No tax ID" }));
  expect(error).toBeInstanceOf(MelsoUnknownOutcomeError);
  expect(error.code).toBe("invalid_response");
});

// ---------- Mistakes caught before anything is sent ----------

test("bad input never reaches the server", async () => {
  const { fake, melso } = context;
  const noExternalId = { ...order("customer"), external_id: "" };
  expect(await errorOf(melso.invoices.create(noExternalId))).toBeInstanceOf(TypeError);
  expect(await errorOf(melso.invoices.get(""))).toBeInstanceOf(TypeError);
  expect(await errorOf(melso.customers.create(ebro, { idempotencyKey: "línea\n" }))).toBeInstanceOf(TypeError);
  expect(fake.received).toHaveLength(0);
});

test("the API key never shows up in errors or when the client is printed", async () => {
  const secret = "mk_live_very_secret";
  const melso = context.client({ apiKey: secret });
  const everything = { depth: Infinity, showHidden: true };
  expect(inspect(melso, everything)).not.toContain(secret);
  expect(JSON.stringify(melso)).not.toContain(secret);

  const refused = await errorOf(melso.invoices.get("x"));
  const lost = await errorOf(context.client({ apiKey: secret, baseUrl: "http://127.0.0.1:1" }).customers.create(ebro));
  for (const error of [refused, lost]) expect(inspect(error, everything)).not.toContain(secret);

  // fetch itself would print a broken key in its error, so we refuse it first.
  const broken = `${secret}\n`;
  expect(() => new Melso({ apiKey: broken, companyId: "c" })).toThrow(TypeError);
  expect(() => new Melso({ apiKey: broken, companyId: "c" })).not.toThrow(secret);
});
