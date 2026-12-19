/**
 * The board reader across chain reorganisations (review, 17 Dec). A mocked chain:
 * blocks of transactions on the board's lock, which a test can rewrite below the
 * tip as a reorg would. Before the fix a placement from an orphaned block stayed
 * on the board, and one re-included at another height kept its old position.
 */
import { ccc } from "@ckb-ccc/core";
import { describe, expect, it } from "vitest";
import { applyPlacements, encodePlacement, PLACE_BOARD, type Pixel } from "../../../src/place.js";
import { emptyScan, listedTip, REORG_DEPTH, scanBoard, type BoardScan } from "./chain";

const CKB = 100_000_000n;
const board = PLACE_BOARD;
const script = (b: string, args = "0x01") => ccc.Script.from({ codeHash: "0x" + b.repeat(32), hashType: "type", args });
const boardLock = script("bb");
const session = script("dd");
const key = ccc.Script.from({
  codeHash: "0x9bd7e06f3ecf4be0f2fcd2188b23f1b9fcc88e5d4b65a8637b17723bbda3cce8",
  hashType: "type",
  args: "0x" + "ee".repeat(20),
});
const inputCells = [
  { lock: session, capacity: 200n * CKB },
  { lock: boardLock, capacity: 61n * CKB },
  { lock: key, capacity: 100n * CKB },
];

/** A paid placement of `pixels` (as in test/place.test.ts), told apart by `n`. */
function placementTx(n: number, pixels: Pixel[]) {
  const tx = ccc.Transaction.from({
    inputs: inputCells.map((_, i) => ({ previousOutput: { txHash: ccc.hexFrom(new Uint8Array(32).fill(n)), index: i } })),
    outputs: [
      { lock: boardLock, capacity: 61n * CKB + board.price * BigInt(pixels.length) },
      { lock: session, capacity: 199n * CKB },
      { lock: key, capacity: 100n * CKB - 1000n },
    ],
    outputsData: ["0x", "0x", "0x"],
  });
  tx.setWitnessArgsAt(2, { inputType: encodePlacement(pixels, board), lock: "0x" + "00".repeat(65) });
  return tx;
}

/** A chain the reader polls: `blocks[n]` lists the transactions of block n, in block order. */
function mockChain() {
  const txs = new Map<string, ccc.Transaction>();
  const chain = {
    tip: 0n,
    /** The indexer's tip when it lags the node; undefined = in step (and no requestor, as before). */
    indexerTip: undefined as bigint | undefined,
    blocks: new Map<bigint, ccc.Hex[]>(),
    getTransactionCalls: 0,
    /** Transactions get_transaction gives no answer about (a lagging RPC host). */
    unanswered: new Set<string>(),
    add(n: number, pixels: Pixel[]): ccc.Hex {
      const tx = placementTx(n, pixels);
      txs.set(tx.hash(), tx);
      return tx.hash();
    },
  };
  const client = {
    getTip: async () => chain.tip,
    get requestor() {
      if (chain.indexerTip === undefined) return undefined;
      return { request: async (m: string) => (m === "get_indexer_tip" ? { block_number: "0x" + chain.indexerTip!.toString(16) } : null) };
    },
    async *findTransactions(key: { filter: { blockRange: [bigint, bigint] } }) {
      const from = key.filter.blockRange[0];
      for (const n of [...chain.blocks.keys()].sort((a, b) => (a < b ? -1 : 1))) {
        if (n < from || n > (chain.indexerTip ?? chain.tip)) continue;
        for (const [i, txHash] of chain.blocks.get(n)!.entries()) {
          yield { txHash, blockNumber: n, txIndex: BigInt(i), cells: [{ isInput: true }] };
        }
      }
    },
    getTransaction: async (hash: ccc.Hex) => {
      chain.getTransactionCalls++;
      if (chain.unanswered.has(hash)) return undefined;
      const transaction = txs.get(hash);
      return transaction && { status: "committed", transaction };
    },
    getCell: async (outPoint: ccc.OutPoint) => ({ cellOutput: ccc.CellOutput.from(inputCells[Number(outPoint.index)]) }),
  };
  return { chain, client: client as unknown as ccc.Client };
}

const colourAt = (scan: BoardScan, x: number, y: number) => applyPlacements(scan.placements, board)[y * board.width + x]?.colour;

describe("scanBoard across a reorg", () => {
  it("drops a placement whose block was orphaned and not re-included", async () => {
    const { chain, client } = mockChain();
    const a = chain.add(1, [{ x: 0, y: 0, colour: 3 }]);
    const b = chain.add(2, [{ x: 1, y: 1, colour: 5 }]);
    chain.blocks.set(100n, [a]);
    chain.blocks.set(105n, [b]);
    chain.tip = 106n;
    const first = await scanBoard(client, boardLock, board, emptyScan());
    expect(colourAt(first, 1, 1)).toBe(5);

    // Block 105 is orphaned; the new fork's 105 and 106 do not carry `b`.
    chain.blocks.delete(105n);
    chain.tip = 107n;
    const second = await scanBoard(client, boardLock, board, first);
    expect(colourAt(second, 1, 1)).toBeUndefined();
    expect(colourAt(second, 0, 0)).toBe(3);
    expect(second.placements.map((p) => p.txHash)).toEqual([a]);
  });

  it("orders a transaction re-included at a new height by its new position", async () => {
    const { chain, client } = mockChain();
    // Two writes to the same pixel: red at block 200, then blue at block 201.
    const red = chain.add(1, [{ x: 2, y: 2, colour: 1 }]);
    const blue = chain.add(2, [{ x: 2, y: 2, colour: 2 }]);
    chain.blocks.set(200n, [red]);
    chain.blocks.set(201n, [blue]);
    chain.tip = 202n;
    const first = await scanBoard(client, boardLock, board, emptyScan());
    expect(colourAt(first, 2, 2)).toBe(2);
    const reads = chain.getTransactionCalls;

    // Reorg: on the new fork blue lands at 201 and red is re-included later, at 203.
    chain.blocks.delete(200n);
    chain.blocks.set(203n, [red]);
    chain.tip = 204n;
    const second = await scanBoard(client, boardLock, board, first);
    expect(colourAt(second, 2, 2)).toBe(1);
    expect(second.placements.find((p) => p.txHash === red)?.blockNumber).toBe(203n);
    // The verdicts are kept: the transactions are not fetched again, only re-listed.
    expect(chain.getTransactionCalls).toBe(reads);
  });

  it("orders by position within a block after a reorg swaps two transactions", async () => {
    const { chain, client } = mockChain();
    const one = chain.add(1, [{ x: 3, y: 3, colour: 7 }]);
    const two = chain.add(2, [{ x: 3, y: 3, colour: 8 }]);
    chain.blocks.set(300n, [one, two]);
    chain.tip = 301n;
    const first = await scanBoard(client, boardLock, board, emptyScan());
    expect(colourAt(first, 3, 3)).toBe(8);
    chain.blocks.set(300n, [two, one]);
    const second = await scanBoard(client, boardLock, board, first);
    expect(colourAt(second, 3, 3)).toBe(7);
  });

  it("confirms blocks REORG_DEPTH below the tip and stops listing them", async () => {
    const { chain, client } = mockChain();
    const old = chain.add(1, [{ x: 4, y: 4, colour: 9 }]);
    const fresh = chain.add(2, [{ x: 5, y: 5, colour: 10 }]);
    chain.blocks.set(10n, [old]);
    chain.blocks.set(30n, [fresh]);
    chain.tip = 30n + REORG_DEPTH - 1n; // 30 is not deep enough yet
    const scan = await scanBoard(client, boardLock, board, emptyScan());
    expect(scan.confirmed.map((p) => p.txHash)).toEqual([old]);
    expect(scan.fromBlock).toBe(chain.tip - REORG_DEPTH + 1n);
    expect([...scan.known.keys()]).toEqual([fresh]);
    expect(scan.placements.map((p) => p.txHash)).toEqual([old, fresh]);

    // A reorg deeper than REORG_DEPTH is not followed: a confirmed placement stays.
    chain.blocks.delete(10n);
    chain.tip += 1n;
    const next = await scanBoard(client, boardLock, board, scan);
    expect(next.confirmed.map((p) => p.txHash)).toEqual([old, fresh]);
    expect(next.known.size).toBe(0);
  });

  it("never un-confirms when the node asked reports a lower tip", async () => {
    const { chain, client } = mockChain();
    chain.blocks.set(50n, [chain.add(1, [{ x: 6, y: 6, colour: 11 }])]);
    chain.tip = 100n;
    const scan = await scanBoard(client, boardLock, board, emptyScan());
    chain.tip = 90n; // the other RPC host, behind
    const next = await scanBoard(client, boardLock, board, scan);
    expect(next.fromBlock).toBe(scan.fromBlock);
    expect(next.placements).toEqual(scan.placements);
  });

  /** A placement at block 88, missed at tip 100 (settled = 88), so it lies below the new fromBlock 89. */
  async function missedAt88() {
    const { chain, client } = mockChain();
    const tx = chain.add(1, [{ x: 9, y: 9, colour: 14 }]);
    chain.blocks.set(88n, [tx]);
    chain.tip = 100n;
    chain.unanswered.add(tx); // get_transaction has no answer yet (the other host lags)
    const first = await scanBoard(client, boardLock, board, emptyScan());
    expect(first.fromBlock).toBe(89n);
    expect(first.missed.map((r) => r.txHash)).toEqual([tx]);
    chain.tip = 99n; // the next poll asks the other host, a block behind: settled = 87
    return { chain, client, tx, first };
  }

  it("confirms a missed placement that answers when the next poll reads a lower tip (review, 19 Dec)", async () => {
    const { chain, client, tx, first } = await missedAt88();
    chain.unanswered.delete(tx);
    const second = await scanBoard(client, boardLock, board, first);
    expect(second.confirmed.map((p) => p.txHash)).toEqual([tx]);
    expect(second.missed).toEqual([]);
    expect(colourAt(second, 9, 9)).toBe(14);
    // Kept on later polls, at either tip: not shown once and then lost.
    const third = await scanBoard(client, boardLock, board, second);
    chain.tip = 101n;
    const fourth = await scanBoard(client, boardLock, board, third);
    expect(colourAt(third, 9, 9)).toBe(14);
    expect(colourAt(fourth, 9, 9)).toBe(14);
  });

  it("keeps a still-missed placement in missed when the next poll reads a lower tip (review, 19 Dec)", async () => {
    const { chain, client, tx, first } = await missedAt88();
    const second = await scanBoard(client, boardLock, board, first);
    expect(second.fromBlock).toBe(89n);
    expect(second.missed.map((r) => r.txHash)).toEqual([tx]);
    chain.unanswered.delete(tx);
    const third = await scanBoard(client, boardLock, board, second);
    expect(colourAt(third, 9, 9)).toBe(14);
  });

  it("leaves the scan as it was when a poll fails", async () => {
    const { chain, client } = mockChain();
    chain.blocks.set(5n, [chain.add(1, [{ x: 7, y: 7, colour: 12 }])]);
    chain.tip = 6n;
    const scan = await scanBoard(client, boardLock, board, emptyScan());
    const before = structuredClone({ ...scan, known: [...scan.known] });
    (client as { getCell: unknown }).getCell = async () => {
      throw new Error("rpc down");
    };
    chain.blocks.set(6n, [chain.add(2, [{ x: 8, y: 8, colour: 13 }])]);
    await expect(scanBoard(client, boardLock, board, scan)).rejects.toThrow("rpc down");
    expect({ ...scan, known: [...scan.known] }).toEqual(before);
  });
});

describe("scanBoard with an indexer behind the node", () => {
  it("never confirms a block the indexer has not listed yet", async () => {
    const { chain, client } = mockChain();
    chain.tip = 100n;
    chain.indexerTip = 70n; // 30 blocks behind: node tip - REORG_DEPTH = 88 > 70
    const tx = chain.add(7, [{ x: 3, y: 4, colour: 5 }]);
    chain.blocks.set(80n, [tx]);
    expect(await listedTip(client)).toBe(70n);
    let scan = await scanBoard(client, boardLock, board, emptyScan());
    expect(colourAt(scan, 3, 4)).toBeUndefined();
    expect(scan.fromBlock).toBe(70n - REORG_DEPTH + 1n);
    chain.indexerTip = 100n; // caught up
    scan = await scanBoard(client, boardLock, board, scan);
    expect(colourAt(scan, 3, 4)).toBe(5);
  });

  it("confirms nothing while the indexer reports no tip", async () => {
    const { chain, client } = mockChain();
    chain.tip = 100n;
    chain.indexerTip = 0n;
    const scan = await scanBoard(client, boardLock, board, emptyScan());
    expect(scan.fromBlock).toBe(0n);
  });
});
