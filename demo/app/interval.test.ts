import { describe, expect, it } from "vitest";
import { describeWait, spendWait } from "./interval";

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

describe("describeWait", () => {
  it("says blocks and about how many minutes, rounded up", () => {
    expect(describeWait(24n)).toBe("next payment in 24 blocks (~4 min)");
    expect(describeWait(1n)).toBe("next payment in 1 block (~1 min)");
    expect(describeWait(7n)).toBe("next payment in 7 blocks (~2 min)");
  });
});
