/**
 * Differential fuzzing of the session lock against an independent model of its
 * documented rules (test/fuzz/harness.ts `model`), in the real CKB-VM.
 *
 * 1. Random transactions around one session lock: random args (valid layouts,
 *    boundary-heavy numbers), random group inputs (capacities, types, data
 *    lengths, since values), random outputs under the locks that matter. The lock
 *    must return exactly the model's code.
 * 2. Random args bytes of random length: the lock must give a defined error code
 *    (never a VM fault), and the model's code.
 *
 * Seeded: FUZZ_SEED and FUZZ_SCALE in the environment change the run; a failure
 * names the seed of its case, which `FUZZ_SEED=<seed> FUZZ_ONE=1` replays alone.
 */
import { ccc } from "@ckb-ccc/core";
import { describe, expect, it } from "vitest";
import { CKB, Cells, compare, DEPLOYMENT, Rng, SCALE, SEED, skipLock } from "./fuzz/harness.js";
import { KEY, OWNER, randomArgsCase, randomTxCase, u64le, withSince } from "./fuzz/cases.js";

const ONE = !!process.env.FUZZ_ONE;

async function sweep(name: string, base: number, count: number, make: (seed: number) => Promise<{ cells: Cells; tx: ccc.Transaction }>) {
  const failures: string[] = [];
  const codes = new Map<number, number>();
  const seeds = ONE ? [SEED] : Array.from({ length: count }, (_, i) => base + i);
  for (const seed of seeds) {
    const { cells, tx } = await make(seed);
    const { problems, runs } = await compare(cells, tx);
    for (const r of runs) codes.set(r.code, (codes.get(r.code) ?? 0) + 1);
    if (problems.length) failures.push(`${name} seed ${seed}: ${problems.join("; ")}`);
  }
  return { failures, codes };
}

describe.skipIf(skipLock)("session lock, differential fuzzing against the documented rules", () => {
  it("random transactions: the lock returns the model's code", { timeout: 300_000 }, async () => {
    const { failures, codes } = await sweep("tx", SEED, Math.round(1200 * SCALE), randomTxCase);
    console.log("tx fuzz codes:", Object.fromEntries([...codes].sort((a, b) => a[0] - b[0])));
    expect(failures).toEqual([]);
    // The generator must reach every rule, or the property says little.
    if (!ONE) for (const c of [0, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20]) if (c !== 10) expect(codes.get(c) ?? 0).toBeGreaterThan(0);
  });

  it("random args bytes: only defined codes, never a VM fault", { timeout: 300_000 }, async () => {
    const { failures, codes } = await sweep("args", SEED + 1_000_000, Math.round(400 * SCALE), randomArgsCase);
    console.log("args fuzz codes:", Object.fromEntries([...codes].sort((a, b) => a[0] - b[0])));
    expect(failures).toEqual([]);
    if (!ONE) for (const c of [0, 10, 11]) expect(codes.get(c) ?? 0).toBeGreaterThan(0);
  });

  it("finding (info): under hash_type data (CKB-VM version 0) the lock faults before running, owner mode included", async () => {
    // Minimal case: owner mode, which must accept anything. Under data2 and data1 it does.
    const r = new Rng(1);
    const cells = new Cells(r);
    const args = ccc.bytesConcat(OWNER.hash(), KEY.hash(), u64le(100n * CKB), u64le(0n));
    const results: Record<string, number> = {};
    for (const hashType of ["data2", "data1", "data"] as const) {
      const session = ccc.Script.from({ codeHash: DEPLOYMENT.codeHash, hashType, args: ccc.hexFrom(args) });
      const tx = ccc.Transaction.default();
      for (const lock of [session, OWNER]) tx.inputs.push(withSince(cells.add({ lock, capacity: 200n * CKB }), 0n));
      tx.outputs.push(ccc.CellOutput.from({ lock: OWNER, capacity: 400n * CKB }));
      tx.outputsData.push("0x");
      const [run] = await cells.run(tx);
      results[hashType] = run.code;
      if (hashType === "data") expect(run.stdout).toMatch(/memory error: write on executable page/);
    }
    expect(results).toEqual({ data2: 0, data1: 0, data: Number.NaN });
  });
});
