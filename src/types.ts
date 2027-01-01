// Written by hand from the public OpenAPI file. Only the fields this library uses
// or returns. Names are the API's own snake_case, so its docs still match.

/** A decimal number as a string, such as "1200.00" or "21". Never a JavaScript number. */
export type Decimal = string;

/** Options for one write. */
export interface WriteOptions {
  /** Your own Idempotency-Key, up to 255 characters. Without one, we make a UUID. */
  idempotencyKey?: string;
}

/** One page of a list. Pass next_cursor as cursor to get the next page. */
export interface Page<Row> {
  object: "list";
  data: Row[];
  has_more: boolean;
  next_cursor: string | null;
}

// ---------- Customers ----------

export type CustomerKind = "company" | "professional" | "individual";

export interface CustomerCreateInput {
  name: string;
  kind?: CustomerKind;
  tax_id?: string;
  /** Two letters, such as "ES" (the API's default). */
  country?: string;
  /** Melso only issues an invoice to a customer with a tax ID once it has an address. */
  address?: string;
  postal_code?: string;
  city?: string;
  province?: string;
  email?: string;
  phone?: string;
  notes?: string;
  equivalence_surcharge?: boolean;
}

export interface CustomerListFilters {
  /** Text in the name, email or city, or in the tax ID. Not an exact filter. */
  q?: string;
  /** Rows in each page, 1 to 200. Default: 50. You always get every row. */
  limit?: number;
}

export interface Customer {
  id: string;
  name: string;
  kind: CustomerKind;
  is_customer: boolean;
  is_supplier: boolean;
  /** As Melso stores it: uppercase, no spaces, dots or dashes. Empty when it has none. */
  tax_id: string;
  country: string;
  address: string;
  postal_code: string;
  city: string;
  province: string;
  email: string;
  phone: string;
  iban: string;
  notes: string;
  equivalence_surcharge: boolean;
  created_at: string;
  updated_at: string;
}

// ---------- Invoices ----------

export type InvoiceStatus = "draft" | "issued" | "sent" | "paid" | "void";

export interface InvoiceLineInput {
  description: string;
  quantity: Decimal;
  /** Before VAT. */
  unit_price: Decimal;
  vat_rate: "21" | "10" | "4" | "0" | "7";
  discount_percent?: Decimal;
  product_kind?: "goods" | "services";
}

export interface InvoiceCreateInput {
  /**
   * Your own ID for this sale, 1 to 200 characters. Optional in the API, required
   * here: it is how we find the invoice again after a lost answer.
   */
  external_id: string;
  customer_id: string;
  /** YYYY-MM-DD */
  issue_date: string;
  /** YYYY-MM-DD */
  due_date?: string;
  lines: InvoiceLineInput[];
  irpf_rate?: "0" | "7" | "15";
  notes?: string;
  activity_id?: string;
  discount_percent?: Decimal;
  invoice_series?: string;
}

export interface InvoiceLine {
  description: string;
  quantity: Decimal;
  unit_price: Decimal;
  vat_rate: Decimal;
  discount_percent?: Decimal;
  surcharge_rate?: Decimal;
  product_kind?: "goods" | "services";
  amount: Decimal;
}

export interface Invoice {
  id: string;
  /** A fingerprint of the content. Issuing takes the exact version you read. */
  version: string;
  type: "standard" | "proforma" | "corrective";
  status: InvoiceStatus;
  /** Null until issued. */
  series: string | null;
  /** Null until issued. A sequence number, not money. */
  number: number | null;
  issue_date: string;
  due_date: string | null;
  customer_id: string;
  customer_name: string;
  customer_tax_id: string;
  lines: InvoiceLine[];
  subtotal: Decimal;
  vat_amount: Decimal;
  irpf_rate: Decimal;
  irpf_amount: Decimal;
  /** On the whole invoice. The docs do not promise it is always there. */
  discount_percent?: Decimal;
  total: Decimal;
  currency: "EUR";
  notes: string;
  external_id?: string | null;
  verifactu_status: "pending" | "registered" | "error" | "none";
  pdf_ready: boolean;
  outstanding: Decimal;
  created_at: string;
  updated_at: string;
}

export interface InvoiceListFilters {
  /** Text in the customer's name, its tax ID or the document number. */
  q?: string;
  document_number?: string;
  /** Exact match on your own reference. */
  external_id?: string;
  customer_id?: string;
  /** Issued on or after this date, YYYY-MM-DD. */
  start_date?: string;
  /** Issued on or before this date, YYYY-MM-DD. */
  end_date?: string;
  due_date_start?: string;
  due_date_end?: string;
  /** By payment. This is not the invoice's own `status`. */
  status?: "pending" | "partial" | "completed" | "outstanding" | "overdue";
  /** Default: "-date", newest first. */
  sort?: "date" | "-date" | "due_date" | "-due_date" | "total" | "-total";
  /** Rows in each page, 1 to 200. Default: 50. You always get every row. */
  limit?: number;
}

/** One row of the invoice list. Use invoices.get for the lines and the version. */
export interface InvoiceSummary {
  id: string;
  /** The issue date. */
  date: string;
  /** The customer's name on the invoice. */
  party: string;
  tax_id: string;
  /** Such as "2026/12". Empty for a draft. */
  document_number: string;
  total: Decimal;
  due_date: string | null;
  status: InvoiceStatus;
  payments_total: Decimal;
  payments_pending: Decimal;
  payment_status: "pending" | "partial" | "completed" | "not_applicable";
}

export interface InvoiceIssueInput {
  /** The `version` of the draft you read and want to issue. */
  expected_version: string;
}
