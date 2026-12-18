/**
 * Finds a wallet's open subscriptions to this demo's creator on-chain, so the
 * page shows them in any browser, with or without what this one kept in
 * localStorage. No "use client": the tests import it.
 *
 * The terms are fixed (terms.ts), so a subscription's lock args are known up to
 * its deadline: the subscriber, the charger, the price, the period, the token
 * and the payout address, then 8 more bytes when the opening chose a return-by
 * time. One indexer prefix search on those args, under every deployment, finds
 * the subscription with no deadline and every one with a deadline.
 *
 * What the chain cannot give is the account id: only its hash is in the
 * opening's memo. So a subscription found here but not kept by this browser can
 * be followed and cancelled, but the creator's server will not serve it here.
 */
import { ccc } from "@ckb-ccc/core";
import { DEADLINE_CAPABLE_BINARIES, decodeSessionArgs, subscriptionLock, type SessionLockDeployment, type Subscription } from "ckb-session-kit";
import { everyDeployment } from "../deployments";

/**
 * An open subscription found on-chain: one deadline (or none) with at least one
 * live cell. The page follows a subscription by its terms and deadline and finds
 * its cells under any deployment, so the same deadline under two deployments (a
 * no-deadline subscription opened before and after the 8 Dec redeploy) is one
 * entry: a cancel sweeps the first deployment holding cells, and the next lookup
 * lists the other one again.
 */
export interface FoundSubscription {
  /** The first deployment its cells were found under (current first, then legacy). */
  deployment: SessionLockDeployment;
  /** The deadline its args carry (raw since), if any. */
  deadline?: bigint;
  /** Live cells with this deadline, every deployment (at most `DISCOVER_MAX_CELLS` read per deployment). */
  cells: number;
}

/** Cells read per deployment at most: a wallet has a handful; anything past this is planted. */
export const DISCOVER_MAX_CELLS = 64;

/**
 * Whether new cells with a deadline could be spent under `deployment`: the same
 * rule as the library's (`deadlineLengthsParse`): a binary on
 * `DEADLINE_CAPABLE_BINARIES`, referenced by data hash.
 */
const deadlinesParse = (d: SessionLockDeployment) =>
  ccc.hashTypeFrom(d.hashType) !== "type" && DEADLINE_CAPABLE_BINARIES.includes(ccc.hexFrom(d.codeHash));

/** The args every cell of this subscription begins with: its lock without a deadline. */
export function baseArgs(deployment: SessionLockDeployment, terms: Subscription): ccc.Hex {
  return subscriptionLock(deployment, { ...terms, deadline: undefined }).args;
}

/**
 * What a cell's `lock` says about a subscription with these `terms` under
 * `deployment`: `{}` for the one without a deadline, `{ deadline }` for one
 * with a well-formed deadline, under a binary that parses it; undefined for
 * anything else (another lock, other terms, a malformed or unspendable deadline).
 */
export function matchSubscription(
  lock: ccc.ScriptLike,
  deployment: SessionLockDeployment,
  terms: Subscription,
): { deadline?: bigint } | undefined {
  const l = ccc.Script.from(lock);
  if (l.codeHash !== ccc.hexFrom(deployment.codeHash) || l.hashType !== ccc.hashTypeFrom(deployment.hashType)) return undefined;
  const base = baseArgs(deployment, terms);
  if (l.args === base) return {};
  if (!deadlinesParse(deployment)) return undefined;
  // The base args and 8 bytes: a deadline, as the lock reads it.
  if (l.args.length !== base.length + 16 || !l.args.startsWith(base)) return undefined;
  const deadline = decodeSessionArgs(l.args)?.deadline;
  return deadline?.wellFormed ? { deadline: deadline.since } : undefined;
}

/**
 * The open subscriptions with these `terms` (the wallet's, without a
 * deadline), current deployment first. Within one deployment, in the order the
 * indexer lists their first cell. Throws what the client throws (chain unreachable).
 */
export async function discoverSubscriptions(
  client: ccc.Client,
  terms: Subscription,
  deployments: SessionLockDeployment[] = everyDeployment,
): Promise<FoundSubscription[]> {
  const found = new Map<string, FoundSubscription>();
  for (const deployment of deployments) {
    let read = 0;
    for await (const cell of client.findCells({
      script: { codeHash: deployment.codeHash, hashType: deployment.hashType, args: baseArgs(deployment, terms) },
      scriptType: "lock",
      scriptSearchMode: "prefix",
      withData: false,
    })) {
      if (++read > DISCOVER_MAX_CELLS) break;
      const match = matchSubscription(cell.cellOutput.lock, deployment, terms);
      if (!match) continue;
      const key = deadlineKey(match.deadline);
      const seen = found.get(key);
      if (seen) seen.cells++;
      else found.set(key, { deployment, ...match, cells: 1 });
    }
  }
  return [...found.values()];
}

/** A subscription's deadline as a key: "none", or the raw since in decimal (as Kept stores it). */
export const deadlineKey = (deadline: bigint | string | undefined) => (deadline === undefined ? "none" : String(deadline));

/**
 * Which subscription the page follows, by `deadlineKey`:
 *  - the one the user picked, when there is a pick;
 *  - else the one this browser opened (`kept`), unless the chain has others and
 *    not it (gone, or never landed): then the chain's first. Right after an
 *    opening, before the indexer lists it, the chain has none and `kept` wins;
 *  - else the chain's first;
 *  - else undefined: none (the page offers to subscribe).
 * `found` undefined (not looked up yet, or the chain could not be reached) leaves `kept`.
 */
export function chooseSubscription(
  found: FoundSubscription[] | undefined,
  kept: { deadline?: string } | undefined,
  picked?: string,
): string | undefined {
  if (picked !== undefined && (picked === (kept && deadlineKey(kept.deadline)) || found?.some((f) => deadlineKey(f.deadline) === picked))) {
    return picked;
  }
  const keptKey = kept && deadlineKey(kept.deadline);
  if (keptKey !== undefined && (!found?.length || found.some((f) => deadlineKey(f.deadline) === keptKey))) return keptKey;
  if (found?.length) return deadlineKey(found[0].deadline);
  return keptKey;
}
