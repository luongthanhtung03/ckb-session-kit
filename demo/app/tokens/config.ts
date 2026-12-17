/** Shared by the page and the server route. */
export { CREATOR } from "../read/config";

/** An article costs 2 units of the demo token. */
export const PRICE_UNITS = 2n;
/** Its own memo, so a payment made on the CKB page never unlocks one here, or the reverse. */
export const memoLabel = (id: string) => `read-token:${id}`;
/**
 * The storage a token session cell with a recipient (this page's) needs:
 * 160-byte args, the xUDT type and a 16-byte amount. A deadline in the args
 * adds DEADLINE_CELL_EXTRA (8 CKB): 290.
 */
export const TOKEN_CELL = 282n * 100_000_000n;
/** What the page puts in the token session cell: its storage, with a deadline too. None of it is spent. */
export const TOKEN_BUDGET = 300n * 100_000_000n;
