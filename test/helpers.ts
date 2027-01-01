import { afterEach, beforeEach } from "vitest";
import { Melso, type InvoiceCreateInput, type MelsoOptions } from "../src/index.js";
import { FakeMelso } from "./fake-melso.js";

/** Gives each test its own fake server and a client that talks to it. */
export function useFakeMelso() {
  const context = {} as { fake: FakeMelso; melso: Melso; client: (options?: Partial<MelsoOptions>) => Melso; waits: number[] };
  beforeEach(async () => {
    const fake = new FakeMelso();
    await fake.start();
    context.fake = fake;
    context.waits = [];
    const sleep = async (ms: number) => void context.waits.push(ms); // notes the wait, does not wait
    context.client = (options) =>
      new Melso({ apiKey: fake.apiKey, companyId: fake.companyId, baseUrl: fake.baseUrl, sleep, ...options });
    context.melso = context.client();
  });
  afterEach(() => context.fake.stop());
  return context;
}

export const ebro = {
  name: "Talleres Ebro S.L.",
  tax_id: "B12345674",
  address: "Calle Mayor 1",
  postal_code: "50001",
  city: "Zaragoza",
};

export function order(customerId: string, externalId = "order-1001"): InvoiceCreateInput {
  return {
    external_id: externalId,
    customer_id: customerId,
    issue_date: "2027-01-04",
    lines: [{ description: "Website design", quantity: "1", unit_price: "1200.00", vat_rate: "21" }],
  };
}

/** Runs something that must fail and gives back the error. */
export async function errorOf(promise: Promise<unknown>): Promise<any> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("expected an error, but it worked");
}
