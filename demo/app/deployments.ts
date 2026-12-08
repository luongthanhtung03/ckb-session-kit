/**
 * Which session lock deployment a cell lives under. Shared by the pages and the
 * API routes, so no "use client" here (shared.tsx has it).
 *
 * New sessions and subscriptions open only under `deployment` (the library
 * refuses legacy ones there). Everything that reads, spends, charges, closes or
 * cancels cells that exist also looks under `TESTNET_LEGACY_DEPLOYMENTS`: a
 * session or subscription opened before a redeploy (8 Dec: 0xab41… → 0x9007…)
 * stays under the lock it was opened with.
 */
import { ccc } from "@ckb-ccc/core";
import {
  findSessionCells,
  findSubscriptionCells,
  sessionLockOf,
  subscriptionLock,
  TESTNET_LEGACY_DEPLOYMENTS,
  type Session,
  type SessionLockDeployment,
  type Subscription,
} from "ckb-session-kit";
import deploymentJson from "../../deployment/testnet.json";

/** The current deployment: the only one new cells go under. */
export const deployment = deploymentJson as SessionLockDeployment;
/** The current deployment first, then the older ones, newest first. */
export const everyDeployment: SessionLockDeployment[] = [deployment, ...TESTNET_LEGACY_DEPLOYMENTS];

/**
 * The deployment whose lock `lockOf` gives for an output of transaction `txHash`,
 * or undefined when the transaction cannot be found or has none of them.
 */
async function createdUnder(
  client: ccc.Client,
  txHash: ccc.HexLike,
  lockOf: (d: SessionLockDeployment) => Promise<ccc.Script> | ccc.Script,
): Promise<SessionLockDeployment | undefined> {
  // The node's answer, not CCC's cache (as the library reads creating transactions).
  const tx = (await client.getTransactionNoCache(txHash).catch(() => undefined))?.transaction;
  if (!tx) return undefined;
  for (const d of everyDeployment) {
    // A deployment this binding cannot have a lock under (a deadline under a
    // binary without the return path) is not the one.
    const lock = await Promise.resolve()
      .then(() => lockOf(d))
      .catch(() => undefined);
    if (lock && tx.outputs.some((o) => o.lock.eq(lock))) return d;
  }
  return undefined;
}

/** Found once per session key: a session's lock never changes. */
const bySession = new Map<string, Promise<SessionLockDeployment | undefined>>();

/**
 * The deployment a funded session was opened under: the one whose lock its
 * opening transaction (`binding.openTx`) created a cell under, else the one
 * holding its cells. The current deployment when neither tells (nothing is
 * left to spend then); that answer is not remembered, so the next call looks again.
 */
export async function sessionDeployment(session: Session, client: ccc.Client): Promise<SessionLockDeployment> {
  const binding = session.onchain;
  if (!binding) return deployment;
  const key = session.publicKey;
  let found = bySession.get(key);
  if (!found) {
    found = (async () => {
      if (binding.openTx) {
        const d = await createdUnder(client, binding.openTx, (d) => sessionLockOf(session, client, d, binding));
        if (d) return d;
      }
      for (const d of everyDeployment) {
        const cells = await findSessionCells(session, client, d, binding).catch(() => undefined);
        if (cells?.sessionCells.length) return d;
      }
      return undefined;
    })();
    bySession.set(key, found);
  }
  const d = await found.catch(() => undefined);
  if (!d) bySession.delete(key);
  return d ?? deployment;
}

/**
 * The deployment a subscription's opening `openTx` paid into, else the current
 * one. Lets a server check an opening made under a legacy lock.
 */
export async function subscriptionOpenedUnder(
  client: ccc.Client,
  sub: Subscription,
  openTx: ccc.HexLike,
): Promise<SessionLockDeployment> {
  return (await createdUnder(client, openTx, (d) => subscriptionLock(d, sub))) ?? deployment;
}

/**
 * The first deployment, current first, with cells under `sub`'s lock, and what
 * it holds; the current one (and its empty result) when none has any. Throws
 * what `findSubscriptionCells` throws (too many cells, chain unreachable).
 */
export async function subscriptionCells(
  client: ccc.Client,
  sub: Subscription,
): Promise<{ deployment: SessionLockDeployment; found: Awaited<ReturnType<typeof findSubscriptionCells>> }> {
  let first: Awaited<ReturnType<typeof findSubscriptionCells>> | undefined;
  for (const d of everyDeployment) {
    const found = await findSubscriptionCells(client, d, sub);
    if (found.cells.length) return { deployment: d, found };
    first ??= found;
  }
  return { deployment, found: first! };
}
