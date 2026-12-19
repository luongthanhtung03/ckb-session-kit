import { ccc } from "@ckb-ccc/core";
import { checkPlacement, placementMemo, type PlaceBoard, type Placement } from "ckb-session-kit";

/**
 * Reads the board from the chain: every transaction on the board's lock, kept
 * if it is a paid placement (`checkPlacement`). No server, no database. The
 * library does the checking; this file does the fetching.
 */

/** A placement has a handful of inputs; more is not one, and costs RPC calls to resolve. */
const MAX_INPUTS = 16;
/** Transactions resolved at once. */
const PARALLEL = 8;
const NO_END = 0xffff_ffff_ffff_ffffn;

/**
 * How deep a block must be before the board treats it as final. A reorganisation
 * (the node switching to a heavier fork) can orphan the last few blocks, or move
 * their transactions to other heights. Above this depth nothing is kept between
 * polls: every poll lists those blocks afresh, so a placement from an orphaned
 * block disappears and one re-included elsewhere takes its new position (the
 * board is last-write-wins in chain order). 12 blocks is about two minutes on CKB.
 */
export const REORG_DEPTH = 12n;

/** What has been read so far, kept between polls so each poll fetches only what is new. */
export interface BoardScan {
  /** What the board shows: `confirmed` and the placements in the blocks above it, as of the last poll. */
  placements: Placement[];
  /** Placements at least `REORG_DEPTH` blocks deep when read: final, never listed again. */
  confirmed: Placement[];
  /**
   * Verdicts on the transactions above the confirmed blocks, by hash: the pixels
   * of a placement, or null for one that is definitely not one. A transaction's
   * content and inputs do not change when a reorg moves it, so a verdict stands;
   * only its position is read again on every poll.
   */
  known: Map<string, Placement["pixels"] | null>;
  /**
   * In a confirmed block, listed by the indexer, but get_transaction gave no answer
   * yet (the other RPC host may be a block behind): asked again on every poll until it answers.
   */
  missed: TxRecord[];
  /** The first block not confirmed: every poll lists from here. */
  fromBlock: bigint;
}

export const emptyScan = (): BoardScan => ({ placements: [], confirmed: [], known: new Map(), missed: [], fromBlock: 0n });

export type TxRecord = { txHash: ccc.Hex; blockNumber: bigint; txIndex: bigint; cells: { isInput: boolean }[] };

/**
 * `scan` plus what is on-chain now. A failure leaves `scan` as it was, to retry.
 *
 * Blocks at least `REORG_DEPTH` below the tip are confirmed: their placements are
 * kept and those blocks are not listed again. The blocks above are re-derived
 * from the indexer on every poll (verdicts are cached, positions are not), so a
 * reorg there is followed on the next poll. A confirmed transaction the node gave
 * no answer about is kept in `missed` and asked about again next poll (audit, 31 Oct);
 * an unconfirmed one is listed again anyway.
 */
export async function scanBoard(client: ccc.Client, boardLock: ccc.Script, board: PlaceBoard, scan: BoardScan): Promise<BoardScan> {
  // Read before listing: blocks up to `settled` were final before the listing started.
  // A lower tip (the other RPC host, a block behind) only confirms less. The listing
  // comes from the indexer, so a block counts only once the indexer has it too:
  // confirming a block the indexer has not reached would skip its placements for good.
  const settled = (await listedTip(client)) - REORG_DEPTH;
  const listed: TxRecord[] = [];
  const queued = new Set<string>();
  for await (const rec of client.findTransactions(
    {
      script: boardLock,
      scriptType: "lock",
      scriptSearchMode: "exact",
      filter: { blockRange: [scan.fromBlock, NO_END] },
      groupByTransaction: true,
    },
    "asc",
    100,
  )) {
    if (queued.has(rec.txHash)) continue;
    queued.add(rec.txHash);
    listed.push(rec);
  }
  // `missed` lies below `fromBlock`, so it is never listed again: ask about it as well.
  const records = [...(scan.missed ?? []).filter((r) => !queued.has(r.txHash)), ...listed];

  const verdicts = new Map<string, Placement["pixels"] | null | typeof MISSED>();
  const unknown: TxRecord[] = [];
  for (const rec of records) {
    const known = scan.known?.get(rec.txHash);
    if (known !== undefined) verdicts.set(rec.txHash, known);
    // A top-up spends one of the board's cells; a transaction that only creates them (setup) places nothing.
    else if (!rec.cells.some((c) => c.isInput)) verdicts.set(rec.txHash, null);
    else unknown.push(rec);
  }
  for (let i = 0; i < unknown.length; i += PARALLEL) {
    const batch = unknown.slice(i, i + PARALLEL);
    const found = await Promise.all(batch.map((r) => readPixels(client, r, boardLock, board)));
    found.forEach((p, j) => verdicts.set(batch[j].txHash, p));
  }

  const next: BoardScan = {
    placements: [],
    confirmed: [...(scan.confirmed ?? [])],
    known: new Map(),
    missed: [],
    fromBlock: scan.fromBlock > settled + 1n ? scan.fromBlock : settled + 1n,
  };
  const recent: Placement[] = [];
  for (const rec of records) {
    const v = verdicts.get(rec.txHash)!;
    // Final means below the new floor, not `<= settled`: `fromBlock` never goes down but
    // `settled` does (a lower tip), and a `missed` record below the old floor is never
    // listed again, so judging it against a lower `settled` would drop it for good (review, 19 Dec).
    const final = rec.blockNumber < next.fromBlock;
    if (v === MISSED) {
      if (final) next.missed.push(rec);
      continue;
    }
    if (!final) next.known.set(rec.txHash, v);
    if (!v) continue;
    const placement = { txHash: rec.txHash, blockNumber: rec.blockNumber, txIndex: Number(rec.txIndex), pixels: v };
    (final ? next.confirmed : recent).push(placement);
  }
  next.placements = [...next.confirmed, ...recent];
  return next;
}

/**
 * The highest block both the node and its indexer have: the lower of `getTip`
 * and `get_indexer_tip`. A client without a JSON-RPC requestor (a test double)
 * gives the node's tip only. A failed indexer call fails the poll, to retry.
 */
export async function listedTip(client: ccc.Client): Promise<bigint> {
  const nodeTip = await client.getTip();
  const requestor = (client as { requestor?: { request(method: string, params: unknown[]): Promise<unknown> } }).requestor;
  if (!requestor) return nodeTip;
  const res = (await requestor.request("get_indexer_tip", [])) as { block_number?: string } | null;
  // No indexer tip yet (an empty indexer): nothing is listed, so nothing may be confirmed.
  if (!res?.block_number) return REORG_DEPTH - 1n;
  const indexerTip = BigInt(res.block_number);
  return indexerTip < nodeTip ? indexerTip : nodeTip;
}

/** No answer about the transaction yet: ask again on the next poll. */
const MISSED = Symbol("missed");

/** The placement's pixels, null when the transaction is definitely not one, or MISSED. */
async function readPixels(
  client: ccc.Client,
  rec: TxRecord,
  boardLock: ccc.Script,
  board: PlaceBoard,
): Promise<Placement["pixels"] | null | typeof MISSED> {
  const res = await client.getTransaction(rec.txHash);
  // The indexer listed it, so it is committed: no answer, or another, is the node asked lagging.
  if (!res || res.status !== "committed") return MISSED;
  const tx = res.transaction;
  // Cheap checks first, before resolving any input over RPC.
  if (tx.inputs.length > MAX_INPUTS || !placementMemo(tx, board)) return null;
  const cells = await Promise.all(tx.inputs.map((input) => client.getCell(input.previousOutput)));
  if (cells.some((c) => !c)) return MISSED;
  const check = checkPlacement(tx, cells.map((c) => c!.cellOutput), boardLock, board);
  return check.ok ? check.pixels : null;
}
