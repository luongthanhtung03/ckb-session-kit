import { ccc } from "@ckb-ccc/core";
import {
  decodeSessionArgs,
  deadlineOf,
  REVOKE_FEE_CAP,
  sessionLockCellDep,
  type SessionArgs,
  type SessionLockDeployment,
} from "./lock.js";
import { tokenAmount, tokenData, withinU128 } from "./onchain.js";
import { deadlineLengthsParse } from "./deployment.js";
import { SessionPolicyError } from "./session.js";

/**
 * Deadline revoke (docs/design/deadline-revoke.md): after the deadline in a
 * session's args, anyone, with no signature, may send the session's cells back
 * to its owner. These are the keeper's tools:
 *
 * - `findExpiredSessions` — session locks under a deployment whose deadline has
 *   passed and that still hold cells.
 * - `findExpiredSessionsPage` — the same, one indexer page per call, with a cursor.
 * - `revokeExpired` — builds and sends the returns for one session lock.
 * - `planReturns` — how its cells are split into returns, against a leaked key
 *   racing the return (the design's "T6 in detail").
 *
 * The lock enforces where the funds go (one output, the owner's lock, fee at
 * most `REVOKE_FEE_CAP`); a keeper can only choose when, and which cells.
 */

/** Most inputs in one return: 16 keeps a return near 1 KB, its fee far under the cap. */
export const MAX_RETURN_INPUTS = 16;
/** The worst honest proposal plus commit delay, in blocks (RFC 0020: proposed, then committed 2 to 10 blocks later). */
const COMMIT_WINDOW = 11n;
/** Blocks over which the timestamp median is taken (`MEDIAN_TIME_BLOCK_COUNT`). */
const MEDIAN_BLOCKS = 37n;

/** A deadline and where the chain stands against it. */
export interface DeadlineState {
  /** The raw since in the args. */
  since: bigint;
  /** A block-number deadline, or a timestamp one (`seconds` is the since value). */
  deadline: { block: bigint } | { timestamp: Date; seconds: bigint };
  /** Whether a return carrying it would be accepted by the node now. */
  reached: boolean;
  /** The chain's value in the deadline's metric: the next block's number, or the median time in seconds. */
  now: bigint;
}

/** The chain's tip and, when asked for, its median time (ms) over the last 37 blocks. */
interface ChainClock {
  tip: bigint;
  medianTimeMs?: bigint;
}

/**
 * The median time, in ms, of the 37 blocks up to the tip: what the node checks
 * a timestamp `since` against for the next block. From `get_blockchain_info`
 * when the client can ask it, else from the headers themselves.
 */
async function medianTimeMs(client: ccc.Client, tip: bigint): Promise<bigint> {
  const requestor = (client as { requestor?: { request(method: string, params: unknown[]): Promise<unknown> } }).requestor;
  if (requestor) {
    try {
      const info = (await requestor.request("get_blockchain_info", [])) as { median_time?: string } | null;
      if (info?.median_time) return BigInt(info.median_time);
    } catch {
      // fall back to the headers
    }
  }
  const from = tip + 1n > MEDIAN_BLOCKS ? tip + 1n - MEDIAN_BLOCKS : 0n;
  const stamps: bigint[] = [];
  for (let n = from; n <= tip; n++) {
    const h = await client.getHeaderByNumber(n);
    if (!h) throw new Error(`header ${n} not found: cannot tell the median time`);
    stamps.push(h.timestamp);
  }
  stamps.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return stamps[Math.floor(stamps.length / 2)];
}

async function clock(client: ccc.Client, timestamp: boolean): Promise<ChainClock> {
  const tip = await client.getTip();
  return timestamp ? { tip, medianTimeMs: await medianTimeMs(client, tip) } : { tip };
}

function stateOf(since: bigint, c: ChainClock): DeadlineState | undefined {
  const deadline = deadlineOf(since);
  if (!deadline) return undefined;
  if ("block" in deadline) {
    const now = c.tip + 1n; // the block that would commit a return sent now, at the earliest
    return { since, deadline, reached: now >= deadline.block, now };
  }
  const now = c.medianTimeMs! / 1000n;
  return { since, deadline, reached: c.medianTimeMs! >= deadline.seconds * 1000n, now };
}

/**
 * Where a session lock's deadline stands. Undefined when its args carry no
 * deadline, or one the lock does not treat as well formed (the return path is
 * then disabled; only the owner can sweep).
 */
export async function deadlineState(client: ccc.Client, lock: ccc.ScriptLike): Promise<DeadlineState | undefined> {
  const args = decodeSessionArgs(ccc.Script.from(lock).args);
  if (!args?.deadline?.wellFormed) return undefined;
  const d = deadlineOf(args.deadline.since)!;
  return stateOf(args.deadline.since, await clock(client, "timestamp" in d));
}

/** A session cell with the block that committed it, if known. */
export interface AgedCell {
  cell: ccc.Cell;
  /** The block number that committed the cell; undefined if it could not be looked up. */
  height?: bigint;
}

/**
 * Splits a session's cells into returns, against a leaked key that can still
 * spend each cell once it is `minInterval` blocks old, and can kill a pending
 * return by spending any one of its inputs (design, "T6 in detail"):
 *
 * - cells that stay young for the key until a return sent now can commit
 *   (`height + minInterval > tip + keeperDelay + 11`) go together, first, in
 *   returns of up to `MAX_RETURN_INPUTS`: the key cannot contest them;
 * - every other cell (mature for the key, or soon, or of unknown age) gets a
 *   return of its own, so a key spend of it kills only that return.
 *
 * Pure: the same cells, interval and tip give the same plan.
 */
export function planReturns(cells: AgedCell[], minInterval: bigint, tip: bigint, keeperDelay = 1n): ccc.Cell[][] {
  const window = tip + keeperDelay + COMMIT_WINDOW;
  const young = (c: AgedCell) => minInterval > 0n && c.height !== undefined && c.height + minInterval > window;
  const batched = cells.filter(young).map((c) => c.cell);
  const plan: ccc.Cell[][] = [];
  for (let i = 0; i < batched.length; i += MAX_RETURN_INPUTS) plan.push(batched.slice(i, i + MAX_RETURN_INPUTS));
  for (const c of cells) if (!young(c)) plan.push([c.cell]);
  return plan;
}

/**
 * The cells under `lock` a return may take: untyped ones, and in a token
 * session also cells typed with exactly its token holding at least the 16-byte
 * amount (R4). Planted cells of any other type are left for the owner's sweep:
 * one in a return would make the lock refuse the whole return (error 18).
 * Tokens that would overflow a u128 together are left out (`withinU128`).
 */
async function returnableCells(client: ccc.Client, lock: ccc.Script, args: SessionArgs): Promise<ccc.Cell[]> {
  const cells: ccc.Cell[] = [];
  for await (const cell of client.findCells({ script: lock, scriptType: "lock", scriptSearchMode: "exact", withData: true })) {
    const type = cell.cellOutput.type;
    if (!type) cells.push(cell);
    else if (args.token && type.hash() === args.token.typeHash && ccc.bytesFrom(cell.outputData).length >= 16) cells.push(cell);
  }
  return withinU128(client, cells);
}

/** What `revokeExpired` did. */
export type RevokeResult =
  | {
      /** The first return sent (the one with the cells the key cannot contest, when there are any). */
      txHash: ccc.Hex;
      /** Every return sent, in the order sent. */
      txHashes: ccc.Hex[];
      /** Shannons that reached the owner (inputs less fees) in the returns sent. */
      returned: bigint;
      /** Token units returned (token sessions with tokens only). */
      returnedTokens?: bigint;
      /** Fees paid by the returns sent, in shannons (each at most `REVOKE_FEE_CAP`). */
      fee: bigint;
      /** Session cells in the returns sent. */
      cells: number;
      /** Returns the node refused or that could not be built, with why: run again on the next block. */
      failed?: { cells: number; error: string }[];
    }
  | { notYet: DeadlineState }
  | { nothingFound: true };

/**
 * Sends a session's cells back to its owner once its deadline has passed. Anyone
 * may call it; nothing is signed. `target.lock` is the session lock (its args
 * carry the deadline), `target.ownerLock` the full owner lock whose hash the
 * args hold: the output needs the script, not just its hash.
 *
 * Checks the deadline against the chain first (the next block's number, or the
 * median time of the last 37 blocks, which trails real time by about 18
 * blocks) and sends nothing before it: `{ notYet }`. Then splits the cells as
 * `planReturns` does and sends the returns in that order: inputs only this
 * session's cells, each with the deadline as its since; one output, the owner's
 * lock, holding everything less a fee (from `feeRate`, refused above
 * `REVOKE_FEE_CAP`), plus every token unit in a token session.
 *
 * A return that cannot be built (the owner's cell would not fit in what is
 * left after the fee) or that the node refuses (a cell the key spent first,
 * say) is listed in `failed`; the others are still sent. If none was sent, the
 * first failure is thrown. Run it again on the next block: it is rebuilt from
 * the live cells.
 */
export async function revokeExpired(
  client: ccc.Client,
  deployment: SessionLockDeployment,
  target: { lock: ccc.ScriptLike; ownerLock: ccc.ScriptLike },
  opts: { feeRate?: bigint; keeperDelay?: bigint; beforeSend?: (tx: ccc.Transaction) => Promise<void> } = {},
): Promise<RevokeResult> {
  const lock = ccc.Script.from(target.lock);
  const ownerLock = ccc.Script.from(target.ownerLock);
  if (lock.codeHash !== ccc.hexFrom(deployment.codeHash) || lock.hashType !== ccc.hashTypeFrom(deployment.hashType)) {
    throw new SessionPolicyError("the lock is not under this deployment of the session lock");
  }
  const args = decodeSessionArgs(lock.args);
  if (!args) throw new SessionPolicyError("not session-lock args");
  if (!args.deadline) throw new SessionPolicyError("this session has no deadline: only its owner can sweep it");
  if (!args.deadline.wellFormed) {
    throw new SessionPolicyError("this session's deadline is malformed, so its return path is disabled: only its owner can sweep it");
  }
  if (ownerLock.hash() !== args.ownerLockHash) throw new SessionPolicyError("ownerLock is not the lock whose hash the session's args hold");

  const d = deadlineOf(args.deadline.since)!;
  const c = await clock(client, "timestamp" in d);
  const state = stateOf(args.deadline.since, c)!;
  if (!state.reached) return { notYet: state };

  const cells = await returnableCells(client, lock, args);
  if (!cells.length) return { nothingFound: true };
  const aged = await Promise.all(
    cells.map(async (cell): Promise<AgedCell> => {
      const t = await client.getTransaction(cell.outPoint.txHash);
      const height = t?.blockNumber ?? undefined;
      return { cell, ...(height !== undefined && height !== null && { height: ccc.numFrom(height) }) };
    }),
  );
  const plan = planReturns(aged, args.minInterval, c.tip, opts.keeperDelay ?? 1n);
  const feeRate = opts.feeRate ?? (await client.getFeeRate());
  const xudtDeps = args.token && cells.some((cell) => cell.cellOutput.type) ? await xudtCellDeps(client) : [];

  const sent: { txHash: ccc.Hex; returned: bigint; tokens: bigint; fee: bigint; cells: number }[] = [];
  const failed: { cells: number; error: string }[] = [];
  let firstError: unknown;
  for (const group of plan) {
    try {
      const built = buildReturn(group, args, lock, ownerLock, deployment, xudtDeps, state.since, feeRate);
      await opts.beforeSend?.(built.tx);
      const txHash = await client.sendTransaction(built.tx);
      sent.push({ txHash, returned: built.returned, tokens: built.tokens, fee: built.fee, cells: group.length });
    } catch (e) {
      firstError ??= e;
      failed.push({ cells: group.length, error: e instanceof Error ? e.message : String(e) });
    }
  }
  if (!sent.length) throw firstError;
  const tokens = sent.reduce((s, r) => s + r.tokens, 0n);
  return {
    txHash: sent[0].txHash,
    txHashes: sent.map((r) => r.txHash),
    returned: sent.reduce((s, r) => s + r.returned, 0n),
    ...(tokens > 0n && { returnedTokens: tokens }),
    fee: sent.reduce((s, r) => s + r.fee, 0n),
    cells: sent.reduce((s, r) => s + r.cells, 0),
    ...(failed.length && { failed }),
  };
}

async function xudtCellDeps(client: ccc.Client): Promise<ccc.CellDep[]> {
  const tx = ccc.Transaction.default();
  await tx.addCellDepsOfKnownScripts(client, ccc.KnownScript.XUdt);
  return tx.cellDeps;
}

/** One return: `cells` (all under `lock`) into one owner output. Throws if it cannot be built within the rules. */
export function buildReturn(
  cells: ccc.Cell[],
  args: SessionArgs,
  lock: ccc.Script,
  ownerLock: ccc.Script,
  deployment: SessionLockDeployment,
  xudtDeps: ccc.CellDep[],
  since: bigint,
  feeRate: bigint,
): { tx: ccc.Transaction; returned: bigint; tokens: bigint; fee: bigint } {
  if (!cells.length || cells.length > MAX_RETURN_INPUTS) throw new RangeError(`a return takes 1 to ${MAX_RETURN_INPUTS} cells`);
  if (cells.some((c) => !c.cellOutput.lock.eq(lock))) throw new RangeError("every input of a return must be under the session lock (R1)");
  const sum = cells.reduce((s, c) => s + c.cellOutput.capacity, 0n);
  const typed = cells.filter((c) => c.cellOutput.type);
  const tokens = typed.reduce((s, c) => s + tokenAmount(c.outputData), 0n);
  const type = tokens > 0n ? typed[0].cellOutput.type : undefined;
  const tx = ccc.Transaction.from({
    inputs: cells.map((c) => ({ previousOutput: c.outPoint, since, cellOutput: c.cellOutput, outputData: c.outputData })),
    outputs: [{ lock: ownerLock, capacity: sum, ...(type && { type }) }],
    outputsData: [type ? tokenData(tokens) : "0x"],
    cellDeps: [sessionLockCellDep(deployment), ...(typed.length ? xudtDeps : [])],
  });
  if (tx.outputs[0].capacity !== sum) {
    // CCC raised the output to its occupied size: the owner's cell does not fit in these cells at all.
    throw new SessionPolicyError("the owner's cell does not fit in the session's capacity: only the owner can sweep it");
  }
  const fee = tx.estimateFee(feeRate);
  if (fee > REVOKE_FEE_CAP) {
    throw new SessionPolicyError(`the fee at this fee rate (${fee} shannons) is above REVOKE_FEE_CAP (${REVOKE_FEE_CAP}): the lock would refuse it`);
  }
  const occupied = ccc.CellOutput.from({ lock: ownerLock, ...(type && { type }) }, type ? tokenData(tokens) : "0x").capacity;
  if (sum - fee < occupied) throw new SessionPolicyError("the owner's cell does not fit in what is left after the fee: only the owner can sweep it");
  tx.outputs[0].capacity = sum - fee;
  return { tx, returned: sum - fee, tokens, fee };
}

/** A session lock whose deadline has passed, with its live cells. */
export interface ExpiredSession {
  lock: ccc.Script;
  /** The owner's full lock, when known (given, or found in a transaction that created one of the cells). */
  ownerLock?: ccc.Script;
  cells: ccc.Cell[];
  deadline: DeadlineState;
}

/** One page of `findExpiredSessionsPage`. */
export interface ExpiredSessionsPage {
  /** The expired sessions among this page's cells (a session whose cells span pages shows in each, with that page's cells). */
  sessions: ExpiredSession[];
  /** Pass back as `cursor` for the next page. Undefined once the indexer has no more cells under the search. */
  cursor?: string;
}

/** The default and the largest `limit` (cells per indexer request) of the expired-session search. */
export const EXPIRED_PAGE_DEFAULT = 1000;
export const EXPIRED_PAGE_MAX = 10_000;

interface ExpiredSearch {
  ownerLock?: ccc.ScriptLike;
  /** Cells read per indexer request (default `EXPIRED_PAGE_DEFAULT`, at most `EXPIRED_PAGE_MAX`). */
  limit?: number;
}

/**
 * Session locks under `deployment` whose deadline has passed and that still
 * hold cells: what a keeper returns. With `ownerLock`, only that owner's
 * sessions (an indexer prefix search on its lock hash, which every session's
 * args begin with); without, every session under the deployment. Every cell
 * under the search is read, `limit` per indexer request (default 1000), page
 * after page with the indexer's cursor, so cells that sort first cannot hide
 * the ones after them (review L3, 8 Dec). To spread the reading over several
 * calls (one page per block, say), use `findExpiredSessionsPage`.
 *
 * Cells are filtered as they are read: only well-formed deadline args (88,
 * 120, 136 or 168 bytes) are kept, and only under a deployment whose binary
 * parses them (`deadlineLengthsParse`: not hash type `type`, code hash on
 * `DEADLINE_CAPABLE_BINARIES`); under any other the result is empty, since no
 * return could be spent there.
 *
 * Limitation: anyone can create cells under the deployment, of any length,
 * with an owner hash they choose. Without `ownerLock` such cells are read like
 * any other: they cost the keeper time (a page per `limit` cells) but no
 * longer stop it from seeing the sessions after them. A planted session that
 * looks expired is listed, and its return only sends the planter's own cells
 * back to the planter. A keeper that serves known owners should pass
 * `ownerLock`.
 *
 * The owner's full lock is needed for the return's output, and the args hold
 * only its hash. With `ownerLock` given it is that; otherwise it is looked for
 * among the inputs of the transactions that created the cells, then of the
 * lock's oldest few transactions (the owner funded the session or the
 * subscription in the first of them, so one input is under the owner's lock;
 * a cell left by a key spend or a charge is not created by the owner).
 * Sessions where it is not found are still listed, without `ownerLock`: only
 * the owner can sweep those.
 */
export async function findExpiredSessions(
  client: ccc.Client,
  deployment: SessionLockDeployment,
  opts: ExpiredSearch = {},
): Promise<ExpiredSession[]> {
  const ownerLock = opts.ownerLock && ccc.Script.from(opts.ownerLock);
  const limit = pageLimit(opts.limit);
  if (!deadlineLengthsParse(deployment)) return [];
  const cells: ccc.Cell[] = [];
  let cursor: string | undefined;
  do {
    const page = await readPage(client, deployment, ownerLock, limit, cursor);
    cells.push(...page.cells);
    cursor = page.cursor;
  } while (cursor !== undefined);
  return expiredOf(client, cells, ownerLock);
}

/**
 * One page of `findExpiredSessions`: the expired sessions among the next
 * `limit` cells the indexer holds under the search, after `cursor` (from the
 * previous page; omit it for the first). Returns the `cursor` for the page
 * after, undefined once there is none. Same filtering and limitation as
 * `findExpiredSessions`. A session whose cells span pages is listed in each
 * with that page's cells; `revokeExpired` looks up all of a session's cells
 * itself, so passing it `lock` and `ownerLock` is enough.
 */
export async function findExpiredSessionsPage(
  client: ccc.Client,
  deployment: SessionLockDeployment,
  opts: ExpiredSearch & { cursor?: string } = {},
): Promise<ExpiredSessionsPage> {
  const ownerLock = opts.ownerLock && ccc.Script.from(opts.ownerLock);
  const limit = pageLimit(opts.limit);
  if (!deadlineLengthsParse(deployment)) return { sessions: [] };
  const page = await readPage(client, deployment, ownerLock, limit, opts.cursor);
  const sessions = await expiredOf(client, page.cells, ownerLock);
  return { sessions, ...(page.cursor !== undefined && { cursor: page.cursor }) };
}

function pageLimit(limit: number | undefined): number {
  const n = limit ?? EXPIRED_PAGE_DEFAULT;
  if (!Number.isSafeInteger(n) || n < 1 || n > EXPIRED_PAGE_MAX) throw new RangeError(`limit must be an integer from 1 to ${EXPIRED_PAGE_MAX}`);
  return n;
}

/** One indexer request: the cells with well-formed deadline args among `limit` cells after `cursor`, and the next cursor. */
async function readPage(
  client: ccc.Client,
  deployment: SessionLockDeployment,
  ownerLock: ccc.Script | undefined,
  limit: number,
  cursor: string | undefined,
): Promise<{ cells: ccc.Cell[]; cursor?: string }> {
  const res = await client.findCellsPaged(
    {
      script: { codeHash: deployment.codeHash, hashType: deployment.hashType, args: ownerLock ? ownerLock.hash() : "0x" },
      scriptType: "lock",
      scriptSearchMode: "prefix",
      withData: true,
    },
    "asc",
    limit,
    cursor,
  );
  // Filtered before anything else is looked up: other lengths cost no RPC call.
  const cells = res.cells.filter((c) => decodeSessionArgs(c.cellOutput.lock.args)?.deadline?.wellFormed);
  // A short page is the last; a full one may be followed by an empty one.
  return { cells, ...(res.cells.length >= limit && { cursor: res.lastCursor }) };
}

/** `cells` (well-formed deadline args) grouped by session lock, those past their deadline, with the owner's lock when found. */
async function expiredOf(client: ccc.Client, cells: ccc.Cell[], ownerLock: ccc.Script | undefined): Promise<ExpiredSession[]> {
  const byLock = new Map<ccc.Hex, { lock: ccc.Script; args: SessionArgs; cells: ccc.Cell[] }>();
  for (const cell of cells) {
    const lock = cell.cellOutput.lock;
    const args = decodeSessionArgs(lock.args);
    if (!args?.deadline?.wellFormed) continue;
    const key = lock.hash();
    const entry = byLock.get(key) ?? { lock, args, cells: [] };
    entry.cells.push(cell);
    byLock.set(key, entry);
  }
  if (!byLock.size) return [];
  const entries = [...byLock.values()];
  const needsTime = entries.some((e) => "timestamp" in deadlineOf(e.args.deadline!.since)!);
  const c = await clock(client, needsTime);
  const out: ExpiredSession[] = [];
  const preimages = new Map<ccc.Hex, ccc.Script>();
  if (ownerLock) preimages.set(ownerLock.hash(), ownerLock);
  for (const e of entries) {
    const state = stateOf(e.args.deadline!.since, c)!;
    if (!state.reached) continue;
    let owner = preimages.get(e.args.ownerLockHash);
    if (!owner) {
      owner = await ownerLockPreimage(client, e.lock, e.cells, e.args.ownerLockHash);
      if (owner) preimages.set(e.args.ownerLockHash, owner);
    }
    out.push({ lock: e.lock, ...(owner && { ownerLock: owner }), cells: e.cells, deadline: state });
  }
  return out;
}

/**
 * The most of a lock's oldest transactions `ownerLockPreimage` lists when the
 * cells' own creating transactions do not name the owner. The opening is the
 * first unless someone created cells under the exact args before it (review
 * W12 finding 5): with only the 4 oldest read, 4 planted transactions hid the
 * owner from keepers. The scan now stops at the first transaction that spent
 * the owner's cells, so the usual case reads one; each planted transaction must
 * leave a cell under the lock that only the owner can spend, so pushing the
 * opening past this bound gives the owner 64 such cells.
 */
const OPENING_SCAN = 64;
/** Transactions per indexer request of that scan. */
const OPENING_SCAN_PAGE = 16;

/**
 * The lock whose hash is `hash`, found among the inputs of the transactions that
 * created `cells`, else of the oldest transactions under `lock` that created a
 * cell under it (at most `OPENING_SCAN` listed, oldest first, stopping at the
 * first match): a cell a key spend or a charge made has only the key's or the
 * charger's input beside the lock's own, while the opening spent the owner's
 * cells. A subscription charged even once is found only that way. Only a lock
 * whose hash is `hash` is ever returned.
 */
async function ownerLockPreimage(client: ccc.Client, lock: ccc.Script, cells: ccc.Cell[], hash: ccc.Hex): Promise<ccc.Script | undefined> {
  const among = async (txHash: ccc.Hex) => {
    const inputs = (await client.getTransaction(txHash))?.transaction.inputs ?? [];
    for (const i of inputs.slice(0, 32)) {
      const spent = await client.getCell(i.previousOutput);
      if (spent?.cellOutput.lock.hash() === hash) return spent.cellOutput.lock;
    }
    return undefined;
  };
  const seen = new Set<ccc.Hex>();
  for (const cell of cells) {
    if (seen.has(cell.outPoint.txHash)) continue;
    seen.add(cell.outPoint.txHash);
    const found = await among(cell.outPoint.txHash);
    if (found) return found;
  }
  // A node that cannot list the lock's history leaves the owner unknown, as before.
  let history: AsyncIterator<{ txHash: ccc.Hex; cells: { isInput: boolean }[] }>;
  try {
    history = client.findTransactionsByLock(lock, null, true, "asc", OPENING_SCAN_PAGE)[Symbol.asyncIterator]();
  } catch {
    return undefined;
  }
  try {
    for (let read = 0; read < OPENING_SCAN; read++) {
      let next: IteratorResult<{ txHash: ccc.Hex; cells: { isInput: boolean }[] }>;
      try {
        next = await history.next();
      } catch {
        return undefined;
      }
      if (next.done) return undefined;
      const t = next.value;
      if (!t.cells.some((c) => !c.isInput) || seen.has(t.txHash)) continue;
      seen.add(t.txHash);
      const found = await among(t.txHash);
      if (found) return found;
    }
    return undefined;
  } finally {
    // Stop the listing: no further page is requested.
    await history.return?.(undefined).catch(() => {});
  }
}
