/**
 * The "return funds by" option the pages offer when they open a session
 * (`openSession`'s `deadline`, library 2.7.0): after that time anyone, a keeper
 * included, may send the session's cells back to the owner's wallet with no
 * signature. Off by default, so a page opens sessions as before unless asked.
 *
 * Only timestamp deadlines (`{ at }`), never `{ block }`, so the
 * `DEADLINE_FASTEST_BLOCK_SECONDS` rule never applies. What `openSession`
 * refuses (reason "deadline-terms"), and the pages therefore never offer:
 * a deadline before `expiresAt` and a `minInterval` under
 * `DEADLINE_MIN_INTERVAL`. The subscribe page offers the same choices to
 * `openSubscription` (`subscriptionReturnByProblem`, `subscribeWith`). No
 * `"use client"`: the tests import it.
 */
import { DEADLINE_MIN_INTERVAL, deadlineOf } from "ckb-session-kit";

const HOUR = 60 * 60_000;

/** The choices, shortest first: how long after opening the funds may be returned. */
export const RETURN_BY = [
  { id: "off", label: "off" },
  { id: "1h", label: "1 h", ms: HOUR },
  { id: "24h", label: "24 h", ms: 24 * HOUR },
  { id: "7d", label: "7 d", ms: 7 * 24 * HOUR },
] as const;

export type ReturnBy = (typeof RETURN_BY)[number]["id"];

/** How long after opening `choice` lets the funds be returned; undefined for "off". */
export function returnByMs(choice: ReturnBy): number | undefined {
  const c = RETURN_BY.find((r) => r.id === choice);
  return c && "ms" in c ? c.ms : undefined;
}

/**
 * Why `openSession` would refuse `choice` for a session that expires
 * `expiresInMs` after opening with `minInterval` blocks between spends, or
 * undefined when it would take it ("off" always). Both measured from the same
 * opening time, as `openWith` builds them.
 */
export function returnByProblem(choice: ReturnBy, expiresInMs: number, minInterval: bigint): string | undefined {
  const ms = returnByMs(choice);
  if (ms === undefined) return undefined;
  if (!(expiresInMs > 0)) return "--expires must be set first";
  if (ms < expiresInMs) return `--return-by ${choice} is before the session expires: pick a later one, or a shorter --expires`;
  if (minInterval < DEADLINE_MIN_INTERVAL) {
    return `--return-by needs --interval ${DEADLINE_MIN_INTERVAL} or more (blocks between spends), so a leaked key cannot outrace the return`;
  }
  return undefined;
}

/**
 * The session's `expiresAt` and `openSession`'s `deadline` for one opening at
 * `base` (ms): both from the same clock reading, so a choice
 * `returnByProblem` passes is never before `expiresAt`.
 */
export function openWith(
  choice: ReturnBy,
  base: number,
  expiresInMs: number,
): { expiresAt: Date; deadline?: { at: Date } } {
  const ms = returnByMs(choice);
  return { expiresAt: new Date(base + expiresInMs), ...(ms !== undefined && { deadline: { at: new Date(base + ms) } }) };
}

/**
 * Why `openSubscription` would refuse `choice` for a subscription charged at
 * most once per `periodBlocks`, or undefined when it would take it ("off"
 * always). A subscription has no `expiresAt`, so only the rate limit is
 * checked: the period must be at least `DEADLINE_MIN_INTERVAL` blocks.
 */
export function subscriptionReturnByProblem(choice: ReturnBy, periodBlocks: bigint): string | undefined {
  if (returnByMs(choice) === undefined) return undefined;
  if (periodBlocks < DEADLINE_MIN_INTERVAL) {
    return `--return-by needs a period of ${DEADLINE_MIN_INTERVAL} blocks or more, so a leaked charger key cannot outrace the return`;
  }
  return undefined;
}

/** `openSubscription`'s `deadline` for one opening at `base` (ms); none for "off". */
export function subscribeWith(choice: ReturnBy, base: number): { deadline?: { at: Date } } {
  const ms = returnByMs(choice);
  return ms === undefined ? {} : { deadline: { at: new Date(base + ms) } };
}

/**
 * A raw deadline (`since`) as a request carries it: a decimal string the lock
 * would read as a well-formed deadline. Undefined when absent; null when malformed.
 */
export function parseDeadline(v: unknown): bigint | undefined | null {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "string" || !/^\d{1,20}$/.test(v)) return null;
  const since = BigInt(v);
  return since < 1n << 64n && deadlineOf(since) ? since : null;
}

/** What a session cell holds on top of its usual size when its args carry a deadline: 8 bytes. */
export const DEADLINE_CELL_EXTRA = 8n * 100_000_000n;

/** A deadline (raw `since`) as the pages show it. */
export type ShownDeadline =
  | { kind: "time"; at: Date; text: string; passed: boolean }
  | { kind: "block"; block: bigint; text: string }
  | { kind: "malformed"; text: string };

export const formatWhen = (at: Date) =>
  at.toLocaleString("en-GB", { year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", timeZoneName: "short" });

export function showDeadline(since: bigint, now: Date): ShownDeadline {
  const d = deadlineOf(since);
  if (!d) return { kind: "malformed", text: "malformed (no return path)" };
  if ("block" in d) return { kind: "block", block: d.block, text: `block ${d.block.toLocaleString("en-US")}` };
  return { kind: "time", at: d.timestamp, text: formatWhen(d.timestamp), passed: d.timestamp.getTime() <= now.getTime() };
}
