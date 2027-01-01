# @paribeshn/melso

An **unofficial** TypeScript client for the [Melso API](https://docs.melso.ai/api/overview) that gives you the right answer after a failed request. It is not made by, or connected to, Melso.

## The problem

When a request to create or issue an invoice fails halfway, you don't know whether the invoice exists. An `Idempotency-Key` alone does not solve this, because Melso does not save 5xx answers under the key, so a retry runs the request again. Melso already blocks a second invoice with the same `external_id`, so this library's job is to make you send one, and then to look up what really happened and give you the invoice instead of an error.

## Install

```sh
npm install @paribeshn/melso
```

Needs Node 20 or newer. No runtime dependencies.

```ts
import { Melso } from "@paribeshn/melso";

const melso = new Melso({ apiKey: process.env.MELSO_API_KEY!, companyId: process.env.MELSO_COMPANY_ID! });

const invoice = await melso.invoices.createAndIssue({
  external_id: "order-1001", // required: your own ID for this sale
  customer_id: "3f6c2a1e-8b7d-4c5e-9f10-2a3b4c5d6e7f",
  issue_date: "2027-01-04",
  lines: [{ description: "Website design", quantity: "1", unit_price: "1200.00", vat_rate: "21" }],
});
```

**Melso company keys are live: this issues a real invoice, which reaches the Spanish tax agency.**

If your program crashes, call `createAndIssue` again with the same `external_id` and the same content. If you get a `MelsoUnknownOutcomeError`, it did not necessarily fail: check `error.external_id` in Melso, or call again later.

There is also `customers.create`, `customers.list`, `invoices.create`, `invoices.get`, `invoices.issue` and `invoices.list`. The repository has a full example in `examples/basic.ts`.

## The chaos test

5 runs of 1,000 orders against a fake Melso server, 20 at a time. About 30% of all requests are broken on purpose, and about 10% of the programs are set to crash halfway. When a call throws or crashes, the program calls again, up to 3 calls for each order. The results are counted from the fake server's own data.

The "simple" client waits and retries exactly as often, with the same `Idempotency-Key`, but never looks at what Melso has. Melso's own example sends no `external_id`, so we ran it both ways.

| Client | Orders | Missing | Duplicates | of those, issued | False failures | Said "unknown" | Never got an answer |
| --- | --- | --- | --- | --- | --- | --- | --- |
| this library | 5000 | 0 | 0 | 0 | 0 | 14 | 0 |
| simple, with `external_id` | 5000 | 290 | 0 | 0 | 842 | 0 | 291 |
| simple, no `external_id` | 5000 | 5 | 304 | 0 | 4 | 0 | 6 |

- **Missing**: orders with no issued invoice.
- **Duplicates**: extra invoices for an order. Here every one was a leftover draft, and none was issued.
- **False failures**: calls that reported a failure although the invoice existed, as a draft or issued.
- **Said "unknown"**: calls that threw `MelsoUnknownOutcomeError` although the invoice existed.
- **Never got an answer**: orders where all the calls threw or crashed.

Run it again with `npm run chaos` (about 30 seconds). The test fails if this library has a missing invoice, a duplicate, a false failure, or a gap in the invoice numbers. The other counts can change by a few from run to run, because they depend on timing.

## The retry rules

| What happened | Reading | Creating | Issuing |
| --- | --- | --- | --- |
| 429 | Wait `Retry-After`, retry | Same | Same |
| 409 `idempotency_key_in_use` | – | Wait `Retry-After`, retry with the same key | Same |
| 409 `invoice_external_id_taken` | – | Look. Return the invoice if it matches, throw if not | – |
| Any other 409 | Throw | Throw | Look. Return the invoice if it is already issued, throw if not |
| 502 `invoicing_provider_pending` | Retry | – | Retry the same invoice, never a new draft |
| Other 5xx, timeout, lost connection | Retry | Look first, then retry | Look first, then retry |
| Any other 4xx | Throw | Throw | Throw |

"Look" means: read what Melso has. An invoice is found by `external_id` and must have the same customer, issue date, due date, lines, IRPF rate, discount and notes. A field you leave out must have its default in Melso: no due date, no IRPF, no discount, no notes. Numbers are compared by value, so "1" equals "1.00". `product_kind` on a line is only compared when you send it, because the docs give no default for it. A customer is found by exact tax ID. Without a tax ID we cannot check, so you get `MelsoUnknownOutcomeError` right away.

A void invoice, a different invoice, or a draft that someone changed always throws, so a person can check it.

There are up to 4 retries by default (`maxRetries`), starting at 500 ms and doubling, with some random extra. Melso's documented `Retry-After` for a 429 is 60 seconds, so those retries can take minutes. If an earlier try may have worked and we still cannot tell, you always get `MelsoUnknownOutcomeError`, never a plain failure.

## Limits

- Tested only against my own fake server, built from the public docs. **Never run against the real Melso API.**
- The fake server's "saved, then answered 500" case is my simulation. The docs don't say how often, or if, that happens to invoices. They do list `recurrence_saved_unread`, a 500 where the change was saved. It is only for recurring invoices, but it shows that this can happen.
- The docs don't say what Melso answers when you issue an invoice that is already issued. The tests cover both a 200 and a 409.
- The docs don't say whether a voided invoice keeps its `external_id`. If it does not, calling `createAndIssue` again after a void would create a new invoice.
- `activity_id` and `invoice_series` are not compared, so a difference there is not noticed.
- The docs don't say that a missing due date or missing notes stay empty. If Melso filled them in, `createAndIssue` would throw `invoice_mismatch`, even though the invoice may already be issued. The error gives its ID.
- Not included: partner keys, webhooks, expenses, banking, payroll, taxes and PDFs.

## License

MIT
