/**
 * Deadline revoke on the real testnet (docs/design/deadline-revoke.md, "Test
 * plan", testnet part; docs/design/deadline-revoke-impl-notes.md, "Needs a
 * human decision" item 1). The consensus half of the return path: ckb-testtool
 * puts any since on an input, only a node checks it against the chain.
 *
 *  0. The deployment is read from the library's TESTNET_DEPLOYMENT. If its code
 *     hash is not in DEADLINE_CAPABLE_BINARIES the script stops: nothing is sent.
 *  1. Open session A with a timestamp deadline D, MINUTES ahead (expiresAt = D,
 *     `deadline: "expiresAt"`, min_interval 24 blocks).
 *  2. Before median_time >= D: revokeExpired answers notYet and sends nothing;
 *     the same return built by hand (buildReturn) is sent anyway and the node
 *     must refuse it as Immature. The node's error is printed.
 *     Then sessions B and C are opened with the same D (one wait for all three).
 *  3. Wait until the chain's median time passes D (polling the tip), then
 *     revokeExpired on A: committed. Checked on chain: every input under A's
 *     lock with since = D, one output, under the owner's lock, holding
 *     inputs - fee, fee <= REVOKE_FEE_CAP. The script says whether it is the
 *     same transaction the node refused in step 2.
 *  4a. Session B: the return and an owner close (closeSession) sent at the same
 *     moment. Which one the node took and which committed is printed; the other
 *     must not commit.
 *  4b. Session C: the return is sent first and left pending. A leaked key then
 *     spends the same session cell (hand-built: spendInSession refuses an
 *     expired session and takes no fee rate) at the same fee rate: the node
 *     must refuse it (RBF). The fee it demands is read from its error, the key
 *     resends at that fee - 1 (refused) and at that fee (accepted, the return
 *     is replaced). The increment over the return's fee is printed. Once the
 *     key's spend commits, the keeper runs revokeExpired again and returns the
 *     change the key left (the rebuild on the next tip).
 *  5. Explorer links and cycles for every transaction; then cleanup: key cells
 *     back to the owner (closeSession), the "attacker" key's 100 CKB back too.
 *
 * Costs: 3 x (250 CKB session + 63 CKB key cell) lent by the funder, all back at
 * the end less fees. The attacker key is derived from the funder's, so a run cut
 * short can be swept back by running again.
 *
 * Usage: FUNDER_KEY=0x... npm run smoke:deadline [-- --minutes=10]
 *        npm run smoke:deadline -- --dry-run      (plan only: no key, no network)
 * MINUTES (or --minutes=) is how far ahead D is, 4 to 60 (default 10): enough
 * for three openings to commit before D. The median time trails real time by
 * about 18 blocks, so step 3 waits a few minutes past D.
 * If the RPC host's IPv6 address does not answer, run with
 * NODE_OPTIONS=--dns-result-order=ipv4first. CKB_RPC_URL picks another node.
 * LOG=1 also writes docs/evidence/<date>-smoke-deadline.log.
 */
import { ccc } from "@ckb-ccc/core";
import {
  closeSession,
  createSession,
  DEADLINE_CAPABLE_BINARIES,
  deadlineState,
  decodeSessionArgs,
  matureCells,
  openSession,
  relativeBlocksSince,
  REVOKE_FEE_CAP,
  revokeExpired,
  SessionBalanceError,
  sessionLockCellDep,
  sessionLockOf,
  sessionSigner,
  TESTNET_DEPLOYMENT as deployment,
  type OnChainBinding,
  type RevokeResult,
  type Session,
} from "../src/index.js";
// Not in the package index: the keeper's one-return builder, used here to send a return before D.
import { buildReturn } from "../src/revoke.js";
import {
  balanceOf,
  CKB,
  classifyRejection,
  committed,
  deriveKey,
  errorText,
  explorer,
  intOption,
  isDryRun,
  poolInfo,
  rbfDemand,
  rpcUrl,
  sleep,
  startLog,
  smokeKeys,
  sweepAll,
} from "./testnet-lib.js";

const BUDGET = 250n * CKB;
const KEY_BUDGET = 63n * CKB;
const MAX = 100n * CKB;
const MIN_INTERVAL = 24n;
const SESSIONS = 3n;
const LENT = SESSIONS * (BUDGET + KEY_BUDGET);

const ckb = (shannons: bigint) => `${ccc.fixedPointToString(shannons)} CKB`;
const capable = () =>
  ccc.hashTypeFrom(deployment.hashType) !== "type" && DEADLINE_CAPABLE_BINARIES.includes(ccc.hexFrom(deployment.codeHash));

interface Opened {
  name: string;
  session: Session;
  binding: OnChainBinding;
  lock: ccc.Script;
}

/** Every transaction the run made or tried, for the summary (step 5). */
const txs: { label: string; hash: ccc.Hex }[] = [];
function note(label: string, hash: ccc.Hex): void {
  txs.push({ label, hash });
  console.log(`  ${label}: ${explorer(hash)}`);
}

function printPlan(minutes: number): void {
  console.log("dry run: nothing is sent, no key is read");
  console.log(`deadline D: ${minutes} minutes after the start, timestamp metric`);
  console.log(`sessions: ${SESSIONS} x (${ckb(BUDGET)} session cell + ${ckb(KEY_BUDGET)} key cell), max_per_tx ${ckb(MAX)}, min_interval ${MIN_INTERVAL} blocks`);
  console.log(`lent by the funder for the run: ${ckb(LENT)}, back at the end less fees`);
  console.log(
    `deployment: ${deployment.codeHash} (${deployment.hashType}), deadline return path: ${capable() ? "yes" : "no (a real run stops here)"}`,
  );
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const minutes = intOption("minutes", "MINUTES", argv, process.env, 10, 4, 60);
  if (isDryRun(argv)) return printPlan(minutes);

  if (!capable()) {
    console.error(
      `TESTNET_DEPLOYMENT (${deployment.codeHash}, ${deployment.hashType}) is not a binary with the deadline return path ` +
        `(DEADLINE_CAPABLE_BINARIES: ${DEADLINE_CAPABLE_BINARIES.join(", ")}). Deploy it and make it TESTNET_DEPLOYMENT first. Nothing was sent.`,
    );
    process.exit(1);
  }
  // FUNDER_KEY, else the smoke funder (.env.smoke, or SMOKE_KEY_FILE from a worktree).
  const key = process.env.FUNDER_KEY ?? smokeKeys().funderKey;

  const logFile = startLog("smoke-deadline");
  const url = rpcUrl();
  const client = new ccc.ClientPublicTestnet({ url });
  const owner = new ccc.SignerCkbPrivateKey(client, key);
  const ownerLock = (await owner.getRecommendedAddressObj()).script;
  const attacker = new ccc.SignerCkbPrivateKey(client, deriveKey(key, "deadline-attacker", 0));
  const attackerLock = (await attacker.getRecommendedAddressObj()).script;

  // Every send, in the order made, with the node's answer: who got there first in a race.
  const sends: { at: number; hash: ccc.Hex; error?: string }[] = [];
  const send = client.sendTransaction.bind(client);
  client.sendTransaction = (async (tx, validator, options) => {
    const hash = ccc.Transaction.from(tx).hash();
    const at = Date.now();
    try {
      const h = await send(tx, validator, options);
      sends.push({ at, hash });
      return h;
    } catch (e) {
      sends.push({ at, hash, error: errorText(e) });
      throw e;
    }
  }) as typeof client.sendTransaction;

  const pool = await poolInfo(url);
  const feeRate = pool.minFeeRate > 1000n ? pool.minFeeRate : 1000n;
  const balance = await balanceOf(client, ownerLock);
  console.log(`node ${url}${pool.version ? ` (${pool.version})` : ""}: min_fee_rate ${pool.minFeeRate}, min_rbf_rate ${pool.minRbfRate}, RBF ${pool.rbf ? "on" : "off"}`);
  console.log(`deployment ${deployment.codeHash} (${deployment.hashType}), cell dep ${deployment.cellDep.outPoint.txHash}:${deployment.cellDep.outPoint.index}`);
  console.log(`owner ${await owner.getRecommendedAddress()}: ${ckb(balance)}; the run lends ${ckb(LENT)}`);
  if (balance < LENT + 50n * CKB) throw new Error(`the funder needs at least ${ckb(LENT + 50n * CKB)}; fund it from the faucet`);
  if (logFile) console.log(`log: ${logFile}`);

  const deadline = new Date(Math.ceil((Date.now() + minutes * 60_000) / 1000) * 1000);
  console.log(`deadline D = ${deadline.toISOString()} (${deadline.getTime() / 1000} s), returns use fee rate ${feeRate}`);

  const sessionCells = async (lock: ccc.Script): Promise<ccc.Cell[]> => {
    const cells: ccc.Cell[] = [];
    for await (const c of client.findCells({ script: lock, scriptType: "lock", scriptSearchMode: "exact", withData: true })) cells.push(c);
    return cells;
  };
  /** The cells under `lock`, once the indexer has them (it can trail the commit). */
  const indexedCells = async (lock: ccc.Script): Promise<ccc.Cell[]> => {
    for (let i = 0; i < 24; i++) {
      const cells = await sessionCells(lock);
      if (cells.length) return cells;
      await sleep(5000);
    }
    throw new Error("no cell indexed under the session lock after 2 minutes");
  };

  const open = async (name: string): Promise<Opened> => {
    if (Date.now() > deadline.getTime() - 60_000) {
      throw new Error(`less than a minute left before D to open session ${name}: run again with a larger --minutes`);
    }
    const session = createSession({ expiresAt: deadline, scope: { maxPerTx: MAX } });
    const { txHash, binding } = await openSession(owner, session, deployment, {
      budget: BUDGET,
      feeBudget: KEY_BUDGET,
      minInterval: MIN_INTERVAL,
      deadline: "expiresAt",
    });
    session.onchain = binding;
    note(`open ${name}`, txHash);
    await committed(client, txHash);
    const lock = await sessionLockOf(session, client, deployment, binding);
    const args = decodeSessionArgs(lock.args);
    if (args?.deadline?.since !== binding.deadline || !args?.deadline?.wellFormed) {
      throw new Error(`session ${name}: the lock's args do not carry the deadline openSession reported`);
    }
    console.log(`  session ${name}: args ${ccc.bytesFrom(lock.args).length} bytes, deadline since 0x${binding.deadline!.toString(16)}`);
    return { name, session, binding, lock };
  };

  /** Checks a committed return on chain: inputs, since, one owner output, fee within the cap. */
  const verifyReturn = async (hash: ccc.Hex, s: Opened, reported?: RevokeResult): Promise<void> => {
    const res = await client.getTransaction(hash);
    if (!res || res.status !== "committed") throw new Error(`return ${hash} is not committed`);
    const tx = res.transaction;
    const ins = await Promise.all(tx.inputs.map((i) => client.getCell(i.previousOutput)));
    let inSum = 0n;
    tx.inputs.forEach((input, i) => {
      const cell = ins[i];
      if (!cell) throw new Error(`return input ${i}: cell not found`);
      if (!cell.cellOutput.lock.eq(s.lock)) throw new Error(`return input ${i} is not under session ${s.name}'s lock`);
      if (input.since !== s.binding.deadline) throw new Error(`return input ${i}: since 0x${input.since.toString(16)}, not D`);
      inSum += cell.cellOutput.capacity;
    });
    if (tx.outputs.length !== 1) throw new Error(`return has ${tx.outputs.length} outputs, not 1`);
    const out = tx.outputs[0];
    if (!out.lock.eq(ownerLock)) throw new Error("return output 0 is not under the owner's lock");
    if (out.type || tx.outputsData[0] !== "0x") throw new Error("return output 0 has a type or data");
    const fee = inSum - out.capacity;
    if (fee < 0n || fee > REVOKE_FEE_CAP) throw new Error(`return fee ${fee} shannons is outside 0..REVOKE_FEE_CAP (${REVOKE_FEE_CAP})`);
    if (reported && "txHash" in reported && reported.txHash === hash && (reported.fee !== fee || reported.returned !== out.capacity)) {
      throw new Error(`revokeExpired reported fee ${reported.fee} / returned ${reported.returned}, chain says ${fee} / ${out.capacity}`);
    }
    console.log(
      `  ✓ ${tx.inputs.length} input(s) under ${s.name}'s lock with since = D; output 0 under the owner's lock: ` +
        `${ckb(out.capacity)} = ${ckb(inSum)} - fee ${fee} shannons (cap ${REVOKE_FEE_CAP}); cycles ${res.cycles ?? "?"}`,
    );
  };

  /** Waits until the chain's median time is at or past D (polling the tip header). */
  const waitForDeadline = async (s: Opened): Promise<void> => {
    let last = 0;
    for (let i = 0; i < 240; i++) {
      const st = await deadlineState(client, s.lock);
      if (!st) throw new Error(`session ${s.name}: no well-formed deadline`);
      if (st.reached) {
        console.log(`  median time ${new Date(Number(st.now) * 1000).toISOString()} >= D at tip ${await client.getTip()}`);
        return;
      }
      if (Date.now() - last > 60_000) {
        last = Date.now();
        console.log(`  median time ${new Date(Number(st.now) * 1000).toISOString()}, ${Number(BigInt(deadline.getTime() / 1000) - st.now)} s before D`);
      }
      await sleep(15_000);
    }
    throw new Error("the median time did not reach D within an hour");
  };

  /** Polls until one of `hashes` commits; returns it, after checking that none of the others did. */
  const firstCommitted = async (hashes: ccc.Hex[]): Promise<ccc.Hex> => {
    for (let i = 0; i < 180; i++) {
      for (const h of hashes) {
        if ((await client.getTransaction(h))?.status === "committed") {
          for (const other of hashes.filter((x) => x !== h)) {
            const st = (await client.getTransaction(other))?.status;
            if (st === "committed") throw new Error(`two conflicting transactions committed: ${h} and ${other}`);
          }
          return h;
        }
      }
      await sleep(5000);
    }
    throw new Error(`none of ${hashes.join(", ")} committed in 15 minutes`);
  };

  /** closeSession, again while the indexer has not caught up; each transaction it sends is noted. */
  const closeWithRetry = async (s: Opened): Promise<void> => {
    for (let i = 0; i < 12; i++) {
      try {
        const r = await closeSession(owner, s.session, deployment, s.binding);
        if (r.sweepTx) note(`close ${s.name}: owner sweep`, r.sweepTx);
        if (r.keyTx) note(`close ${s.name}: key cell back`, r.keyTx);
        if (r.keyError) console.log(`  close ${s.name}: key cell not returned: ${r.keyError}`);
        if (r.nothingFound) console.log(`  close ${s.name}: nothing left`);
        for (const h of [r.sweepTx, r.keyTx]) if (h) await committed(client, h);
        return;
      } catch (e) {
        const retry = (e instanceof SessionBalanceError && e.reason === "not-indexed-yet") || classifyRejection(errorText(e)) !== "other";
        if (!retry || i === 11) throw e;
        console.log(`  close ${s.name}: ${errorText(e)}; again in 10 s`);
        await sleep(10_000);
      }
    }
  };

  // --- 1 -----------------------------------------------------------------------
  console.log(`1. open session A: deadline D, budget ${ckb(BUDGET)}, key cell ${ckb(KEY_BUDGET)}, min_interval ${MIN_INTERVAL}`);
  const A = await open("A");

  // --- 2 -----------------------------------------------------------------------
  console.log("2. a return before median_time >= D");
  const early = await revokeExpired(client, deployment, { lock: A.lock, ownerLock }, { feeRate });
  if (!("notYet" in early)) throw new Error("revokeExpired sent a return before D");
  console.log(`  ✓ revokeExpired: not yet (median time ${new Date(Number(early.notYet.now) * 1000).toISOString()}), nothing sent`);
  const cellsA = await indexedCells(A.lock);
  const argsA = decodeSessionArgs(A.lock.args)!;
  const built = buildReturn(cellsA, argsA, A.lock, ownerLock, deployment, [], argsA.deadline!.since, feeRate);
  const earlyHash = built.tx.hash();
  const earlyCycles = await client.estimateCycles(built.tx).then(
    (c) => String(c),
    (e) => `not estimated (${errorText(e)})`,
  );
  console.log(`  the same return built by hand (fee ${built.fee} shannons), sent anyway: ${earlyHash}`);
  console.log(`  estimate_cycles (scripts only, no since check): ${earlyCycles}`);
  let earlyError: string | undefined;
  try {
    await client.sendTransaction(built.tx);
  } catch (e) {
    earlyError = errorText(e);
  }
  if (earlyError === undefined) throw new Error(`the node ACCEPTED a return before D: ${explorer(earlyHash)} (is D too close? use a larger --minutes)`);
  console.log(`  node: ${earlyError}`);
  if (!/Immature/i.test(earlyError)) throw new Error("the node refused the early return, but not as Immature");
  console.log("  ✓ refused by the node as Immature");

  console.log("   open sessions B and C with the same D, for step 4");
  const B = await open("B");
  const C = await open("C");

  // --- 3 -----------------------------------------------------------------------
  console.log("3. wait until the chain's median time passes D, then revokeExpired on A");
  await waitForDeadline(A);
  let returnA: RevokeResult | undefined;
  let sentA: ccc.Hex | undefined;
  let rate = feeRate;
  for (let attempt = 1; !returnA; attempt++) {
    try {
      returnA = await revokeExpired(client, deployment, { lock: A.lock, ownerLock }, { feeRate: rate, beforeSend: async (tx) => void (sentA = tx.hash()) });
    } catch (e) {
      const text = errorText(e);
      if (attempt >= 10) throw e;
      if (/Immature/i.test(text)) {
        console.log("  node: still Immature (its median and ours differ by a block); again in 15 s");
        await sleep(15_000);
      } else {
        // A node may hold on to the refusal of step 2: a fee rate one higher gives another hash.
        console.log(`  node: ${text}; again at fee rate ${rate + 1n}`);
        rate += 1n;
      }
    }
  }
  if (!("txHash" in returnA)) throw new Error(`revokeExpired on A: ${JSON.stringify(returnA, (_, v) => (typeof v === "bigint" ? String(v) : v))}`);
  console.log(`  same transaction as the one refused in step 2: ${sentA === earlyHash ? "yes" : "no"}`);
  note("return A", returnA.txHash);
  await committed(client, returnA.txHash);
  await verifyReturn(returnA.txHash, A, returnA);
  if (await client.getCellLive(cellsA[0].outPoint, false, true)) throw new Error("A's session cell is still live");
  const backA = await client.getCellLive({ txHash: returnA.txHash, index: 0 }, false, true);
  if (!backA?.cellOutput.lock.eq(ownerLock)) throw new Error("the return's output is not a live cell of the owner");
  console.log(`  ✓ funds back at the owner's lock: ${ckb(backA.cellOutput.capacity)}`);

  // --- 4a ----------------------------------------------------------------------
  console.log("4a. session B: the return and an owner close, sent at the same moment");
  const cellsB = await indexedCells(B.lock);
  const mark = sends.length;
  const [ret, close] = await Promise.allSettled([
    revokeExpired(client, deployment, { lock: B.lock, ownerLock }, { feeRate }),
    closeSession(owner, B.session, deployment, B.binding),
  ]);
  const retHash = ret.status === "fulfilled" && "txHash" in ret.value ? ret.value.txHash : undefined;
  const sweepHash = close.status === "fulfilled" ? close.value.sweepTx : undefined;
  console.log(`  return: ${retHash ?? (ret.status === "rejected" ? `refused: ${errorText(ret.reason)}` : JSON.stringify(ret.value, (_, v) => (typeof v === "bigint" ? String(v) : v)))}`);
  console.log(`  owner close: ${close.status === "fulfilled" ? `sweep ${sweepHash ?? "none"}, key ${close.value.keyTx ?? close.value.keyError ?? "none"}` : `refused: ${errorText(close.reason)}`}`);
  // Every send of the race, in the order made: the first to reach the node wins, the other is refused.
  for (const s of sends.slice(mark)) console.log(`    sent ${new Date(s.at).toISOString()} ${s.hash} ${s.error ? `refused (${classifyRejection(s.error)})` : "accepted"}`);
  if (retHash) note("4a return B", retHash);
  if (sweepHash) note("4a owner sweep B", sweepHash);
  if (close.status === "fulfilled" && close.value.keyTx) note("4a key cell B back", close.value.keyTx);
  const candidates = [retHash, sweepHash].filter((h): h is ccc.Hex => !!h);
  if (!candidates.length) throw new Error("4a: neither the return nor the owner close was taken by the node");
  const winnerB = await firstCommitted(candidates);
  console.log(`  ✓ committed: ${winnerB === retHash ? "the return" : "the owner close"} (${cellsB.length} session cell(s)); the other did not commit`);
  if (winnerB === retHash) await verifyReturn(retHash, B, ret.status === "fulfilled" ? ret.value : undefined);
  if (close.status === "fulfilled" && close.value.keyTx) await committed(client, close.value.keyTx);
  else await closeWithRetry(B); // the key cell (and anything the close left)

  // --- 4b ----------------------------------------------------------------------
  console.log("4b. session C: the return pending, then a leaked key spends the same cell and replaces it by fee (RBF)");
  const cellsC = await indexedCells(C.lock);
  if (cellsC.length !== 1) throw new Error(`session C has ${cellsC.length} cells, expected 1`);
  const cellC = cellsC[0];
  for (let i = 0; !(await matureCells(client, [cellC], MIN_INTERVAL)).length; i++) {
    if (i >= 120) throw new Error(`session C's cell did not get ${MIN_INTERVAL} blocks old in 30 minutes`);
    if (i % 4 === 0) console.log(`  waiting for C's cell to be ${MIN_INTERVAL} blocks old (the key's since)`);
    await sleep(15_000);
  }
  // The key's spend, built before the return is sent so the race is tight. Hand-built:
  // spendInSession refuses an expired session and has no fee-rate option.
  const keySigner = sessionSigner(C.session, client);
  const keyLock = (await keySigner.getRecommendedAddressObj()).script;
  const keyCell = (await indexedCells(keyLock)).reduce((a, b) => (b.cellOutput.capacity > a.cellOutput.capacity ? b : a));
  const spend = ccc.Transaction.from({
    inputs: [
      { previousOutput: cellC.outPoint, since: relativeBlocksSince(MIN_INTERVAL) },
      { previousOutput: keyCell.outPoint },
    ],
    outputs: [
      { lock: attackerLock, capacity: MAX },
      { lock: C.lock, capacity: cellC.cellOutput.capacity - MAX },
      { lock: keyLock, capacity: 0n },
    ],
    outputsData: ["0x", "0x", "0x"],
    cellDeps: [sessionLockCellDep(deployment)],
  });
  await spend.completeFeeChangeToOutput(keySigner, 2, feeRate);
  if (spend.inputs.length !== 2) throw new Error("the key's spend took another input for its fee");
  const keyIn = keyCell.cellOutput.capacity;
  const naturalFee = keyIn - spend.outputs[2].capacity;
  /** The key's spend with exactly `fee` shannons of fee (the key cell's change shrinks); the node's answer. */
  const keySpend = async (fee: bigint): Promise<{ hash: ccc.Hex; size: number; error?: string }> => {
    const t = spend.clone();
    t.outputs[2].capacity = keyIn - fee;
    const signed = await keySigner.signOnlyTransaction(t);
    const size = signed.toBytes().length + 4; // what the node's fee rate is measured on
    try {
      return { hash: await client.sendTransaction(signed), size };
    } catch (e) {
      return { hash: signed.hash(), size, error: errorText(e) };
    }
  };

  const returnC = await revokeExpired(client, deployment, { lock: C.lock, ownerLock }, { feeRate });
  if (!("txHash" in returnC)) throw new Error(`revokeExpired on C: ${JSON.stringify(returnC, (_, v) => (typeof v === "bigint" ? String(v) : v))}`);
  note("4b return C (pending)", returnC.txHash);
  console.log(`  return C sent, fee ${returnC.fee} shannons`);

  const first = await keySpend(naturalFee);
  console.log(`  key spend at the same fee rate (fee ${naturalFee} shannons, ${first.size} bytes): ${first.error ? `refused: ${first.error}` : "ACCEPTED"}`);
  let keyHash: ccc.Hex | undefined;
  let keyFee: bigint | undefined;
  let demanded: bigint | undefined;
  if (!first.error) {
    keyHash = first.hash;
    keyFee = naturalFee;
    console.log("  the key replaced the return at its normal fee");
  } else if (classifyRejection(first.error) !== "rbf") {
    console.log(`  refused, but not by RBF (${classifyRejection(first.error)}): no replacement measured`);
  } else if (!pool.rbf) {
    console.log("  RBF is off on this node: the return stays, no replacement measured");
  } else {
    demanded = rbfDemand(first.error).expected;
    if (demanded !== undefined) {
      console.log(`  the node demands a fee of at least ${demanded} shannons`);
      const under = await keySpend(demanded - 1n);
      console.log(`  key spend at ${demanded - 1n}: ${under.error ? `refused: ${under.error}` : "ACCEPTED"}`);
      if (!under.error) {
        keyHash = under.hash;
        keyFee = demanded - 1n;
        console.log("  ✗ the node took less than it demanded");
      } else {
        const at = await keySpend(demanded);
        console.log(`  key spend at ${demanded}: ${at.error ? `refused: ${at.error}` : "accepted"}`);
        if (!at.error) {
          keyHash = at.hash;
          keyFee = demanded;
        }
      }
    } else {
      // The text names no fee: double it until the node takes it (at most 0.1 CKB).
      for (let fee = naturalFee * 2n; fee <= CKB / 10n && !keyHash; fee *= 2n) {
        const r = await keySpend(fee);
        console.log(`  key spend at ${fee}: ${r.error ? `refused: ${r.error}` : "accepted"}`);
        if (!r.error) {
          keyHash = r.hash;
          keyFee = fee;
        } else if (classifyRejection(r.error) !== "rbf") break;
      }
    }
  }
  if (keyHash) {
    note("4b key spend replacing the return", keyHash);
    console.log(
      `  RBF increment: the key paid ${keyFee} shannons against the return's ${returnC.fee}: +${keyFee! - returnC.fee} ` +
        `(min_rbf_rate ${pool.minRbfRate} x ${first.size} bytes / 1000 = ${(pool.minRbfRate * BigInt(first.size)) / 1000n})`,
    );
  }
  const winnerC = await firstCommitted(keyHash ? [returnC.txHash, keyHash] : [returnC.txHash]);
  console.log(`  ✓ committed: ${winnerC === keyHash ? "the key's spend (the return was replaced)" : "the return"}`);
  if (winnerC === returnC.txHash) await verifyReturn(returnC.txHash, C, returnC);
  else {
    console.log("   the keeper runs again on the next tip: the change the key left goes back");
    let rebuilt: RevokeResult | undefined;
    for (let i = 0; i < 12; i++) {
      try {
        rebuilt = await revokeExpired(client, deployment, { lock: C.lock, ownerLock }, { feeRate });
        if ("txHash" in rebuilt) break;
      } catch (e) {
        console.log(`  ${errorText(e)}`);
      }
      await sleep(10_000);
    }
    if (!rebuilt || !("txHash" in rebuilt)) throw new Error("the keeper's rebuild sent no return");
    note("4b keeper rebuild return C", rebuilt.txHash);
    await committed(client, rebuilt.txHash);
    await verifyReturn(rebuilt.txHash, C, rebuilt);
  }

  // --- cleanup -----------------------------------------------------------------
  console.log("cleanup: key cells back to the owner, the attacker key's cells too");
  await closeWithRetry(A);
  await closeWithRetry(C);
  const swept = await sweepAll(attacker, ownerLock);
  if (swept) {
    note("attacker key back to the owner", swept.hash);
    await committed(client, swept.hash);
  }

  // --- 5 -----------------------------------------------------------------------
  console.log("5. every transaction: status, cycles, explorer");
  console.log(`  refused before D (step 2): ${earlyHash}, estimate_cycles ${earlyCycles}, never on chain`);
  for (const { label, hash } of txs) {
    const r = await client.getTransaction(hash);
    console.log(`  ${label.padEnd(36)} ${(r?.status ?? "unknown").padEnd(9)} cycles ${String(r?.cycles ?? "-").padEnd(8)} ${explorer(hash)}`);
  }
  console.log(`done: D refused before the median passed it, accepted after; 4a won by ${winnerB === retHash ? "the return" : "the owner close"}; 4b won by ${winnerC === keyHash ? "the key (RBF)" : "the return"}.`);
}

main().then(
  () => process.exit(0),
  (e) => {
    console.error(e);
    process.exit(1);
  },
);
