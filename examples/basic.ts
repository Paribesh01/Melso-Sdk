// WARNING: with a real key this issues a REAL invoice, which reaches the Spanish tax
// agency. Melso has no test keys for companies.
import { Melso, MelsoUnknownOutcomeError } from "@paribeshn/melso";

const melso = new Melso({
  apiKey: process.env.MELSO_API_KEY!,
  companyId: process.env.MELSO_COMPANY_ID!,
  baseUrl: process.env.MELSO_BASE_URL, // not set: the real API
});

const customer = await melso.customers.create({
  name: "Talleres Ebro S.L.",
  tax_id: "B12345674",
  address: "Calle Mayor 1", // needed to issue an invoice to a customer with a tax ID
  postal_code: "50001",
  city: "Zaragoza",
});

try {
  const invoice = await melso.invoices.createAndIssue({
    external_id: "order-1001", // your own ID for this sale
    customer_id: customer.id,
    issue_date: new Date().toLocaleDateString("sv-SE", { timeZone: "Europe/Madrid" }), // today, YYYY-MM-DD
    lines: [{ description: "Website design", quantity: "1", unit_price: "1200.00", vat_rate: "21" }],
  });
  console.log(`Issued ${invoice.series}/${invoice.number}, total ${invoice.total} ${invoice.currency}`);
} catch (error) {
  if (!(error instanceof MelsoUnknownOutcomeError)) throw error;
  // Not a failure: we cannot tell. Calling again later with the same external_id is safe.
  console.error(`Check ${error.external_id} later (request ${error.requestId})`);
}

for await (const row of melso.invoices.list({ status: "outstanding" })) {
  console.log(row.document_number, row.payments_pending);
}
