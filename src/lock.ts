import { ccc } from "@ckb-ccc/core";

/**
 * Client side of the on-chain session lock (contracts/session-lock).
 *
 * Args layout, 80 or 112 bytes:
 * owner_lock_hash 32 | session_lock_hash 32 | max_per_tx u64 LE | min_interval u64 LE | [recipient_lock_hash 32]
 *
 * A token session (128 or 160 bytes) puts the token before the recipient:
 * ... | min_interval | token_type_hash 32 | max_per_tx_token u128 LE | [recipient_lock_hash 32]
 *
 * Any of the four may carry 8 more bytes at the very end, a deadline (u64 LE, in
 * `since` encoding): 88, 120, 136 or 168 bytes. Only binaries with the return
 * path (`DEADLINE_CAPABLE_BINARIES`) accept those lengths; every older binary
 * refuses them with error 10, owner mode included (docs/design/deadline-revoke.md).
 */
export interface SessionLockParams {
  /** Lock hash whose presence in a transaction's inputs grants owner mode. */
  ownerLockHash: ccc.HexLike;
  /** Lock hash of the session key's own lock (its key cell); grants session mode. */
  sessionLockHash: ccc.HexLike;
  /** Most shannons one session-mode transaction may move out, fees included. */
  maxPerTx: bigint;
  /** Blocks each session-locked input must have aged (relative since); 0 = no rate limit. */
  minInterval?: bigint;
  /** If set, the only lock session-mode spends may pay (besides change, key cell, owner). */
  recipientLockHash?: ccc.HexLike;
  /** A token session: the one xUDT type its cells may hold, and the most units one spend may move. */
  token?: { typeHash: ccc.HexLike; maxPerTx: bigint };
  /**
   * A deadline (docs/design/deadline-revoke.md): after it anyone may return the
   * session's cells to the owner. `since` is the raw absolute since a return
   * must carry (`absoluteTimestampSince`, `absoluteBlockSince`); `capable` is
   * what `assertDeadlineCapable` returned for the deployment the script is for.
   * Without `capable` the args builders throw: deadline-length args under a
   * binary without the return path can never be spent, not even by the owner.
   */
  deadline?: { since: bigint; capable: DeadlineCapable };
}

/** Where the session lock code lives on a network. */
export interface SessionLockDeployment {
  codeHash: ccc.HexLike;
  hashType: ccc.HashTypeLike;
  cellDep: { outPoint: { txHash: ccc.HexLike; index: ccc.NumLike }; depType: ccc.DepTypeLike };
}

/**
 * The session lock deployed on CKB public testnet. Kept identical to
 * deployment/testnet.json by a test.
 */
export const TESTNET_DEPLOYMENT: SessionLockDeployment = {
  codeHash: "0x900767d9985bf164ddf4c923fa5adcb34e410505595a6a851e76c05cde45652b",
  hashType: "data2",
  cellDep: {
    outPoint: { txHash: "0x33675bdaab6590e3b6ca071c0bfc35e301850fbcfbc5792fbe74ce0859f35360", index: "0x0" },
    depType: "code",
  },
};

/**
 * Earlier testnet deployments, newest first. Their code is immutable, so sessions
 * opened under them keep their old rules; pass these to `recoverSessions` too so
 * those sessions can still be swept. 14 Oct 2026: before the deadline return
 * path (88/120/136/168-byte args). 13 Oct 2026: before token sessions (errors
 * 19, 20) and untyped-only payments. 8 Oct 2026: before errors 16, 17 and 18.
 */
export const TESTNET_LEGACY_DEPLOYMENTS: SessionLockDeployment[] = [
  {
    codeHash: "0xab419466529ea479590d4be7b23580ce2ddc640ba902735c9ad9a22dc64c08ce",
    hashType: "data2",
    cellDep: {
      outPoint: { txHash: "0xf3098bdb9a7bb1c500990be0f1159b7e66f507fef6b7a4f904046024284877f2", index: "0x0" },
      depType: "code",
    },
  },
  {
    codeHash: "0x1cb7724269e2e86359b5b47cad6b1860ccd6da254c25c651056c8431d11590cd",
    hashType: "data2",
    cellDep: {
      outPoint: { txHash: "0x37cfe04f64fd4dbec3803a972a51b7080f9ca1a3042535e97b7a756d0e03b071", index: "0x0" },
      depType: "code",
    },
  },
  {
    codeHash: "0x1ae8b8f71ed1846e2823ecccd8c3f80527be2895689f5dae54a53bd42526bc20",
    hashType: "data2",
    cellDep: {
      outPoint: { txHash: "0xab2e69b8b97c15bddeb80954edd6d33befcd2fe9e4243377a46f14a3e1c343d2", index: "0x0" },
      depType: "code",
    },
  },
];

/**
 * Data hashes (blake2b-256, ckb personalization) of the session-lock binaries
 * that have the deadline return path. Content-addressed: the same on every
 * network. The library writes deadline-length args (88/120/136/168 bytes) only
 * for a deployment whose code is one of these (`assertDeadlineCapable`).
 *
 * 0x9007…: contracts/session-lock at this release, built with rustc 1.99.0 on
 * x86_64-pc-windows-gnu (`--release --locked`), 9,448 bytes. Deployed on testnet
 * 8 Dec 2026 (tx 0x33675bda…5360) as `TESTNET_DEPLOYMENT`.
 * test/deadline-revoke.test.ts fails if the build of the current source is not
 * on this list.
 */
export const DEADLINE_CAPABLE_BINARIES: readonly ccc.Hex[] = Object.freeze([
  "0x900767d9985bf164ddf4c923fa5adcb34e410505595a6a851e76c05cde45652b",
] as ccc.Hex[]);

/**
 * Proof that `assertDeadlineCapable` checked `deployment`: its code is on
 * `DEADLINE_CAPABLE_BINARIES` and its cell dep is live and holds that code.
 * Only `assertDeadlineCapable` makes one; the args builders refuse any other
 * object, so a deadline cannot be written for an unchecked deployment.
 */
export interface DeadlineCapable {
  /** A deep-frozen copy of the deployment that was checked, not the caller's object (review I1, 8 Dec). */
  readonly deployment: Readonly<SessionLockDeployment>;
}
const capableValues = new WeakSet<object>();

/**
 * @internal A normalised, deep-frozen copy of `d` (hex code hash, hash type,
 * out point and dep type): what `assertDeadlineCapable` checks and what a
 * `DeadlineCapable` keeps, so a caller that changes its own object afterwards
 * changes neither (review I1, 8 Dec). Not exported from the package index.
 */
export function frozenDeployment(d: SessionLockDeployment): Readonly<SessionLockDeployment> {
  const op = ccc.OutPoint.from(d.cellDep.outPoint);
  return Object.freeze({
    codeHash: ccc.hexFrom(d.codeHash),
    hashType: ccc.hashTypeFrom(d.hashType),
    cellDep: Object.freeze({
      outPoint: Object.freeze({ txHash: op.txHash, index: ccc.numToHex(op.index) }),
      depType: ccc.depTypeFrom(d.cellDep.depType),
    }),
  });
}

/** @internal Used by `assertDeadlineCapable` only; not exported from the package index. */
export function markDeadlineCapable(deployment: SessionLockDeployment): DeadlineCapable {
  const v: DeadlineCapable = Object.freeze({ deployment: frozenDeployment(deployment) });
  capableValues.add(v);
  return v;
}
const sameDeployment = (a: SessionLockDeployment, b: SessionLockDeployment) =>
  ccc.hexFrom(a.codeHash) === ccc.hexFrom(b.codeHash) && ccc.hashTypeFrom(a.hashType) === ccc.hashTypeFrom(b.hashType);

/** Most shannons a deadline return may leave as its fee, per transaction (`REVOKE_FEE_CAP` in the lock). */
export const REVOKE_FEE_CAP = 100_000n;

const SINCE_VALUE_MASK = (1n << 56n) - 1n;
const SINCE_METRIC_BLOCK = 0n;
const SINCE_METRIC_TIMESTAMP = 0b10n;
/** Largest timestamp deadline the lock treats as well formed, in seconds (year ~3058). */
export const MAX_DEADLINE_SECONDS = 1n << 35n;

/**
 * Whether the lock would use `since` as a deadline: absolute, block number or
 * timestamp metric (never epoch), reserved bits zero, value non-zero, and a
 * timestamp of at most 2^35 seconds. Mirrors `deadline_well_formed` in the
 * lock; a deadline that is not well formed disables the return path only.
 */
export function deadlineWellFormed(since: bigint): boolean {
  if (since < 0n || since > U64_MAX) return false;
  const value = since & SINCE_VALUE_MASK;
  if (since >> 63n !== 0n || ((since >> 56n) & 0b11111n) !== 0n || value === 0n) return false;
  const metric = (since >> 61n) & 0b11n;
  if (metric === SINCE_METRIC_BLOCK) return true;
  if (metric === SINCE_METRIC_TIMESTAMP) return value <= MAX_DEADLINE_SECONDS;
  return false;
}

/** What a deadline means: its metric and threshold. Undefined for one that is not well formed. */
export function deadlineOf(since: bigint): { block: bigint } | { timestamp: Date; seconds: bigint } | undefined {
  if (!deadlineWellFormed(since)) return undefined;
  const value = since & SINCE_VALUE_MASK;
  return since >> 61n === SINCE_METRIC_TIMESTAMP ? { timestamp: new Date(Number(value) * 1000), seconds: value } : { block: value };
}

/**
 * An absolute timestamp `since` (RFC 0017 metric 10) at `at`, in seconds (the
 * node multiplies by 1000 and compares with the median time in ms), rounded up
 * so it is never before `at`. Refuses an invalid date, one at or before the
 * epoch, and one above 2^35 seconds.
 */
export function absoluteTimestampSince(at: Date): bigint {
  const ms = at.getTime();
  if (!Number.isFinite(ms)) throw new RangeError("not a valid date");
  const seconds = BigInt(Math.ceil(ms / 1000));
  if (seconds <= 0n || seconds > MAX_DEADLINE_SECONDS) throw new RangeError(`timestamp deadline out of range: ${seconds} s`);
  return (SINCE_METRIC_TIMESTAMP << 61n) | seconds;
}

/** An absolute block-number `since` (RFC 0017 metric 00): 1 to 2^56 - 1. */
export function absoluteBlockSince(block: bigint): bigint {
  if (block <= 0n || block > SINCE_VALUE_MASK) throw new RangeError(`block deadline out of range: ${block}`);
  return block;
}

/** Session-lock args, decoded. */
export interface SessionArgs {
  ownerLockHash: ccc.Hex;
  sessionLockHash: ccc.Hex;
  maxPerTx: bigint;
  minInterval: bigint;
  token?: { typeHash: ccc.Hex; maxPerTx: bigint };
  recipientLockHash?: ccc.Hex;
  /** The last 8 bytes of an 88/120/136/168-byte layout. `wellFormed` as `deadlineWellFormed`. */
  deadline?: { since: bigint; wellFormed: boolean };
}

const LAYOUTS: Record<number, { token: boolean; recipient: boolean; deadline: boolean }> = {
  80: { token: false, recipient: false, deadline: false },
  88: { token: false, recipient: false, deadline: true },
  112: { token: false, recipient: true, deadline: false },
  120: { token: false, recipient: true, deadline: true },
  128: { token: true, recipient: false, deadline: false },
  136: { token: true, recipient: false, deadline: true },
  160: { token: true, recipient: true, deadline: false },
  168: { token: true, recipient: true, deadline: true },
};

/**
 * Decodes session-lock args of any of the eight lengths the lock knows (80, 88,
 * 112, 120, 128, 136, 160, 168). Undefined for any other length. Only the
 * length decides the layout, as in the lock; a malformed deadline is decoded
 * with `wellFormed: false`.
 */
export function decodeSessionArgs(args: ccc.BytesLike): SessionArgs | undefined {
  const b = ccc.bytesFrom(args);
  const layout = LAYOUTS[b.length];
  if (!layout) return undefined;
  const hex = (at: number) => ccc.hexFrom(b.slice(at, at + 32));
  const le = (at: number, n: number) => ccc.numLeFromBytes(b.slice(at, at + n));
  const recipientAt = layout.token ? 128 : 80;
  const out: SessionArgs = {
    ownerLockHash: hex(0),
    sessionLockHash: hex(32),
    maxPerTx: le(64, 8),
    minInterval: le(72, 8),
  };
  if (layout.token) out.token = { typeHash: hex(80), maxPerTx: le(112, 16) };
  if (layout.recipient) out.recipientLockHash = hex(recipientAt);
  if (layout.deadline) {
    const since = le(b.length - 8, 8);
    out.deadline = { since, wellFormed: deadlineWellFormed(since) };
  }
  return out;
}

/** Error codes returned by the session lock, for reading node rejections. */
export const SESSION_LOCK_ERRORS: Record<number, string> = {
  10: "bad args",
  11: "not authorised: neither owner nor session key present",
  12: "outflow exceeds max_per_tx",
  13: "recipient not allowed",
  14: "rate limited: input too young",
  15: "overflow (capacity or token amounts)",
  16: "too many change cells: a session spend may not split the session cell",
  17: "the key cell may not grow in a session spend",
  18: "session cells and their change may not carry a type script (in a token session: none but the token)",
  19: "malformed token data: under 16 bytes, or token change not exactly 16",
  20: "token outflow exceeds max_per_tx_token",
  21: "deadline not reached: a return's inputs must each carry the deadline as an absolute since (same metric, value at least the deadline)",
  22: "a return may spend only this session's cells (no fee payer, no other session, no key cell)",
  23: "a return must have exactly one output: the owner's lock, untyped and empty (a token session: the token, 16 bytes, every unit)",
  24: "a return's fee exceeds REVOKE_FEE_CAP (100,000 shannons)",
};

const U64_MAX = (1n << 64n) - 1n;

function u64le(v: bigint): Uint8Array {
  if (v < 0n || v > U64_MAX) throw new RangeError(`not a u64: ${v}`);
  const b = new Uint8Array(8);
  new DataView(b.buffer).setBigUint64(0, v, true);
  return b;
}

const U128_MAX = (1n << 128n) - 1n;

function u128le(v: bigint): Uint8Array {
  if (v < 0n || v > U128_MAX) throw new RangeError(`not a u128: ${v}`);
  return ccc.numLeToBytes(v, 16);
}

function hash32(h: ccc.HexLike, name: string): Uint8Array {
  const b = ccc.bytesFrom(h);
  if (b.length !== 32) throw new RangeError(`${name} must be 32 bytes`);
  return b;
}

export function sessionLockArgs(p: SessionLockParams): ccc.Hex {
  if (p.deadline !== undefined) {
    if (!p.deadline.capable || !capableValues.has(p.deadline.capable)) {
      throw new TypeError(
        "a deadline needs the value assertDeadlineCapable returned for the deployment: deadline-length args under " +
          "a session-lock binary without the return path can never be spent, not even by the owner",
      );
    }
    if (!deadlineWellFormed(p.deadline.since)) {
      throw new RangeError(
        `not a well-formed deadline: ${p.deadline.since} (use absoluteTimestampSince or absoluteBlockSince; epoch, ` +
          "relative and zero deadlines are refused by the lock)",
      );
    }
  }
  return argsBytes(p, p.deadline?.since);
}

function argsBytes(p: SessionLockParams, deadline: bigint | undefined): ccc.Hex {
  return ccc.hexFrom(
    ccc.bytesConcat(
      hash32(p.ownerLockHash, "ownerLockHash"),
      hash32(p.sessionLockHash, "sessionLockHash"),
      u64le(p.maxPerTx),
      u64le(p.minInterval ?? 0n),
      ...(p.token === undefined ? [] : [hash32(p.token.typeHash, "token.typeHash"), u128le(p.token.maxPerTx)]),
      ...(p.recipientLockHash === undefined ? [] : [hash32(p.recipientLockHash, "recipientLockHash")]),
      ...(deadline === undefined ? [] : [u64le(deadline)]),
    ),
  );
}

export function sessionLockScript(d: SessionLockDeployment, p: SessionLockParams): ccc.Script {
  if (p.deadline && capableValues.has(p.deadline.capable) && !sameDeployment(p.deadline.capable.deployment, d)) {
    throw new TypeError("the deadline's DeadlineCapable was checked for another deployment of the session lock");
  }
  return ccc.Script.from({ codeHash: d.codeHash, hashType: d.hashType, args: sessionLockArgs(p) });
}

/**
 * @internal The lock of cells that already exist (to find, spend, close,
 * charge or sweep them), with the deadline `since` their args already carry,
 * unchecked: no new deadline args come into being here that did not exist on
 * chain. Never used to create a session (`openSession` goes through
 * `sessionLockScript` and `assertDeadlineCapable`). Not exported from the
 * package index.
 */
export function existingSessionLockScript(d: SessionLockDeployment, p: Omit<SessionLockParams, "deadline">, deadline?: bigint): ccc.Script {
  return ccc.Script.from({ codeHash: d.codeHash, hashType: d.hashType, args: argsBytes(p, deadline) });
}

export function sessionLockCellDep(d: SessionLockDeployment): ccc.CellDep {
  return ccc.CellDep.from(d.cellDep);
}

/** A relative `since` of `blocks` block numbers (RFC 0017), as the rate limit requires. */
export function relativeBlocksSince(blocks: bigint): bigint {
  if (blocks < 0n || blocks >= 1n << 56n) throw new RangeError(`blocks out of range: ${blocks}`);
  return (1n << 63n) | blocks;
}

/**
 * Pulls a session-lock error code out of a node's rejection message, if there is
 * one. The session lock only ever runs as an input's lock: a code from a type
 * script (xUDT on a token payment, say) is not one, and gives undefined. An
 * input lock can still be another lock in the same transaction (the recipient's
 * anyone-can-pay cell on a top-up); pass `sessionInputs`, the indexes of the
 * session cells, to rule that out too.
 */
export function sessionLockErrorFrom(
  message: string,
  sessionInputs?: number[],
): { code: number; meaning: string } | undefined {
  const m = message.match(/error code (-?\d+)/i) ?? message.match(/ValidationFailure\D+(-?\d+)/);
  if (!m) return undefined;
  const source = message.match(/source: (Inputs|Outputs)\[(\d+)\]\.(Lock|Type)/);
  if (source && (source[1] !== "Inputs" || source[3] !== "Lock")) return undefined;
  if (source && sessionInputs && !sessionInputs.includes(Number(source[2]))) return undefined;
  const code = Number(m[1]);
  return { code, meaning: SESSION_LOCK_ERRORS[code] ?? "unknown" };
}
