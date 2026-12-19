import { describe, expect, it } from "vitest";
import { addBorn, bornBlock, bornMissing, describeWait, meterHeld, meterWait, spendWait, type BornBlocks } from "./interval";

describe("spendWait: the rate limit's countdown", () => {
  it("a cell confirmed in the tip block waits the whole interval", () => {
    expect(spendWait(24n, 1000n, [1000n])).toEqual({ kind: "wait", blocks: 24n });
  });

  it("one block short of the interval still waits; exactly at it, the spend may go (tip - born >= minInterval, as matureCells)", () => {
    expect(spendWait(24n, 1023n, [1000n])).toEqual({ kind: "wait", blocks: 1n });
    expect(spendWait(24n, 1024n, [1000n])).toEqual({ kind: "ready" });
    expect(spendWait(24n, 5000n, [1000n])).toEqual({ kind: "ready" });
  });

  it("an unknown tip, or no rate limit, leaves the button as it was", () => {
    expect(spendWait(24n, undefined, [1000n])).toEqual({ kind: "unknown" });
    expect(spendWait(0n, 1000n, [1000n])).toEqual({ kind: "unknown" });
    expect(spendWait(0n, undefined, [undefined])).toEqual({ kind: "unknown" });
  });

  it("no cells, or none whose block could be found, is unknown too", () => {
    expect(spendWait(24n, 1000n, [])).toEqual({ kind: "unknown" });
    expect(spendWait(24n, 1000n, [null, null])).toEqual({ kind: "unknown" });
  });

  it("checks while a cell's block is being looked up", () => {
    expect(spendWait(24n, 1000n, [990n, undefined])).toEqual({ kind: "checking" });
  });

  it("waits for the youngest cell, and leaves out one whose lookup failed", () => {
    expect(spendWait(24n, 1010n, [900n, 1000n])).toEqual({ kind: "wait", blocks: 14n });
    expect(spendWait(24n, 1010n, [null, 1000n])).toEqual({ kind: "wait", blocks: 14n });
    expect(spendWait(24n, 1010n, [900n, null])).toEqual({ kind: "ready" });
  });

  it("a cell the tip is still behind (another RPC host) waits longer, never less", () => {
    expect(spendWait(24n, 998n, [1000n])).toEqual({ kind: "wait", blocks: 26n });
  });
});

describe("the cells' blocks, looked up until they are known", () => {
  // Found live on testnet, 17 Dec: the first lookup ran while the opening was still
  // pending, its "no block" was kept for good, and the countdown never showed.
  it("a cell first seen while its transaction is pending still gets its countdown once committed", () => {
    let born: BornBlocks = new Map();
    const look = (tx: Parameters<typeof bornBlock>[0]) => {
      for (const h of bornMissing(["0xa"], born)) born = addBorn(born, [[h, bornBlock(tx)]]);
      return spendWait(24n, 1000n, [born.get("0xa")]);
    };
    expect(look({ status: "pending" })).toEqual({ kind: "checking" });
    expect(look({ status: "proposed" })).toEqual({ kind: "checking" });
    expect(look({ status: "committed", blockNumber: 999n })).toEqual({ kind: "wait", blocks: 23n });
    expect(bornMissing(["0xa"], born)).toEqual([]);
  });

  it("a failed lookup is left out, and tried again", () => {
    const born = addBorn(new Map(), [["0xa", null]]);
    expect(spendWait(24n, 1000n, [born.get("0xa")])).toEqual({ kind: "unknown" });
    expect(bornMissing(["0xa"], born)).toEqual(["0xa"]);
    expect(addBorn(born, [["0xa", 990n]]).get("0xa")).toBe(990n);
  });

  it("a transaction the node does not know, or refused, counts as failed", () => {
    expect(bornBlock(undefined)).toBeNull();
    expect(bornBlock({ status: "rejected" })).toBeNull();
    expect(bornBlock({ status: "sent" })).toBeNull();
  });

  it("a late answer never replaces a block already found", () => {
    const born = addBorn(new Map(), [["0xa", 990n]]);
    expect(addBorn(born, [["0xa", null]]).get("0xa")).toBe(990n);
    expect(addBorn(born, [["0xa", undefined]]).get("0xa")).toBe(990n);
  });
});

describe("describeWait", () => {
  it("says blocks and about how many minutes, rounded up", () => {
    expect(describeWait(24n)).toBe("next payment in 24 blocks (~4 min)");
    expect(describeWait(1n)).toBe("next payment in 1 block (~1 min)");
    expect(describeWait(7n)).toBe("next payment in 7 blocks (~2 min)");
  });
});

describe("meterWait: the countdown for /listen's meter, which pays with no button", () => {
  it("with a rate limit, a wait it cannot tell yet holds the meter, as checking", () => {
    expect(meterWait(24n, { kind: "unknown" })).toEqual({ kind: "checking" });
    expect(meterHeld(meterWait(24n, spendWait(24n, undefined, [1000n])))).toBe(true); // tip unknown
    expect(meterHeld(meterWait(24n, spendWait(24n, 1000n, [])))).toBe(true); // no cells yet
  });

  it("with a rate limit, it pays only once the countdown is over", () => {
    expect(meterHeld(meterWait(24n, spendWait(24n, 1023n, [1000n])))).toBe(true);
    expect(meterHeld(meterWait(24n, spendWait(24n, 1000n, [990n, undefined])))).toBe(true);
    expect(meterHeld(meterWait(24n, spendWait(24n, 1024n, [1000n])))).toBe(false);
  });

  it("without a rate limit, nothing changes: it pays as before", () => {
    for (const m of [undefined, 0n]) {
      expect(meterWait(m, { kind: "unknown" })).toEqual({ kind: "unknown" });
      expect(meterHeld(meterWait(m, spendWait(0n, 1000n, [1000n])))).toBe(false);
    }
  });
});
