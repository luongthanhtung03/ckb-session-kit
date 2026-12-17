/**
 * A subscription with a deadline on the real testnet (Unreleased:
 * `openSubscription`'s `deadline` option). The deployed session lock, unchanged:
 * TESTNET_DEPLOYMENT (0x9007…) already reads a deadline in a subscription's args.
 *
 *  0. The deployment is read from the library's TESTNET_DEPLOYMENT. If its code
 *     hash is not in DEADLINE_CAPABLE_BINARIES the script stops: nothing is sent.
 *     Subscriptions an earlier run left past their deadline are returned first.
 *  1. open    — the subscriber (the smoke funder) pays the first period and funds
 *               one cell: price 10 CKB, period 24 blocks (DEADLINE_MIN_INTERVAL),
 *               a block deadline BLOCKS above the tip, bound to an account.
 *               The cell's args are 120 bytes and carry the deadline.
 *     verify  — the creator's check (verifySubscription) reports the deadline.
 *  2. charge  — a period later, the charger key (the smoke creator) takes one
 *               price, before the deadline; the change keeps the 120-byte lock.
 *  3. early   — before the deadline revokeExpired answers notYet; the same return
 *               built by hand is sent anyway and the node refuses it (Immature).
 *  4. return  — once the tip passes the deadline, the keeper's search
 *               (findExpiredSessions, without the owner's lock) lists it and finds
 *               the subscriber's lock from the opening (the live cell was made by
 *               the charge), and revokeExpired sends everything back to the
 *               subscriber, no signature. Checked on chain: since = D on every
 *               input, one output under the subscriber's lock, fee within the cap.
 *     status  — subscriptionStatus: returned, not active.
 *
 * Costs: the first price and one charge (20 CKB to the creator's anyone-can-pay
 * cell, which stay there) plus fees; the 181 CKB budget comes back less the
 * charge. About 70 blocks (12-15 minutes).
 *
 * Usage: npm run smoke:subscription-deadline [-- --blocks=50]
 *        npm run smoke:subscription-deadline -- --dry-run   (plan only: no key, no network)
 * Keys: FUNDER_KEY and CREATOR_KEY, else .env.smoke (SMOKE_KEY_FILE from a worktree).
 * BLOCKS (or --blocks=) is how far above the tip D is at the start, 40 to 500
 * (default 50): the opening, a full period and the charge must commit before it.
 * LOG=1 also writes docs/evidence/<date>-smoke-subscription-deadline.log.
 */
import { ccc } from "@ckb-ccc/core";
import {
  chargeSubscription,
  DEADLINE_CAPABLE_BINARIES,
  DEADLINE_MIN_INTERVAL,
  decodeSessionArgs,
  findExpiredSessions,
  findSubscriptionCells,
  openSubscription,
  REVOKE_FEE_CAP,
  revokeExpired,
  subscriptionStatus,
  TESTNET_DEPLOYMENT as deployment,
  verifySubscription,
  type RevokeResult,
} from "../src/index.js";
// Not in the package index: the keeper's one-return builder, used here to send a return before D.
import { buildReturn } from "../src/revoke.js";
import {
  balanceOf,
  CKB,
  committed as committedOnce,
  errorText,
  explorer,
  fund,
  intOption,
  isDryRun,
  rpcUrl,
  sleep,
  smokeKeys,
  startLog,
  waitBlocks as waitBlocksOnce,
} from "./testnet-lib.js";

const PRICE = 10n * CKB;
const PERIOD = DEADLINE_MIN_INTERVAL;
/** The 120-byte cell's own 161 CKB plus two prices. */
const BUDGET = 181n * CKB;
const ACCOUNT = "smoke-subscription-deadline";

const ckb = (shannons: bigint) => `${ccc.fixedPointToString(shannons)} CKB`;
const capable = () =>
  ccc.hashTypeFrom(deployment.hashType) !== "type" && DEADLINE_CAPABLE_BINARIES.includes(ccc.hexFrom(deployment.codeHash));

/**
 * `fn` again after a network error, up to 10 times: the public node's TLS
 * connect timed out now and then during the waits (17 Dec), which says nothing
 * about the subscription.
 */
async function patiently<T>(what: string, fn: () => Promise<T>): Promise<T> {
  for (let i = 1; ; i++) {
    try {
      return await fn();
    } catch (e) {
      const text = errorText(e);
      if (i >= 10 || !/fetch failed|timeout|ECONNRESET|socket|Connection closed/i.test(text)) throw e;
      console.log(`  ${what}: ${text}; again in 10 s`);
      await sleep(10_000);
    }
  }
}
const committed = (client: ccc.Client, hash: ccc.Hex) => patiently("waiting for the commit", () => committedOnce(client, hash));
const waitBlocks = (...a: Parameters<typeof waitBlocksOnce>) => patiently("waiting for the period", () => waitBlocksOnce(...a));

const txs: { label: string; hash: ccc.Hex }[] = [];
function note(label: string, hash: ccc.Hex): void {
  txs.push({ label, hash });
  console.log(`  ${label}: ${explorer(hash)}`);
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const blocks = BigInt(intOption("blocks", "BLOCKS", argv, process.env, 50, 40, 500));
  if (isDryRun(argv)) {
    console.log("dry run: nothing is sent, no key is read");
    console.log(`subscription: price ${ckb(PRICE)}, period ${PERIOD} blocks, budget ${ckb(BUDGET)}, block deadline ${blocks} blocks above the tip`);
    console.log(`deployment: ${deployment.codeHash} (${deployment.hashType}), deadline return path: ${capable() ? "yes" : "no (a real run stops here)"}`);
    return;
  }
  if (!capable()) {
    console.error(`TESTNET_DEPLOYMENT (${deployment.codeHash}) is not a binary with the deadline return path. Nothing was sent.`);
    process.exit(1);
  }
  const { funderKey, creatorKey } = smokeKeys();
  const logFile = startLog("smoke-subscription-deadline");
  // Over HTTP only: the default WebSocket connection has hung mid-run (26 Oct), and
  // CCC falls back to it after an HTTP error unless told not to (17 Dec).
  const url = rpcUrl();
  const client = new ccc.ClientPublicTestnet({ url, fallbacks: [url] });
  const subscriber = new ccc.SignerCkbPrivateKey(client, funderKey);
  const charger = new ccc.SignerCkbPrivateKey(client, creatorKey);
  const subscriberLock = (await subscriber.getRecommendedAddressObj()).script;
  const chargerAddr = await charger.getRecommendedAddressObj();
  const acp = await ccc.Address.fromKnownScript(client, ccc.KnownScript.AnyoneCanPay, chargerAddr.script.args);
  if (logFile) console.log(`log: ${logFile}`);
  console.log(`deployment ${deployment.codeHash} (${deployment.hashType})`);
  console.log(`subscriber ${await subscriber.getRecommendedAddress()}: ${ckb(await balanceOf(client, subscriberLock))}`);
  console.log(`charger    ${chargerAddr.toString()}\npayout     ${acp.toString()}`);

  if ((await balanceOf(client, acp.script)) === 0n) await fund(subscriber, acp.script, 61n * CKB, "the creator's anyone-can-pay cell (61 CKB)");
  if ((await balanceOf(client, chargerAddr.script)) < 70n * CKB) await fund(subscriber, chargerAddr.script, 100n * CKB, "a 100 CKB cell for the charger's fees");

  // --- 0 -----------------------------------------------------------------------
  for (const s of await findExpiredSessions(client, deployment, { ownerLock: subscriberLock })) {
    const r = await revokeExpired(client, deployment, { lock: s.lock, ownerLock: subscriberLock });
    if ("txHash" in r) {
      console.log("setup: return what an earlier run left past its deadline");
      note("setup return", r.txHash);
      await committed(client, r.txHash);
    }
  }

  // --- 1 -----------------------------------------------------------------------
  const tip = await client.getTip();
  const D = tip + blocks;
  console.log(`1. open: price ${ckb(PRICE)}, period ${PERIOD} blocks, budget ${ckb(BUDGET)}, deadline block ${D} (tip ${tip})`);
  const { txHash: openTx, subscription: sub } = await openSubscription(subscriber, deployment, {
    charger: chargerAddr.toString(),
    payTo: acp.toString(),
    price: PRICE,
    periodBlocks: PERIOD,
    budget: BUDGET,
    deadline: { block: D },
    account: ACCOUNT,
  });
  note("open", openTx);
  const openedAt = await committed(client, openTx);
  const { lock } = await findSubscriptionCells(client, deployment, sub);
  const args = decodeSessionArgs(lock.args);
  if (ccc.bytesFrom(lock.args).length !== 120 || args?.deadline?.since !== D || sub.deadline !== D) {
    throw new Error("the subscription's args do not carry the deadline openSubscription reported");
  }
  console.log(`  ✓ committed in block ${openedAt}; args 120 bytes, deadline block ${D}`);
  const terms = { charger: chargerAddr.toString(), payTo: acp.toString(), price: PRICE, periodBlocks: PERIOD };
  const check = await verifySubscription(client, deployment, { txHash: openTx, index: 0 }, { ...terms, account: ACCOUNT });
  if (!check.ok) throw new Error(`creator's check refused: ${check.reason}`);
  if (!check.deadline?.endsAt || !("block" in check.deadline.endsAt) || check.deadline.endsAt.block !== D) throw new Error("the check does not report the deadline");
  console.log(`  ✓ verify: paid through block ${check.paidThroughBlock}, ${check.chargesLeft} charges left, ends at block ${check.deadline.endsAt.block}`);

  // --- 2 -----------------------------------------------------------------------
  console.log(`2. charge: a period (${PERIOD} blocks) after the opening, before the deadline`);
  await waitBlocks(client, deployment, sub, 0n);
  const charge = await chargeSubscription(charger, deployment, sub, { payTo: acp.toString(), topUp: true });
  note("charge", charge);
  const chargedAt = await committed(client, charge);
  if (chargedAt >= D) throw new Error(`the charge committed at block ${chargedAt}, not before the deadline ${D}: run with more --blocks`);
  const after = await findSubscriptionCells(client, deployment, sub);
  console.log(`  ✓ committed in block ${chargedAt} (< D ${D}); ${after.cells.length} cell(s) left under the same 120-byte lock: ${ckb(after.balance)}`);

  // --- 3 -----------------------------------------------------------------------
  console.log("3. a return before the deadline");
  const early = await revokeExpired(client, deployment, { lock, ownerLock: subscriberLock });
  if (!("notYet" in early)) throw new Error("revokeExpired sent a return before D");
  console.log(`  ✓ revokeExpired: not yet (next block ${early.notYet.now}), nothing sent`);
  const built = buildReturn(after.cells, args!, lock, subscriberLock, deployment, [], D, 1000n);
  let earlyError: string | undefined;
  try {
    await client.sendTransaction(built.tx);
  } catch (e) {
    earlyError = errorText(e);
  }
  if (earlyError === undefined) throw new Error(`the node ACCEPTED a return before D: ${explorer(built.tx.hash())}`);
  if (!/Immature/i.test(earlyError)) throw new Error(`the node refused the early return, but not as Immature: ${earlyError}`);
  console.log(`  ✓ the same return built by hand (${built.tx.hash()}) refused by the node as Immature`);

  // --- 4 -----------------------------------------------------------------------
  console.log(`4. wait for block ${D}, then the keeper`);
  for (let i = 0, last = -1n; ; i++) {
    // A node hiccup while waiting is not a failure of the run.
    const now = await client.getTip().catch((e) => (console.log(`  tip: ${errorText(e)}; again`), -1n));
    if (now < 0n) {
      await sleep(10_000);
      continue;
    }
    if (now + 1n >= D) break;
    if (i > 720) throw new Error("the tip did not reach the deadline in an hour");
    if (now / 10n !== last) {
      last = now / 10n;
      console.log(`  tip ${now}, ${D - now - 1n} blocks to go`);
    }
    await sleep(5000);
  }
  // The keeper's search: every expired session under the deployment, no owner given.
  let found: Awaited<ReturnType<typeof findExpiredSessions>>[number] | undefined;
  for (let i = 0; i < 24 && !found; i++) {
    found = (
      await findExpiredSessions(client, deployment).catch((e) => (console.log(`  findExpiredSessions: ${errorText(e)}; again`), []))
    ).find((s) => s.lock.eq(lock));
    if (!found) await sleep(5000);
  }
  if (!found) throw new Error("findExpiredSessions does not list the subscription");
  if (!found.ownerLock?.eq(subscriberLock)) throw new Error("the keeper did not find the subscriber's lock");
  console.log(`  ✓ findExpiredSessions (no owner given): listed, ${found.cells.length} cell(s), the subscriber's lock found from the opening`);
  let r: RevokeResult | undefined;
  for (let attempt = 1; !r || !("txHash" in r); attempt++) {
    try {
      r = await revokeExpired(client, deployment, { lock: found.lock, ownerLock: found.ownerLock });
    } catch (e) {
      if (attempt >= 10) throw e;
      console.log(`  node: ${errorText(e)}; again in 10 s`);
    }
    if (!r || !("txHash" in r)) await sleep(10_000);
  }
  note("return", r.txHash);
  await committed(client, r.txHash);
  const res = await client.getTransaction(r.txHash);
  const tx = res!.transaction;
  const ins = await Promise.all(tx.inputs.map((i) => client.getCell(i.previousOutput)));
  const inSum = ins.reduce((s, c) => s + (c?.cellOutput.capacity ?? 0n), 0n);
  if (!ins.every((c) => c?.cellOutput.lock.eq(lock)) || !tx.inputs.every((i) => i.since === D)) throw new Error("a return input is not the subscription's, or not since = D");
  if (tx.outputs.length !== 1 || !tx.outputs[0].lock.eq(subscriberLock)) throw new Error("the return's output is not one cell of the subscriber");
  const fee = inSum - tx.outputs[0].capacity;
  if (fee < 0n || fee > REVOKE_FEE_CAP) throw new Error(`fee ${fee} outside the cap`);
  console.log(`  ✓ ${tx.inputs.length} input(s) with since = D, one output to the subscriber: ${ckb(tx.outputs[0].capacity)} (fee ${fee} shannons, cap ${REVOKE_FEE_CAP}); cycles ${res!.cycles ?? "?"}`);
  if ((await findSubscriptionCells(client, deployment, sub)).cells.length) throw new Error("cells left after the return");

  const status = await subscriptionStatus(client, deployment, sub, { openTx, account: ACCOUNT });
  if (!status.ok) throw new Error(`status: ${status.reason}`);
  if (!status.status.returned || status.status.active) throw new Error(`status after the return: ${JSON.stringify(status.status, (_, v) => (typeof v === "bigint" ? String(v) : v))}`);
  console.log(`  ✓ subscriptionStatus: returned, not active (tip ${status.status.tip})`);

  console.log("5. every transaction");
  for (const { label, hash } of txs) {
    const t = await client.getTransaction(hash);
    console.log(`  ${label.padEnd(14)} ${(t?.status ?? "unknown").padEnd(9)} block ${String(t?.blockNumber ?? "-").padEnd(9)} cycles ${String(t?.cycles ?? "-").padEnd(8)} ${explorer(hash)}`);
  }
  console.log("done: opened with a deadline, charged before it, a return refused before it, returned by anyone after it");
}

main().then(
  () => process.exit(0),
  (e) => {
    console.error(e);
    process.exit(1);
  },
);
