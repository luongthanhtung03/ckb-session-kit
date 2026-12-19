/**
 * The rate limit's countdown: how many blocks until a session with
 * `minInterval > 0` can pay again. The session lock refuses a spend whose
 * session-locked inputs are younger than `minInterval` blocks (a relative
 * block-number `since` on each input); the library only picks cells with
 * `tip - born >= minInterval` (`matureCells`). The pages measure the same way
 * and keep the pay button disabled until then, rather than let a payment fail
 * with "rate limited". No `"use client"`: the tests import it.
 */

/** What the pay button waits for. */
export type SpendWait =
  /** No rate limit, or it cannot be told (tip or cells unknown): pay as before. */
  | { kind: "unknown" }
  /** The cells' blocks are being looked up. */
  | { kind: "checking" }
  | { kind: "ready" }
  | { kind: "wait"; blocks: bigint };

/**
 * `born`: the block each session cell was committed in; `undefined` while it
 * is being looked up, `null` if the lookup failed. Every cell must be old
 * enough, so a payment never picks one too young whichever it needs (the
 * youngest is usually the change the last payment made); a failed lookup is
 * left out, as `matureCells` leaves it out.
 */
export function spendWait(minInterval: bigint, tip: bigint | undefined, born: (bigint | null | undefined)[]): SpendWait {
  if (minInterval <= 0n || tip === undefined) return { kind: "unknown" };
  if (born.some((b) => b === undefined)) return { kind: "checking" };
  const known = born.filter((b): b is bigint => typeof b === "bigint");
  if (!known.length) return { kind: "unknown" };
  const youngest = known.reduce((a, b) => (b > a ? b : a));
  const blocks = youngest + minInterval - tip;
  return blocks > 0n ? { kind: "wait", blocks } : { kind: "ready" };
}

/** Transaction hash → the block it was committed in, or null if the last lookup failed. */
export type BornBlocks = ReadonlyMap<string, bigint | null>;

/**
 * What a lookup says about a cell's block: the block; `undefined` while its
 * transaction is pending or proposed (CCC's client lists the outputs of a
 * transaction it just sent as cells before they are committed); `null` if the
 * node does not know it.
 */
export function bornBlock(tx: { status: string; blockNumber?: bigint } | undefined): bigint | null | undefined {
  if (tx?.blockNumber !== undefined) return tx.blockNumber;
  return tx?.status === "pending" || tx?.status === "proposed" ? undefined : null;
}

/** The transactions to look up (again): only a block number is final, so a pending or failed one is asked again. */
export const bornMissing = (txs: string[], born: BornBlocks): string[] => txs.filter((h) => typeof born.get(h) !== "bigint");

/** `born` with the answers added. A late "pending" or failure never replaces a block already found. */
export function addBorn(born: BornBlocks, found: (readonly [string, bigint | null | undefined])[]): BornBlocks {
  const next = new Map(born);
  for (const [h, b] of found) {
    if (typeof next.get(h) === "bigint") continue;
    if (b === undefined) next.delete(h);
    else next.set(h, b);
  }
  return next;
}

/** About how long a testnet block takes, for the minutes shown (24 blocks: ~3–4 min). */
export const BLOCK_SECONDS = 9;

/** "next payment in N blocks (~M min)". */
export function describeWait(blocks: bigint): string {
  const minutes = Math.ceil((Number(blocks) * BLOCK_SECONDS) / 60);
  return `next payment in ${blocks} block${blocks === 1n ? "" : "s"} (~${minutes} min)`;
}

/**
 * The countdown as a meter that pays on its own (/listen) reads it. Nobody
 * presses a button there, so with a rate limit (`minInterval > 0`) a wait that
 * cannot be told yet (no cells or tip known) is "checking", not "unknown": the
 * meter never sends a payment the lock might refuse, which would stop playback.
 * Without a rate limit it is the countdown unchanged.
 */
export function meterWait(minInterval: bigint | undefined, wait: SpendWait): SpendWait {
  return (minInterval ?? 0n) > 0n && wait.kind === "unknown" ? { kind: "checking" } : wait;
}

/** True while the meter must not pay: only "ready" or "unknown" (no rate limit) let it. */
export const meterHeld = (wait: SpendWait) => wait.kind === "wait" || wait.kind === "checking";
