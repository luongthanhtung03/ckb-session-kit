/**
 * Testnet check of examples/keeper.ts: the keeper, run as written, returns
 * expired deadline sessions it was never told about.
 *
 *  1. Open two sessions with the same deadline D a few minutes ahead (the
 *     funder is the owner; the keeper holds no key and gets no session data).
 *  2. Run the keeper's `keepOnce` on every new tip, with no owner filter (it
 *     pages the whole deployment, as a public keeper would), until neither
 *     session has a live cell. Before D it must send nothing.
 *  3. Check each return on chain: inputs under the session's lock with
 *     since = D, one output under the owner's lock, fee within REVOKE_FEE_CAP.
 *  4. Return the key cells (closeSession).
 *
 * Costs: 2 x (200 CKB session + 63 CKB key cell) lent by the funder, back at
 * the end less fees.
 *
 * Usage: [FUNDER_KEY=0x...] npm run smoke:keeper [-- --minutes=6]
 * Without FUNDER_KEY the smoke funder is used (.env.smoke, or SMOKE_KEY_FILE).
 * NODE_OPTIONS=--dns-result-order=ipv4first if the RPC host's IPv6 does not answer.
 * LOG=1 also writes docs/evidence/<date>-smoke-keeper.log.
 */
import { ccc } from "@ckb-ccc/core";
import {
  closeSession,
  createSession,
  DEADLINE_CAPABLE_BINARIES,
  openSession,
  REVOKE_FEE_CAP,
  sessionLockOf,
  TESTNET_DEPLOYMENT as deployment,
  type OnChainBinding,
  type Session,
} from "ckb-session-kit";
import { keepOnce, newTips } from "../examples/keeper.js";
import { balanceOf, CKB, committed, explorer, intOption, isDryRun, rpcUrl, sleep, smokeKeys, startLog } from "./testnet-lib.js";

const BUDGET = 200n * CKB;
const KEY_BUDGET = 63n * CKB;
const SESSIONS = 2;
const LENT = BigInt(SESSIONS) * (BUDGET + KEY_BUDGET);
const ckb = (s: bigint) => `${ccc.fixedPointToString(s)} CKB`;

interface Opened {
  name: string;
  session: Session;
  binding: OnChainBinding;
  lock: ccc.Script;
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const minutes = intOption("minutes", "MINUTES", argv, process.env, 6, 4, 60);
  if (isDryRun(argv)) {
    console.log(`dry run: nothing is sent, no key is read\ndeadline D: ${minutes} minutes after the start`);
    console.log(`sessions: ${SESSIONS} x (${ckb(BUDGET)} + ${ckb(KEY_BUDGET)} key cell); lent ${ckb(LENT)}`);
    console.log(`deployment: ${deployment.codeHash}, deadline return path: ${DEADLINE_CAPABLE_BINARIES.includes(ccc.hexFrom(deployment.codeHash)) ? "yes" : "no"}`);
    return;
  }
  if (!DEADLINE_CAPABLE_BINARIES.includes(ccc.hexFrom(deployment.codeHash))) {
    console.error(`TESTNET_DEPLOYMENT ${deployment.codeHash} has no deadline return path. Nothing was sent.`);
    process.exit(1);
  }
  const key = process.env.FUNDER_KEY ?? smokeKeys().funderKey;
  const logFile = startLog("smoke-keeper");
  const client = new ccc.ClientPublicTestnet({ url: rpcUrl() });
  const owner = new ccc.SignerCkbPrivateKey(client, key);
  const ownerLock = (await owner.getRecommendedAddressObj()).script;
  const balance = await balanceOf(client, ownerLock);
  console.log(`deployment ${deployment.codeHash}; owner ${await owner.getRecommendedAddress()}: ${ckb(balance)}`);
  if (balance < LENT + 50n * CKB) throw new Error(`the funder needs at least ${ckb(LENT + 50n * CKB)}`);
  if (logFile) console.log(`log: ${logFile}`);

  const deadline = new Date(Math.ceil((Date.now() + minutes * 60_000) / 1000) * 1000);
  console.log(`1. open ${SESSIONS} sessions, deadline D = ${deadline.toISOString()}`);
  const opened: Opened[] = [];
  for (const name of ["K1", "K2"]) {
    const session = createSession({ expiresAt: deadline, scope: { maxPerTx: 100n * CKB } });
    const { txHash, binding } = await openSession(owner, session, deployment, {
      budget: BUDGET,
      feeBudget: KEY_BUDGET,
      minInterval: 24n,
      deadline: "expiresAt",
    });
    session.onchain = binding;
    console.log(`  open ${name}: ${explorer(txHash)}`);
    await committed(client, txHash);
    opened.push({ name, session, binding, lock: await sessionLockOf(session, client, deployment, binding) });
  }

  const live = async (lock: ccc.Script) => {
    let n = 0;
    for await (const _ of client.findCells({ script: lock, scriptType: "lock", scriptSearchMode: "exact" })) n++;
    return n;
  };

  console.log("2. keeper (no owner filter) on every new tip");
  const sent: ccc.Hex[] = [];
  const stop = new AbortController();
  const started = Date.now();
  for await (const tip of newTips(client, { signal: stop.signal })) {
    const hashes = await keepOnce(client, deployment, undefined, (l) => console.log(`  [${tip}] ${l}`));
    if (hashes.length && Date.now() < deadline.getTime()) throw new Error("the keeper sent a return before D");
    sent.push(...hashes);
    const left = await Promise.all(opened.map((s) => live(s.lock)));
    if (left.every((n) => n === 0) && sent.length) {
      console.log(`  block ${tip}: both sessions returned, ${Math.round((Date.now() - deadline.getTime()) / 1000)} s after D`);
      stop.abort();
      break;
    }
    if (Date.now() - started > (minutes + 20) * 60_000) throw new Error("the keeper did not return the sessions within 20 minutes of D");
  }

  console.log("3. check each return on chain");
  for (const hash of sent) {
    await committed(client, hash);
    const res = await client.getTransaction(hash);
    const tx = res!.transaction;
    const ins = await Promise.all(tx.inputs.map((i) => client.getCell(i.previousOutput)));
    const s = opened.find((o) => ins[0]?.cellOutput.lock.eq(o.lock));
    if (!s) {
      console.log(`  ${explorer(hash)}: a return of a session not opened by this run (another owner's), skipped`);
      continue;
    }
    let inSum = 0n;
    tx.inputs.forEach((input, i) => {
      if (!ins[i]?.cellOutput.lock.eq(s.lock)) throw new Error(`${hash} input ${i} is not under ${s.name}'s lock`);
      if (input.since !== s.binding.deadline) throw new Error(`${hash} input ${i}: since is not D`);
      inSum += ins[i]!.cellOutput.capacity;
    });
    if (tx.outputs.length !== 1 || !tx.outputs[0].lock.eq(ownerLock) || tx.outputs[0].type || tx.outputsData[0] !== "0x") {
      throw new Error(`${hash}: not one plain output under the owner's lock`);
    }
    const fee = inSum - tx.outputs[0].capacity;
    if (fee < 0n || fee > REVOKE_FEE_CAP) throw new Error(`${hash}: fee ${fee} outside 0..${REVOKE_FEE_CAP}`);
    console.log(`  ✓ ${s.name}: ${ckb(tx.outputs[0].capacity)} to the owner, fee ${fee} shannons, cycles ${res!.cycles ?? "?"} ${explorer(hash)}`);
  }

  console.log("4. key cells back to the owner");
  for (const s of opened) {
    for (let i = 0; ; i++) {
      try {
        const r = await closeSession(owner, s.session, deployment, s.binding);
        for (const h of [r.sweepTx, r.keyTx].filter((h): h is ccc.Hex => !!h)) {
          console.log(`  close ${s.name}: ${explorer(h)}`);
          await committed(client, h);
        }
        break;
      } catch (e) {
        if (i >= 11) throw e;
        await sleep(10_000);
      }
    }
  }
  console.log(`done: the keeper returned ${opened.length} sessions it found on its own; ${sent.length} return(s) sent`);
}

main().then(
  () => process.exit(0),
  (e) => {
    console.error(e);
    process.exit(1);
  },
);
