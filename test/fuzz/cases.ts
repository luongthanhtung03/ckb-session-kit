/**
 * Random transaction and args generators for the session-lock fuzz tests
 * (test/property-fuzz.test.ts, test/deadline-fuzz.test.ts). Moved here from
 * property-fuzz.test.ts unchanged: with default options a seed gives the same
 * case it always gave. `CaseOptions` only adds draws when set.
 */
import { ccc } from "@ckb-ccc/core";
import { CKB, Cells, type LockCode, Rng, U128_MAX, U64_MAX } from "./harness.js";

export interface CaseOptions {
  /** Session-lock code the case runs (default: the deployed binary). */
  lockCode?: LockCode;
  /** Sometimes append an 8-byte deadline to the args, and draw deadline-shaped sinces (new binary only). */
  deadline?: boolean;
}

export const h = (b: string) => ("0x" + b.repeat(32)) as ccc.Hex;
const plain = (args: string) => ccc.Script.from({ codeHash: h("aa"), hashType: "type", args });
export const OWNER = plain("0x01");
export const KEY = plain("0x02");
export const RECIPIENT = plain("0x03");
export const STRANGER = plain("0x04");
export const TOKEN = plain("0x7171");
export const OTHER_TYPE = plain("0x7070");

export const u64le = (v: bigint) => ccc.numLeToBytes(v, 8);
export const u128le = (v: bigint) => ccc.numLeToBytes(v, 16);
export const relativeBlocks = (n: bigint) => (1n << 63n) | n;
/** An input with a raw since: CCC's parser refuses flag patterns it has no name for, the lock must not. */
export const withSince = (cell: ccc.Cell, since: bigint) => {
  const input = ccc.CellInput.from({ previousOutput: cell.outPoint });
  input.since = since;
  return input;
};

interface Case {
  args: Uint8Array;
  hashType: ccc.HashType;
}

export function randomArgs(r: Rng, opts: CaseOptions = {}): Case {
  const token = r.bool(0.45);
  const recipient = r.bool(0.5);
  const ownerHash = r.bool(0.05) ? KEY.hash() : OWNER.hash();
  const recipientHash = r.pick([RECIPIENT.hash(), RECIPIENT.hash(), RECIPIENT.hash(), OWNER.hash(), KEY.hash()]);
  let args = ccc.bytesConcat(
    ownerHash,
    KEY.hash(),
    u64le(r.edgy(0n, U64_MAX, [61n * CKB, 100n * CKB, 1n])),
    u64le(r.bool(0.4) ? 0n : r.edgy(0n, U64_MAX, [1n, 10n, (1n << 56n) - 1n, 1n << 56n])),
    ...(token ? [TOKEN.hash(), u128le(r.edgy(0n, U128_MAX, [1n, 1000n, U64_MAX]))] : []),
    ...(recipient ? [recipientHash] : []),
  );
  if (opts.deadline && r.bool(0.75)) args = ccc.bytesConcat(args, u64le(randomDeadline(r)));
  // Not "data" (VM version 0): the binary does not load there at all (see the last test).
  return { args, hashType: r.pick(["data2", "data2", "data2", "data1"] as const) };
}

const capacity = (r: Rng) =>
  r.bool(0.08) ? r.edgy(U64_MAX - 1000n * CKB, U64_MAX) : r.edgy(0n, 2000n * CKB, [61n * CKB, 100n * CKB, 500n * CKB]);

function typeAndData(r: Rng, tokenWeight: number): { type?: ccc.Script; data: Uint8Array } {
  const roll = r.float();
  const len = r.pick([16, 16, 16, 0, 15, 17, 32]);
  const amount = r.bool(0.1) ? r.edgy(U128_MAX - 1000n, U128_MAX) : r.edgy(0n, 5000n, [1000n]);
  const data = len >= 16 ? ccc.bytesConcat(u128le(amount), r.bytes(len - 16)) : r.bytes(len);
  if (roll < tokenWeight) return { type: TOKEN, data };
  if (roll < tokenWeight + 0.06) return { type: OTHER_TYPE, data };
  // An untyped cell may carry data too (the lock must never read an amount from it).
  return { data: r.bool(0.1) ? data : new Uint8Array() };
}

function randomSince(r: Rng, minInterval: bigint): bigint {
  const roll = r.float();
  if (roll < 0.15) return 0n;
  if (roll < 0.6) return relativeBlocks(r.edgy(0n, (1n << 56n) - 1n, [minInterval]));
  if (roll < 0.75) return r.big(0n, U64_MAX); // any flags
  // The right value with one flag bit wrong, or a value bit above 56 set.
  const bit = r.pick([56n, 57n, 58n, 59n, 60n, 61n, 62n, 63n]);
  return (relativeBlocks(minInterval & ((1n << 56n) - 1n)) ^ (1n << bit)) & U64_MAX;
}

const VALUE = (1n << 56n) - 1n;
const blockSince = (v: bigint) => v & VALUE;
const timestampSince = (v: bigint) => (0b10n << 61n) | (v & VALUE);

/** A deadline field: mostly well formed (block or timestamp), sometimes each kind of malformed. */
export function randomDeadline(r: Rng): bigint {
  const roll = r.float();
  if (roll < 0.35) return blockSince(r.edgy(1n, VALUE, [1_000_000n]));
  if (roll < 0.7) return timestampSince(r.edgy(1n, 1n << 35n, [1_800_000_000n]));
  return r.pick([
    0n,
    timestampSince(0n),
    timestampSince((1n << 35n) + 1n),
    (1n << 63n) | 1000n, // relative
    (0b01n << 61n) | 1000n, // epoch
    (0b11n << 61n) | 1000n, // metric 11
    (1n << 56n) | 1000n, // reserved bit
    r.big(0n, U64_MAX),
  ]);
}

/** A since around the deadline `d`: equal, above, one short, other flags, or nothing. */
function sinceNear(r: Rng, d: bigint): bigint {
  const value = d & VALUE;
  const flags = d & ~VALUE & U64_MAX;
  // Half the time a since that meets the deadline, so whole returns get through often.
  if (r.bool(0.5)) return r.bool(0.7) ? d : flags | ((value + r.big(1n, 1000n)) & VALUE);
  return r.pick([
    d,
    flags | (value === 0n ? 0n : value - 1n),
    0n,
    (1n << 63n) | value, // relative
    (flags ^ (0b10n << 61n)) | value, // other metric
    d | (1n << r.pick([56n, 57n, 58n, 59n, 60n])), // reserved bit
    (0b01n << 61n) | (65535n << 40n), // the epoch raw-value vector
  ]);
}

export async function randomTxCase(seed: number, opts: CaseOptions = {}) {
  const r = new Rng(seed);
  const cells = new Cells(r, opts.lockCode);
  const { args, hashType } = randomArgs(r, opts);
  const session = ccc.Script.from({ codeHash: cells.lockCode.codeHash, hashType, args: ccc.hexFrom(args) });
  const sibling = ccc.Script.from({ ...session, args: ccc.hexFrom(ccc.bytesConcat(args.slice(0, 64), u64le(r.big(0n, U64_MAX)), args.slice(72))) });
  const minInterval = ccc.numLeFromBytes(args.slice(72, 80));
  const maxPerTx = ccc.numLeFromBytes(args.slice(64, 72));
  const hasToken = args.length >= 128;
  // With a deadline field (88/120/136/168 bytes): its value, for sinces and a return-shaped output.
  const deadline = opts.deadline && [88, 120, 136, 168].includes(args.length) ? ccc.numLeFromBytes(args.slice(-8)) : undefined;
  const since = () => (deadline !== undefined && r.bool(0.75) ? sinceNear(r, deadline) : randomSince(r, minInterval));

  const tx = ccc.Transaction.default();
  let tokens = 0n;
  const addInput = (lock: ccc.Script, tokenWeight: number, since = 0n) => {
    const { type, data } = typeAndData(r, tokenWeight);
    const cell = cells.add({ lock, capacity: capacity(r), type, data: ccc.hexFrom(data) });
    tx.inputs.push(withSince(cell, since));
    if (lock === session && type === TOKEN && data.length >= 16) tokens += ccc.numLeFromBytes(data.slice(0, 16));
    return cell;
  };
  const groupCount = r.int(1, 3);
  let spent = 0n;
  for (let i = 0; i < groupCount; i++) {
    spent += addInput(session, hasToken ? 0.6 : 0.08, since()).cellOutput.capacity;
  }
  if (r.bool(deadline !== undefined ? 0.3 : 0.85)) addInput(KEY, hasToken ? 0.25 : 0.05);
  if (r.bool(0.08)) addInput(OWNER, 0.05);
  if (r.bool(deadline !== undefined ? 0.05 : 0.1)) addInput(STRANGER, 0.1);
  if (r.bool(deadline !== undefined ? 0.05 : 0.1)) addInput(RECIPIENT, 0.1);
  if (r.bool(deadline !== undefined ? 0.05 : 0.1)) addInput(sibling, 0.3, since());
  // Input order should never matter to the lock: shuffle.
  for (let i = tx.inputs.length - 1; i > 0; i--) {
    const j = r.int(0, i);
    [tx.inputs[i], tx.inputs[j]] = [tx.inputs[j], tx.inputs[i]];
  }

  if (deadline !== undefined && r.bool(0.6)) {
    // Return-shaped: one output to the owner, capacity around the fee cap, tokens around the total.
    const fee = r.pick([0n, 1000n, 100_000n, 100_001n, r.big(0n, 1_000_000n)]);
    const cap = spent > fee ? spent - fee : r.big(0n, spent);
    const roll = r.float();
    let type: ccc.Script | undefined;
    let data: Uint8Array = new Uint8Array();
    if (roll < 0.5 && hasToken) {
      type = TOKEN;
      const amount = r.pick([tokens, tokens, tokens + 1n, tokens === 0n ? 0n : tokens - 1n]) & U128_MAX;
      data = ccc.bytesConcat(u128le(amount), r.bytes(r.pick([0, 0, 0, 1])));
      if (r.bool(0.1)) data = data.slice(0, 15);
    } else if (roll < 0.6) {
      ({ type, data } = typeAndData(r, hasToken ? 0.5 : 0.2));
    }
    tx.outputs.push(ccc.CellOutput.from({ lock: r.bool(0.9) ? OWNER : r.pick([STRANGER, session, KEY]), capacity: cap & U64_MAX, ...(type && { type }) }));
    tx.outputsData.push(ccc.hexFrom(data));
    if (r.bool(0.1)) {
      tx.outputs.push(ccc.CellOutput.from({ lock: r.pick([OWNER, STRANGER]), capacity: 61n * CKB }));
      tx.outputsData.push("0x");
    }
    return { cells, tx };
  }

  const outCount = r.int(0, 4);
  for (let i = 0; i < outCount; i++) {
    const lock = r.pick([session, session, KEY, RECIPIENT, OWNER, STRANGER, sibling]);
    const { type, data } = typeAndData(r, hasToken ? 0.5 : 0.05);
    let cap = capacity(r);
    // Change near the outflow boundary.
    if (lock === session && r.bool(0.6)) {
      const out = r.pick([maxPerTx, maxPerTx + 1n, maxPerTx === 0n ? 0n : maxPerTx - 1n, 0n]);
      cap = spent > out ? spent - out : r.big(spent, spent + 10n);
    }
    tx.outputs.push(ccc.CellOutput.from({ lock, capacity: cap & U64_MAX, ...(type && { type }) }));
    tx.outputsData.push(ccc.hexFrom(data));
  }
  return { cells, tx };
}

export async function randomArgsCase(seed: number, opts: CaseOptions = {}) {
  const r = new Rng(seed);
  const cells = new Cells(r, opts.lockCode);
  const lengths = [0, 1, 32, 64, 79, 80, 81, 111, 112, 113, 127, 128, 129, 159, 160, 161, 200, 203, 204, 205, 220];
  // The design's extra lengths around the four deadline layouts.
  if (opts.deadline) lengths.push(87, 88, 89, 119, 120, 121, 135, 136, 137, 167, 168, 169);
  const len = r.bool(0.8) ? r.pick(lengths) : r.int(0, 230);
  const args = r.bytes(len);
  // Sometimes make the owner or the key field real, so the parse is followed by more of the script.
  if (len >= 32 && r.bool(0.3)) args.set(ccc.bytesFrom(OWNER.hash()), 0);
  if (len >= 64 && r.bool(0.5)) args.set(ccc.bytesFrom(KEY.hash()), 32);
  const session = ccc.Script.from({ codeHash: cells.lockCode.codeHash, hashType: "data2", args: ccc.hexFrom(args) });
  const tx = ccc.Transaction.default();
  for (const lock of [session, ...(r.bool(0.7) ? [KEY] : []), ...(r.bool(0.2) ? [OWNER] : [])]) {
    const t = r.bool(0.2) ? TOKEN : undefined;
    const cell = cells.add({ lock, capacity: r.edgy(0n, U64_MAX, [100n * CKB]), type: t, data: t ? r.hex(r.pick([0, 16, 17])) : "0x" });
    tx.inputs.push(withSince(cell, r.bool() ? relativeBlocks(r.big(0n, 100n)) : 0n));
  }
  tx.outputs.push(ccc.CellOutput.from({ lock: r.pick([session, STRANGER, KEY]), capacity: r.edgy(0n, 200n * CKB) }));
  tx.outputsData.push("0x");
  return { cells, tx };
}


/**
 * A return (docs/design/deadline-revoke.md, R1-R5) that is valid, or valid but
 * for one random perturbation: an input's since, a foreign input, the key or
 * the owner present, a second output, the output's lock, type, data, token
 * amount or capacity, a typed or short-data input. Needs the new binary.
 */
export async function randomReturnCase(seed: number, opts: CaseOptions & { lockCode: LockCode }) {
  const r = new Rng(seed);
  const cells = new Cells(r, opts.lockCode);
  const hasToken = r.bool(0.5);
  const d = r.bool(0.5) ? blockSince(r.edgy(1n, VALUE, [1_000_000n])) : timestampSince(r.edgy(1n, 1n << 35n, [1_800_000_000n]));
  const args = ccc.bytesConcat(
    OWNER.hash(),
    KEY.hash(),
    u64le(r.edgy(0n, U64_MAX, [100n * CKB])),
    u64le(r.edgy(0n, 1000n, [24n])),
    ...(hasToken ? [TOKEN.hash(), u128le(r.edgy(0n, U128_MAX, [1000n]))] : []),
    ...(r.bool(0.5) ? [RECIPIENT.hash()] : []),
    u64le(d),
  );
  const session = ccc.Script.from({ codeHash: cells.lockCode.codeHash, hashType: r.pick(["data2", "data1"] as const), args: ccc.hexFrom(args) });
  const tx = ccc.Transaction.default();
  const n = r.int(1, 6);
  let spent = 0n;
  let tokens = 0n;
  const flags = d & ~VALUE & U64_MAX;
  for (let i = 0; i < n; i++) {
    const cap = r.edgy(61n * CKB, 10_000n * CKB, [61n * CKB]);
    const amount = hasToken && r.bool(0.6) ? r.edgy(0n, 1_000_000n, [0n]) : undefined;
    const cell = cells.add({
      lock: session,
      capacity: cap,
      ...(amount !== undefined && { type: TOKEN, data: ccc.hexFrom(u128le(amount)) }),
    });
    spent += cell.cellOutput.capacity; // CCC raises a capacity below the cell's occupied size
    tokens += amount ?? 0n;
    tx.inputs.push(withSince(cell, r.bool(0.7) ? d : flags | (((d & VALUE) + r.big(1n, 1000n)) & VALUE)));
  }
  const fee = r.edgy(0n, 100_000n);
  const tokenOut = hasToken && (tokens > 0n || r.bool(0.5));
  tx.outputs.push(ccc.CellOutput.from({ lock: OWNER, capacity: spent - fee, ...(tokenOut && { type: TOKEN }) }));
  tx.outputsData.push(tokenOut ? ccc.hexFrom(u128le(tokens)) : "0x");

  if (r.bool(0.5)) {
    const k = r.int(0, 13);
    const out = tx.outputs[0];
    const at = r.int(0, tx.inputs.length - 1);
    const add = (lock: ccc.Script, since = d) => tx.inputs.push(withSince(cells.add({ lock, capacity: 100n * CKB }), since));
    if (k === 0) tx.inputs[at].since = flags | ((d & VALUE) - 1n);
    else if (k === 1) tx.inputs[at].since = r.pick([0n, (1n << 63n) | (d & VALUE), (flags ^ (0b10n << 61n)) | (d & VALUE), d | (1n << 56n)]);
    else if (k === 2) add(r.pick([STRANGER, RECIPIENT, ccc.Script.from({ ...session, args: ccc.hexFrom(ccc.bytesConcat(args.slice(0, 64), u64le(1n), args.slice(72))) })]));
    else if (k === 3) add(KEY, 0n);
    else if (k === 4) add(OWNER, 0n);
    else if (k === 5) {
      tx.outputs.push(ccc.CellOutput.from({ lock: OWNER, capacity: 61n * CKB }));
      tx.outputsData.push("0x");
    } else if (k === 6) out.lock = r.pick([STRANGER, KEY, RECIPIENT, session]);
    else if (k === 7) out.type = OTHER_TYPE;
    else if (k === 8) tx.outputsData[0] = ccc.hexFrom(ccc.bytesConcat(ccc.bytesFrom(tx.outputsData[0]), new Uint8Array([0])));
    else if (k === 9 && tokenOut) tx.outputsData[0] = ccc.hexFrom(u128le(tokens === 0n ? 0n : tokens - 1n));
    else if (k === 10) out.capacity = spent - 100_001n;
    else if (k === 11) {
      const c = cells.add({ lock: session, capacity: 100n * CKB, type: OTHER_TYPE });
      tx.inputs.push(withSince(c, d));
    } else if (k === 12 && hasToken) {
      const c = cells.add({ lock: session, capacity: 100n * CKB, type: TOKEN, data: ccc.hexFrom(new Uint8Array(15)) });
      tx.inputs.push(withSince(c, d));
    } else if (k === 13) tx.outputs.pop(), tx.outputsData.pop();
  }
  for (let i = tx.inputs.length - 1; i > 0; i--) {
    const j = r.int(0, i);
    [tx.inputs[i], tx.inputs[j]] = [tx.inputs[j], tx.inputs[i]];
  }
  return { cells, tx };
}
