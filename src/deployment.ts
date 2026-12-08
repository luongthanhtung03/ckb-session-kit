import { ccc } from "@ckb-ccc/core";
import {
  DEADLINE_CAPABLE_BINARIES,
  frozenDeployment,
  markDeadlineCapable,
  TESTNET_LEGACY_DEPLOYMENTS,
  type DeadlineCapable,
  type SessionLockDeployment,
} from "./lock.js";
import { SessionPolicyError } from "./session.js";

/**
 * Checks run before any new cell goes under the session lock (audit round 2, 31 Oct).
 *
 * Only paths that CREATE cells under a deployment call this: `openSession`,
 * `openSubscription`. Spending, closing, recovering, charging and cancelling
 * still accept any deployment, legacy ones included, so funds already under an
 * old lock can always come back.
 */

/** Successful checks, per client and deployment: one lookup per process, not per call. */
const verified = new WeakMap<ccc.Client, Map<string, Promise<void>>>();

const keyOf = (d: SessionLockDeployment) => {
  const op = ccc.OutPoint.from(d.cellDep.outPoint);
  return [ccc.hexFrom(d.codeHash), ccc.hashTypeFrom(d.hashType), op.txHash, op.index, ccc.depTypeFrom(d.cellDep.depType)].join(":");
};

/**
 * Throws a `SessionPolicyError` unless new cells may go under `deployment` on
 * `client`'s network:
 *
 * - it is not one of `TESTNET_LEGACY_DEPLOYMENTS` (older code with fewer rules;
 *   the 13 Oct one cannot even spend a token session's 128/160-byte args);
 * - its `hashType` is not `data`: under CKB-VM version 0 the lock faults on
 *   load, owner mode included, so such cells could never be spent;
 * - its cell dep is live on this network and holds the code: the code cell's
 *   data hashes to `codeHash` (`data1`, `data2`) or its type script hashes to
 *   it (`type`). A `depGroup` cell dep is resolved and any member may match.
 *   This catches a testnet deployment on a mainnet client, a typo in
 *   `codeHash` and a wrong out point, any of which would leave funds under a
 *   lock no code can run.
 *
 * A passing check is remembered for that client and deployment; a failing one
 * is not, so the next call looks again.
 */
export async function assertCurrentDeployment(client: ccc.Client, deployment: SessionLockDeployment): Promise<void> {
  const codeHash = ccc.hexFrom(deployment.codeHash);
  if (TESTNET_LEGACY_DEPLOYMENTS.some((d) => ccc.hexFrom(d.codeHash) === codeHash)) {
    throw new SessionPolicyError(
      "this is an old deployment of the session lock: new sessions and subscriptions go under the current one " +
        "(old deployments are still accepted to spend, close, recover and cancel)",
    );
  }
  if (ccc.hashTypeFrom(deployment.hashType) === "data") {
    throw new SessionPolicyError(
      "the session lock cannot run under hash_type data (CKB-VM version 0): use data1 or data2 (or type)",
    );
  }
  let byKey = verified.get(client);
  if (!byKey) verified.set(client, (byKey = new Map()));
  const key = keyOf(deployment);
  let check = byKey.get(key);
  if (!check) {
    check = checkCode(client, deployment);
    byKey.set(key, check);
    check.catch(() => byKey.delete(key));
  }
  await check;
}

/**
 * Whether `deployment`'s binary parses deadline-length args (88/120/136/168
 * bytes), so a cell that already carries them can be spent at all: not under
 * hash_type `type` (its code can change), and `codeHash` on
 * `DEADLINE_CAPABLE_BINARIES`. Every other binary refuses those lengths with
 * error 10 in every mode, owner mode included: such a cell is frozen. A pure
 * check with no RPC, for reading cells that exist (`findOwnedSessionCells`,
 * `verifySubscription`, `subscriptionStatus`, `findExpiredSessions`); a new
 * cell needs `assertDeadlineCapable` (review L2, 8 Dec).
 */
export function deadlineLengthsParse(deployment: Pick<SessionLockDeployment, "codeHash" | "hashType">): boolean {
  return ccc.hashTypeFrom(deployment.hashType) !== "type" && DEADLINE_CAPABLE_BINARIES.includes(ccc.hexFrom(deployment.codeHash));
}

/**
 * Throws a `SessionPolicyError` (reason "deadline-unsupported") unless new
 * cells with a deadline (88/120/136/168-byte args) may go under `deployment`;
 * returns the `DeadlineCapable` the args builders require
 * (docs/design/deadline-revoke.md, "Deadline-capable binaries").
 *
 * An allowlist, failing closed. Every binary without the return path (the
 * deployed 0xab41…, every legacy one, any other build) refuses those lengths
 * with error 10 before its owner-mode check, so such a cell could never be
 * spent by anyone. So:
 *
 * 1. `hashType` must be `data1` or `data2` (then `codeHash` is the binary's
 *    data hash), and `codeHash` must be on `DEADLINE_CAPABLE_BINARIES`.
 *    `type` is refused: the code a type-id deployment runs can be upgraded
 *    after the cell exists, to a binary without the return path.
 * 2. The cell dep must be live on this network and hold that code, checked on
 *    every call (not cached): one RPC call per opening.
 *
 * Run `assertCurrentDeployment` as well: it refuses legacy deployments.
 */
export async function assertDeadlineCapable(client: ccc.Client, given: SessionLockDeployment): Promise<DeadlineCapable> {
  // Check, and vouch for, one copy: a change to the caller's object during the
  // lookup or afterwards changes neither (review I1, 8 Dec).
  const deployment = frozenDeployment(given);
  const hashType = ccc.hashTypeFrom(deployment.hashType);
  if (hashType !== "data1" && hashType !== "data2") {
    throw new SessionPolicyError(
      `a deadline needs a session lock deployed by data hash (data1 or data2), not ${hashType}: under hash_type type ` +
        "the code can be upgraded to a binary without the return path, which would freeze the session for good",
      "deadline-unsupported",
    );
  }
  const codeHash = ccc.hexFrom(deployment.codeHash);
  if (!DEADLINE_CAPABLE_BINARIES.includes(codeHash)) {
    throw new SessionPolicyError(
      `this deployment of the session lock (${codeHash}) is not a binary with the deadline return path ` +
        "(DEADLINE_CAPABLE_BINARIES): deadline args under it could never be spent, not even by the owner. Open the " +
        "session without a deadline, or under a deployment of a deadline-capable binary",
      "deadline-unsupported",
    );
  }
  await checkCode(client, deployment);
  return markDeadlineCapable(deployment);
}

async function checkCode(client: ccc.Client, d: SessionLockDeployment): Promise<void> {
  const codeHash = ccc.hexFrom(d.codeHash);
  const byType = ccc.hashTypeFrom(d.hashType) === "type";
  const outPoint = ccc.OutPoint.from(d.cellDep.outPoint);
  const where = `${outPoint.txHash}:${Number(outPoint.index)}`;
  const dep = await client.getCellLive(outPoint, true);
  if (!dep) {
    throw new SessionPolicyError(
      `the session lock's cell dep ${where} is not a live cell on this network: a deployment for another ` +
        "network (TESTNET_DEPLOYMENT on mainnet?) or a wrong out point; no funds go under a lock with no code",
    );
  }
  let candidates = [dep];
  if (ccc.depTypeFrom(d.cellDep.depType) === "depGroup") {
    const members = depGroupMembers(dep.outputData);
    if (!members) throw new SessionPolicyError(`the session lock's dep group ${where} does not hold a list of out points`);
    candidates = (await Promise.all(members.map((m) => client.getCellLive(m, true)))).filter((c): c is ccc.Cell => !!c);
  }
  const holds = (c: ccc.Cell) => (byType ? c.cellOutput.type?.hash() === codeHash : ccc.hashCkb(c.outputData) === codeHash);
  if (!candidates.some(holds)) {
    throw new SessionPolicyError(
      `the session lock's cell dep ${where} does not hold code whose ${byType ? "type hash" : "data hash"} is ` +
        `${codeHash}: a typo in codeHash or a wrong out point; no funds go under a lock with no code`,
    );
  }
}

/** A dep group cell's data: a molecule OutPointVec (u32 LE count, then 36-byte out points). */
function depGroupMembers(data: ccc.HexLike): ccc.OutPoint[] | undefined {
  const b = ccc.bytesFrom(data);
  if (b.length < 4) return undefined;
  const n = Number(ccc.numLeFromBytes(b.slice(0, 4)));
  if (b.length !== 4 + 36 * n) return undefined;
  return Array.from({ length: n }, (_, i) => {
    const at = 4 + 36 * i;
    return ccc.OutPoint.from({ txHash: b.slice(at, at + 32), index: ccc.numLeFromBytes(b.slice(at + 32, at + 36)) });
  });
}
