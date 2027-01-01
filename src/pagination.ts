import { MelsoError } from "./errors.js";
import type { Page } from "./types.js";

/**
 * Gives every row of a list, one by one. It asks for the next page only when the
 * caller needs it. `getPage` must send the same filters every time.
 */
export async function* paginate<Row>(
  getPage: (cursor: string | undefined) => Promise<Page<Row>>,
): AsyncGenerator<Row, void, undefined> {
  let cursor: string | undefined;
  while (true) {
    const page = await getPage(cursor);
    yield* page.data;
    if (!page.has_more) return;
    if (!page.next_cursor || page.next_cursor === cursor) {
      // Going on would read the same page forever. Stopping would hide the missing rows.
      throw new MelsoError({
        code: "invalid_response",
        message: "Melso says there are more rows, but gave no new cursor",
      });
    }
    cursor = page.next_cursor;
  }
}

/** Turns filters into query text. Leaves out the ones that are not set. */
export function toQuery(filters: object, cursor: string | undefined): Record<string, string> {
  const query: Record<string, string> = {};
  for (const [name, value] of Object.entries({ ...filters, cursor })) {
    if (value !== undefined) query[name] = String(value);
  }
  return query;
}
