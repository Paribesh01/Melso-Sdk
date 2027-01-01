import { expect, test, vi } from "vitest";
import { useFakeMelso } from "./helpers.js";

const context = useFakeMelso();

test("examples/basic.ts works, against the fake server", async () => {
  const { fake } = context;
  fake.today = "9999-12-31"; // the example uses the real date of today
  vi.stubEnv("MELSO_API_KEY", fake.apiKey);
  vi.stubEnv("MELSO_COMPANY_ID", fake.companyId);
  vi.stubEnv("MELSO_BASE_URL", fake.baseUrl);
  const log = vi.spyOn(console, "log").mockImplementation(() => {});

  await import("../examples/basic.js");

  const printed = log.mock.calls.map((call) => call.join(" "));
  expect(printed[0]).toMatch(/^Issued \d{4}\/1, total 1452\.00 EUR$/);
  expect(printed[1]).toMatch(/^\d{4}\/1 1452\.00$/);
  expect(fake.invoices.size).toBe(1);
});
