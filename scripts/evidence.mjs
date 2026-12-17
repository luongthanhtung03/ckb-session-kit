// Re-checks the security evidence in docs/evidence/*.log against public testnet.
// Read-only: get_transaction, get_header and get_live_cell, nothing is sent.
//
// For each log it prints every step, each rejection the network gave (a session
// lock error code, a since the node found immature, an RBF refusal), and for
// each transaction hash: committed or not, the block, and which session-lock
// deployment the transaction ran (a cell dep, input or output under that code
// hash). Then, for every committed transaction in return mode (deadline-length
// args, no owner and no key input), it re-checks the return rules R1-R5 of
// contracts/session-lock/src/main.rs from the chain's own data, and compares
// every cycle count a log line claims with the node's.
//
// Exits 1 if a hash is not committed (unless the log says it lost a race: a
// "sent" row of a step-5 table), if a log not named legacy-* has a transaction
// that does not run the deployment that was newest at its block, if a deployment's
// code cell is not live with its code hash, if a return breaks R1-R5, or if a
// cycle count differs from the node's.
//
// Usage: npm run evidence            (CKB_RPC=... to use another testnet node)
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { ccc } from "@ckb-ccc/core";

const RPC = process.env.CKB_RPC ?? "https://testnet.ckb.dev/rpc";
const DIR = "docs/evidence";
const current = JSON.parse(readFileSync("deployment/testnet.json", "utf8"));

// The legacy deployments and the binaries with the return path, read from
// src/lock.ts so this list cannot drift from the library's.
const lockTs = readFileSync("src/lock.ts", "utf8");
const block = (name) => lockTs.slice(lockTs.indexOf(`export const ${name}`)).split("\n];")[0].split("]);")[0];
const legacy = [...block("TESTNET_LEGACY_DEPLOYMENTS").matchAll(/codeHash: "(0x[0-9a-f]{64})"[\s\S]*?txHash: "(0x[0-9a-f]{64})"/g)].map(
  (m) => ({ codeHash: m[1], depTx: m[2] }),
);
const CAPABLE = new Set([...block("DEADLINE_CAPABLE_BINARIES").matchAll(/"(0x[0-9a-f]{64})"/g)].map((m) => m[1]));
const REVOKE_FEE_CAP = BigInt(lockTs.match(/export const REVOKE_FEE_CAP = ([\d_]+)n/)[1].replace(/_/g, ""));
if (!legacy.length || !CAPABLE.size) throw new Error("src/lock.ts: could not read the legacy deployments or DEADLINE_CAPABLE_BINARIES");
const DEPLOYMENTS = [{ codeHash: current.codeHash, depTx: current.cellDep.outPoint.txHash, current: true }, ...legacy];

let id = 0;
async function rpc(method, params) {
  let res;
  for (let attempt = 1; ; attempt++) {
    try {
      res = await fetch(RPC, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: ++id, jsonrpc: "2.0", method, params }),
        signal: AbortSignal.timeout(30_000), // a hung connection is retried, not waited on forever
      });
      break;
    } catch (e) {
      if (attempt === 3) throw e; // public nodes drop a connection now and then
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
  const body = await res.json();
  if (body.error) throw new Error(`${method}: ${JSON.stringify(body.error)}`);
  return body.result;
}
const txs = new Map();
const getTx = async (h) => {
  if (!txs.has(h)) txs.set(h, await rpc("get_transaction", [h]));
  return txs.get(h);
};
const headers = new Map();
const getHeader = async (h) => {
  if (!headers.has(h)) headers.set(h, await rpc("get_header", [h]));
  return headers.get(h);
};
const day = (ms) => new Date(ms).toISOString().slice(0, 10);
const fmt = (n) => n.toLocaleString("en-US");

let failed = false;

// Every deployment: its code cell live and holding its code, and the block it
// was deployed in (a transaction is expected to run the newest one at its block).
console.log("deployments (newest first; src/lock.ts, deployment/testnet.json):");
for (const d of DEPLOYMENTS) {
  const dep = await rpc("get_live_cell", [{ tx_hash: d.depTx, index: "0x0" }, true]);
  const ok = dep.status === "live" && dep.cell.data.hash === d.codeHash;
  if (!ok) failed = true;
  const r = await getTx(d.depTx);
  d.block = Number(r.tx_status.block_number);
  const header = await getHeader(r.tx_status.block_hash);
  d.name = `${day(Number(header.timestamp))}${d.current ? " (current)" : ""}`;
  d.bytes = (dep.cell?.data?.content?.length - 2) / 2;
  d.capable = CAPABLE.has(d.codeHash);
  console.log(
    `  ${d.name.padEnd(23)} ${d.codeHash}  block ${d.block}  ${dep.status}, ${d.bytes} bytes, data hash ${ok ? "matches" : "MISMATCH"}` +
      `${d.capable ? ", return path" : ""}`,
  );
}
console.log();
DEPLOYMENTS.sort((a, b) => b.block - a.block);
const expectedAt = (blockNumber) => DEPLOYMENTS.find((d) => d.block <= blockNumber);

/** Which deployments a transaction runs: by cell dep, input lock or output lock. */
async function deploymentsOf(tx) {
  const found = new Set();
  const byCode = (code) => DEPLOYMENTS.find((d) => d.codeHash === code)?.name;
  for (const d of tx.cell_deps) {
    const n = DEPLOYMENTS.find((x) => x.depTx === d.out_point.tx_hash)?.name;
    if (n) found.add(n);
  }
  for (const o of tx.outputs) if (byCode(o.lock.code_hash)) found.add(byCode(o.lock.code_hash));
  for (const { cell } of await inputsOf(tx)) if (cell && byCode(cell.lock.code_hash)) found.add(byCode(cell.lock.code_hash));
  return [...found];
}

/** Each input with the cell it spends (output and data). */
async function inputsOf(tx) {
  const out = [];
  for (const i of tx.inputs) {
    const prev = (await getTx(i.previous_output.tx_hash))?.transaction;
    const index = Number(i.previous_output.index);
    out.push({ input: i, cell: prev?.outputs[index], data: prev?.outputs_data[index] ?? "0x" });
  }
  return out;
}

const scriptHash = (s) => ccc.Script.from({ codeHash: s.code_hash, hashType: s.hash_type, args: s.args }).hash();
const u64le = (hex) => ccc.numLeFromBytes(ccc.bytesFrom(hex));
const DEADLINE_LENGTHS = new Set([88, 120, 136, 168]);
const SINCE_VALUE_MASK = (1n << 56n) - 1n;

function describeDeadline(d) {
  const value = d & SINCE_VALUE_MASK;
  const metric = (d >> 61n) & 3n;
  if (metric === 0n) return `block ${value}`;
  if (metric === 2n) return `time ${new Date(Number(value) * 1000).toISOString().replace(".000", "")}`;
  return `metric ${metric}, value ${value}`;
}

/**
 * Return mode, re-checked from the chain: the transaction's session-lock group,
 * if it has deadline-length args and neither the owner's nor the key's lock has
 * an input. Returns undefined for any other transaction, else what was found.
 */
async function returnCheck(tx) {
  const inputs = await inputsOf(tx);
  const session = inputs.find(({ cell }) => cell && DEPLOYMENTS.some((d) => d.codeHash === cell.lock.code_hash));
  if (!session) return undefined;
  const lock = session.cell.lock;
  const args = ccc.bytesFrom(lock.args);
  if (!DEADLINE_LENGTHS.has(args.length)) return undefined;
  const ownerHash = ccc.hexFrom(args.slice(0, 32));
  const keyHash = ccc.hexFrom(args.slice(32, 64));
  const lockHashes = inputs.map(({ cell }) => (cell ? scriptHash(cell.lock) : undefined));
  if (lockHashes.includes(ownerHash) || lockHashes.includes(keyHash)) return undefined; // owner or session mode

  const problems = [];
  const sessionHash = scriptHash(lock);
  const token = args.length === 136 || args.length === 168 ? ccc.hexFrom(args.slice(80, 112)) : undefined;
  const d = u64le(args.slice(args.length - 8));
  if (!CAPABLE.has(lock.code_hash)) problems.push("return mode on a binary not in DEADLINE_CAPABLE_BINARIES");

  // R1: every input is in this group.
  if (lockHashes.some((h) => h !== sessionHash)) problems.push("R1: an input outside the session's group");
  // R2: every input's since has D's flag byte and a value of at least D's.
  for (const { input } of inputs) {
    const s = BigInt(input.since);
    if (s >> 56n !== d >> 56n || (s & SINCE_VALUE_MASK) < (d & SINCE_VALUE_MASK)) problems.push(`R2: since ${input.since} below D`);
  }
  // R4: inputs carry no type but the token.
  let tokensIn = 0n;
  for (const { cell, data } of inputs) {
    if (!cell.type) continue;
    if (!token || scriptHash(cell.type) !== token) problems.push("R4: an input typed with something other than the token");
    else tokensIn += ccc.numLeFromBytes(ccc.bytesFrom(data).slice(0, 16));
  }
  // R3: exactly one output, the owner's, untyped and empty or the token with at least the group's units.
  const out = tx.outputs[0];
  if (tx.outputs.length !== 1) problems.push(`R3: ${tx.outputs.length} outputs`);
  else if (scriptHash(out.lock) !== ownerHash) problems.push("R3: the output is not under the owner's lock");
  else if (!out.type) {
    if (tx.outputs_data[0] !== "0x" || tokensIn > 0n) problems.push("R3: untyped output with data, or tokens left behind");
  } else {
    const data = ccc.bytesFrom(tx.outputs_data[0]);
    if (scriptHash(out.type) !== token || data.length !== 16 || ccc.numLeFromBytes(data) < tokensIn)
      problems.push("R3: the token output does not hold the group's units");
  }
  // R5: the fee.
  const spent = inputs.reduce((a, { cell }) => a + BigInt(cell.capacity), 0n);
  const fee = spent - BigInt(out?.capacity ?? 0);
  if (fee > REVOKE_FEE_CAP) problems.push(`R5: fee ${fee} over ${REVOKE_FEE_CAP}`);

  return {
    problems,
    summary:
      `${inputs.length} input(s) under one ${args.length}-byte lock (R1), since >= D = ${describeDeadline(d)} (R2), ` +
      `one output to the owner${token ? ` (${tokensIn} token units)` : ""} (R3), fee ${fmt(Number(fee))} <= ${fmt(Number(REVOKE_FEE_CAP))} shannons (R5), ` +
      `witnesses ${tx.witnesses.length}`,
  };
}

const totals = { committed: 0, returns: 0, rejections: 0, immature: 0, cycles: 0, lost: 0 };

for (const file of readdirSync(DIR).filter((f) => f.endsWith(".log")).sort()) {
  const isLegacy = file.startsWith("legacy-");
  const text = readFileSync(join(DIR, file), "utf8");
  console.log(`== ${file}${isLegacy ? " (legacy deployment)" : ""}`);
  // Rows of a step-5 table the log marks "sent", not "committed": the side that lost a race.
  const lost = new Set([...text.matchAll(/\bsent\s+cycles -\s+https:\/\/\S+\/transaction\/(0x[0-9a-f]{64})/g)].map((m) => m[1]));
  const seen = new Set();
  for (const line of text.split(/\r?\n/)) {
    const code = line.match(/(?:code|error) (\d+)[ ,(]/);
    if (/rejected|refused/.test(line) && code) {
      totals.rejections++;
      console.log(`  REJECTED  code ${code[1]}  ${line.trim()}`);
    } else if (/refused/.test(line) && /Immature/.test(line)) {
      totals.immature++;
      console.log(`  REJECTED  Immature (the deadline's since not reached)  ${line.trim().slice(0, 140)}`);
    } else if (/refused/.test(line) && /PoolRejectedRBF/.test(line)) {
      console.log(`  REJECTED  RBF (fee below the replacement minimum)  ${line.trim().slice(0, 140)}`);
    }
    for (const h of new Set(line.match(/0x[0-9a-f]{64}/g) ?? [])) {
      if (!line.includes(`/transaction/${h}`)) continue; // a type hash or a bare mention, not a linked transaction
      const r = await getTx(h);
      const status = r?.tx_status?.status ?? "unknown";
      if (lost.has(h)) {
        if (!seen.has(h)) {
          const ok = status !== "committed";
          if (!ok) failed = true;
          if (ok) totals.lost++;
          console.log(`  ${ok ? "lost race" : "UNEXPECTED"} ${h} (${status}; the log says it was sent and did not commit)`);
        }
        seen.add(h);
        continue;
      }
      if (!r?.transaction || status !== "committed") {
        failed = true;
        console.log(`  MISSING   ${h} (${status})`);
        continue;
      }
      // A cycle count on the same line as the link: it must be the node's.
      const claimed = line.match(/cycles (\d+)/);
      const nodeCycles = r.cycles ? Number(r.cycles) : undefined;
      if (claimed) {
        totals.cycles++;
        if (Number(claimed[1]) !== nodeCycles) {
          failed = true;
          console.log(`  CYCLES    ${h}: the log says ${claimed[1]}, the node ${nodeCycles ?? "-"}  MISMATCH`);
        }
      }
      if (seen.has(h)) continue;
      seen.add(h);
      totals.committed++;
      const header = await getHeader(r.tx_status.block_hash);
      const blockNumber = Number(header.number);
      const ran = await deploymentsOf(r.transaction);
      const expected = expectedAt(blockNumber)?.name;
      const wrong = !isLegacy && ran.length > 0 && !(ran.length === 1 && ran[0] === expected);
      if (wrong) failed = true;
      const when = new Date(Number(header.timestamp)).toISOString().slice(0, 16).replace("T", " ");
      console.log(
        `  committed ${h}  block ${blockNumber}  ${when} UTC  ${ran.join(", ") || "no session lock"}` +
          `${nodeCycles !== undefined ? `  cycles ${nodeCycles}` : ""}${wrong ? `  UNEXPECTED (newest at that block: ${expected})` : ""}`,
      );
      const ret = await returnCheck(r.transaction);
      if (ret) {
        totals.returns++;
        if (ret.problems.length) failed = true;
        console.log(`  RETURN    ${ret.summary}${ret.problems.length ? `  FAILED: ${ret.problems.join("; ")}` : ""}`);
      }
    }
  }
  console.log();
}

console.log(
  `${totals.committed} committed transactions, ${totals.rejections} session-lock rejections, ${totals.immature} immature returns refused, ` +
    `${totals.returns} returns re-checked against R1-R5, ${totals.cycles} cycle counts compared, ${totals.lost} race losers confirmed not committed`,
);
console.log(
  failed
    ? "FAILED: see MISSING / UNEXPECTED / MISMATCH / FAILED above"
    : "OK: every transaction is committed (or lost the race its log describes), on the deployment newest at its block; every return keeps R1-R5",
);
process.exit(failed ? 1 : 0);
