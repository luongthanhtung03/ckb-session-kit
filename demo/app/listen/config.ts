/** Shared by the page and the server route. */
import { DEADLINE_MIN_INTERVAL } from "ckb-session-kit";
import { DEADLINE_CELL_EXTRA, openWith, type ReturnBy } from "../deadline";

import { CREATOR } from "../read/config";

// The same creator as pay-per-read: its anyone-can-pay cells take both.
export { CREATOR };

const CKB = 100_000_000n;

export const PRICE_PER_MINUTE = 50_000_000n; // 0.5 CKB
/** Every track is this long; a session's budget covers one full track. */
export const TRACK_MINUTES = 30;
/** Seconds before a minute ends at which the next one is paid for, so playback does not wait for a block. */
export const PAY_AHEAD = 30;

/** What a payment for one minute of a track records in its signed memo, e.g. `listen:tide:4`. */
export const memoLabel = (track: string, minute: number) => `listen:${track}:${minute}`;

export const isMinute = (m: unknown): m is number => Number.isInteger(m) && (m as number) >= 0 && (m as number) < TRACK_MINUTES;

/** The most one payment may send (the lock enforces it). */
export const MAX_PER_TX = 1n * CKB;
/** A session cell with a recipient occupies this much; it is not spendable. */
export const CELL_RESERVE = 153n * CKB;
/** How long a listening session lasts. */
export const SESSION_MS = 60 * 60_000;

/** The session cell's own storage: 8 CKB more when its args carry a deadline. */
export const cellReserve = (withDeadline: boolean) => CELL_RESERVE + (withDeadline ? DEADLINE_CELL_EXTRA : 0n);

/** One full track: the change after the last minute is exactly the cell's storage, with or without a deadline. */
export const budgetFor = (withDeadline: boolean) => cellReserve(withDeadline) + BigInt(TRACK_MINUTES) * PRICE_PER_MINUTE;

/**
 * What the page passes to `openSession` for a `choice` made at `base` (ms):
 * the expiry, the budget, and with a return-by deadline the rate limit it
 * needs (`DEADLINE_MIN_INTERVAL` blocks between payments, as on /read).
 * Off opens the session exactly as before the choice existed.
 */
export function listenTerms(choice: ReturnBy, base: number) {
  const { expiresAt, deadline } = openWith(choice, base, SESSION_MS);
  return {
    expiresAt,
    scope: { maxPerTx: MAX_PER_TX, recipients: [CREATOR] },
    budget: budgetFor(deadline !== undefined),
    ...(deadline && { deadline, minInterval: DEADLINE_MIN_INTERVAL }),
  };
}
