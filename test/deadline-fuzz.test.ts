/**
 * Fuzzing for the deadline return path (docs/design/deadline-revoke.md, "Test
 * plan", "Fuzz model"), in the real CKB-VM.
 *
 * 1. Differential, old against new binary: the generators of
 *    test/property-fuzz.test.ts on legacy lengths (80/112/128/160, and any other
 *    length but the four deadline ones). The 2.6.0 binary (0xab41…) and the new one must
 *    return the same code for every group of every case.
 * 2. The new binary against the model (test/fuzz/harness.ts `model`, return mode
 *    written from the design's R1-R5): random transactions whose args often carry
 *    a deadline (well formed or not), with sinces around it and return-shaped
 *    outputs; and random args bytes over all lengths, the four deadline layouts
 *    and their neighbours included.
 *
 * Seeded like property-fuzz (FUZZ_SEED, FUZZ_SCALE, FUZZ_ONE).
 */
import { ccc } from "@ckb-ccc/core";
import { describe, expect, it } from "vitest";
import { KEY, OWNER, randomArgsCase, randomReturnCase, randomTxCase } from "./fuzz/cases.js";
import { REVOKE_FEE_CAP } from "../src/lock.js";
import { type Cells, compare, NEW_LOCK_CODE, PREVIOUS_LOCK_CODE, SCALE, SEED, skipNewLock } from "./fuzz/harness.js";

const ONE = !!process.env.FUZZ_ONE;
const DEADLINE_LENGTHS = new Set([88, 120, 136, 168]);

/** The args length of the session group of a case (the first input under the store's code). */
function sessionArgsLength(cells: Cells, tx: ccc.Transaction): number {
  for (const i of tx.inputs) {
    const lock = cells.get(i.previousOutput)!.cellOutput.lock;
    if (cells.isSessionLock(lock)) return ccc.bytesFrom(lock.args).length;
  }
  return -1;
}

// Skipped without the 2.6.0 binary, REQUIRE_LOCK_TESTS or not: CI builds only the current source.
describe.skipIf(!PREVIOUS_LOCK_CODE || skipNewLock)("deadline revoke: old and new binary agree on legacy args", () => {
  for (const [name, make, base, count] of [
    ["random transactions", randomTxCase, SEED + 7_000_000, 600],
    ["random args bytes", randomArgsCase, SEED + 8_000_000, 300],
  ] as const) {
    it(`${name}: same code from both binaries, every group`, { timeout: 300_000 }, async () => {
      // Two different binaries, or the comparison says nothing (it did from the 8 Dec deploy to 17 Dec 2026).
      expect(PREVIOUS_LOCK_CODE!.codeHash).not.toBe(NEW_LOCK_CODE!.codeHash);
      const failures: string[] = [];
      const codes = new Map<number, number>();
      let compared = 0;
      const seeds = ONE ? [SEED] : Array.from({ length: Math.round(count * SCALE) }, (_, i) => base + i);
      for (const seed of seeds) {
        const old = await make(seed, { lockCode: PREVIOUS_LOCK_CODE! });
        if (DEADLINE_LENGTHS.has(sessionArgsLength(old.cells, old.tx))) continue; // the one place they differ by design
        const neu = await make(seed, { lockCode: NEW_LOCK_CODE! });
        const a = await old.cells.run(old.tx);
        const b = await neu.cells.run(neu.tx);
        compared++;
        const ca = a.map((r) => r.code);
        const cb = b.map((r) => r.code);
        for (const c of ca) codes.set(c, (codes.get(c) ?? 0) + 1);
        if (JSON.stringify(ca) !== JSON.stringify(cb)) failures.push(`seed ${seed}: old ${ca.join(",")} != new ${cb.join(",")}`);
        if (cb.some((c) => Number.isNaN(c))) failures.push(`seed ${seed}: new binary crashed`);
      }
      expect(failures).toEqual([]);
      if (!ONE) {
        expect(compared).toBeGreaterThan(seeds.length * 0.9);
        expect([...codes.keys()].length).toBeGreaterThan(name === "random transactions" ? 10 : 2);
      }
    });
  }
});

describe.skipIf(skipNewLock)("deadline revoke: the new binary against the model", () => {
  for (const [name, make, base, count, minReturns, mustReach] of [
    ["random transactions with deadlines", (seed: number) => randomTxCase(seed, { lockCode: NEW_LOCK_CODE!, deadline: true }), SEED + 9_000_000, 1500, 10, [0, 11, 12, 14, 15, 18, 21, 22, 23, 24]],
    ["near-valid returns, one perturbation", (seed: number) => randomReturnCase(seed, { lockCode: NEW_LOCK_CODE! }), SEED + 11_000_000, 800, 300, [0, 18, 19, 21, 22, 23, 24]],
  ] as const) {
    it(`${name}: the lock returns the model's code; accepted returns hold the invariants`, { timeout: 300_000 }, async () => {
    const failures: string[] = [];
    let returns = 0;
    const codes = new Map<number, number>();
    const seeds = ONE ? [SEED] : Array.from({ length: Math.round(count * SCALE) }, (_, i) => base + i);
    for (const seed of seeds) {
      const { cells, tx } = await make(seed);
      const { problems, runs } = await compare(cells, tx);
      for (const r of runs) codes.set(r.code, (codes.get(r.code) ?? 0) + 1);
      if (problems.length) failures.push(`seed ${seed}: ${problems.join("; ")}`);
      // From the transaction, not the model: an accepted group with neither owner nor key
      // input (a return) spends only its own cells into one owner output, fee within the cap.
      const inputLocks = tx.inputs.map((i) => cells.get(i.previousOutput)!.cellOutput.lock);
      if (!inputLocks.some((l) => l.eq(OWNER) || l.eq(KEY))) {
        for (const r of runs.filter((x) => x.code === 0)) {
          returns++;
          const own = inputLocks.every((l) => l.hash() === r.lockHash);
          const spent = tx.inputs.reduce((s, i) => s + cells.get(i.previousOutput)!.cellOutput.capacity, 0n);
          const oneOwnerOutput = tx.outputs.length === 1 && tx.outputs[0].lock.eq(OWNER);
          const fee = oneOwnerOutput ? spent - tx.outputs[0].capacity : -1n;
          if (!own || !oneOwnerOutput || fee > REVOKE_FEE_CAP) failures.push(`seed ${seed}: accepted return breaks an invariant`);
        }
      }
    }
    expect(failures).toEqual([]);
    if (!ONE) expect(returns).toBeGreaterThanOrEqual(minReturns * SCALE);
    // Every return-mode outcome (and, for the broad generator, the session-mode ones) must be reached.
    if (!ONE) for (const c of mustReach) expect(codes.get(c) ?? 0, `code ${c}`).toBeGreaterThan(0);
    });
  }

  it("random args bytes, deadline lengths and neighbours included: only defined codes, the model's", { timeout: 300_000 }, async () => {
    const failures: string[] = [];
    const codes = new Map<number, number>();
    const seeds = ONE ? [SEED] : Array.from({ length: Math.round(500 * SCALE) }, (_, i) => SEED + 10_000_000 + i);
    for (const seed of seeds) {
      const { cells, tx } = await randomArgsCase(seed, { lockCode: NEW_LOCK_CODE!, deadline: true });
      const { problems, runs } = await compare(cells, tx);
      for (const r of runs) codes.set(r.code, (codes.get(r.code) ?? 0) + 1);
      if (problems.length) failures.push(`seed ${seed}: ${problems.join("; ")}`);
    }
    expect(failures).toEqual([]);
    if (!ONE) for (const c of [0, 10, 11]) expect(codes.get(c) ?? 0, `code ${c}`).toBeGreaterThan(0);
  });
});
