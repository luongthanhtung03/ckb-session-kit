/**
 * Return mode of the session lock (docs/design/deadline-revoke.md, rules R1-R5,
 * errors 21-24), run in the real CKB-VM against the new binary. Every attack of
 * docs/design/deadline-revoke-review.md that a transaction can express has a
 * case here, named by its number (A1 ... A28).
 *
 * ckb-testtool does not run consensus' since check: any since can go on an
 * input. That is what isolates the lock's half of the deadline proof ("since >=
 * D, same flags"); the node's half ("now >= since") is consensus, checked on
 * testnet.
 *
 * The rest of the suite (session mode, owner mode, on all eight lengths) runs in
 * test/session-lock.test.ts, once per binary and args variant.
 */
import { ccc } from "@ckb-ccc/core";
import { DEFAULT_SCRIPT_ALWAYS_SUCCESS, Resource, Verifier } from "ckb-testtool";
import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { DEADLINE_CAPABLE_BINARIES } from "../src/lock.js";
import { HOST_BUILD, PREVIOUS_BINARY, NEW_BINARY, NEW_CODE_HASH, NEW_IS_DEPLOYED, REQUIRE, newBinaryDeployment } from "./fixtures/lock-binaries.js";

const E = {
  BAD_ARGS: 10,
  NOT_AUTHORIZED: 11,
  OUTFLOW_EXCEEDED: 12,
  RATE_LIMITED: 14,
  CAPACITY_OVERFLOW: 15,
  TYPED_CELL: 18,
  TOKEN_DATA: 19,
  DEADLINE_NOT_REACHED: 21,
  RETURN_FOREIGN_INPUT: 22,
  RETURN_BAD_OUTPUT: 23,
  RETURN_FEE_EXCEEDED: 24,
} as const;

const CKB = 100_000_000n;
const CAP = 100_000n; // REVOKE_FEE_CAP in main.rs
const U64_MAX = (1n << 64n) - 1n;
const U128_MAX = (1n << 128n) - 1n;
const XUDT_BINARY = "test/fixtures/xudt_rce";

// since encodings (RFC 0017)
const block = (n: bigint) => n;
const timestamp = (s: bigint) => (0b10n << 61n) | s;
const epoch = (e: bigint, i: bigint, l: bigint) => (0b01n << 61n) | (l << 40n) | (i << 24n) | e;
const relative = (s: bigint) => (1n << 63n) | s;

const u64le = (v: bigint) => ccc.hexFrom(ccc.numLeToBytes(v, 8)).slice(2);
const u128le = (v: bigint) => ccc.hexFrom(ccc.numLeToBytes(v, 16)).slice(2);

type LockName = "session" | "owner" | "key" | "stranger" | "recipient" | "sibling" | "legacy";

interface Cell {
  lock: LockName;
  capacity: bigint;
  since?: bigint;
  /** Typed with the session's token, holding this amount (16-byte data unless `data` says otherwise). */
  token?: bigint;
  /** Typed with some other type script. */
  typed?: boolean;
  /** Raw cell data (hex, no 0x), overriding the amount encoding. */
  data?: string;
}

interface Shape {
  /** Raw deadline (since encoding); undefined = legacy layout (no deadline field). */
  deadline?: bigint;
  recipient?: boolean;
  /** A token session: most units per spend. */
  token?: bigint;
  maxPerTx?: bigint;
  minInterval?: bigint;
  /** Use the real xUDT binary for the token. */
  xudt?: boolean;
  /** Replace the args entirely (hex with 0x). */
  argsOverride?: string;
  witnesses?: string[];
}

type TtTransaction = Parameters<Resource["deployCell"]>[1];
type TtScript = Parameters<Resource["mockCell"]>[0];
const asTt = (s: ccc.Script) => s as unknown as TtScript;

function build(shape: Shape, inputs: Cell[], outputs: Cell[], binary = NEW_BINARY!) {
  const resource = Resource.default();
  const tx = ccc.Transaction.default() as unknown as TtTransaction;
  const always = resource.deployCell(ccc.hexFrom(readFileSync(DEFAULT_SCRIPT_ALWAYS_SUCCESS)), tx, false);
  const code = resource.deployCell(ccc.hexFrom(readFileSync(binary)), tx, false);
  const plain = (args: string) => ccc.Script.from({ codeHash: always.codeHash, hashType: always.hashType, args });
  const owner = plain("0x01");
  const key = plain("0x02");
  const recipient = plain("0x03");
  const stranger = plain("0x04");
  const otherType = plain("0x7070");
  let tokenType = plain("0x7171");
  if (shape.xudt) {
    const xudt = resource.deployCell(ccc.hexFrom(readFileSync(XUDT_BINARY)), tx, false);
    tokenType = ccc.Script.from({ codeHash: xudt.codeHash, hashType: xudt.hashType, args: stranger.hash() });
  }
  const argsOf = (s: Shape, maxPerTx: bigint) =>
    "0x" +
    owner.hash().slice(2) +
    key.hash().slice(2) +
    u64le(maxPerTx) +
    u64le(s.minInterval ?? 0n) +
    (s.token !== undefined ? tokenType.hash().slice(2) + u128le(s.token) : "") +
    (s.recipient ? recipient.hash().slice(2) : "") +
    (s.deadline !== undefined ? u64le(s.deadline) : "");
  const args = shape.argsOverride ?? argsOf(shape, shape.maxPerTx ?? 100n * CKB);
  const session = ccc.Script.from({ codeHash: code.codeHash, hashType: code.hashType, args });
  // A second session of the same owner: same deadline, other scope (another script group).
  const sibling = ccc.Script.from({ ...session, args: argsOf(shape, (shape.maxPerTx ?? 100n * CKB) + 1n) });
  // The same owner's session without a deadline field (a different group, legacy layout).
  const legacy = ccc.Script.from({ ...session, args: argsOf({ ...shape, deadline: undefined }, shape.maxPerTx ?? 100n * CKB) });
  const locks: Record<LockName, ccc.Script> = { session, owner, key, stranger, recipient, sibling, legacy };
  const typeOf = (c: Cell) => (c.typed ? asTt(otherType) : c.token !== undefined ? asTt(tokenType) : undefined);
  const dataOf = (c: Cell) => ccc.hexFrom("0x" + (c.data ?? (c.token !== undefined ? u128le(c.token) : "")));
  for (const c of inputs) {
    const input = Resource.createCellInput(resource.mockCell(asTt(locks[c.lock]), typeOf(c), dataOf(c), c.capacity));
    if (c.since !== undefined) input.since = c.since;
    tx.inputs.push(input);
  }
  for (const c of outputs) {
    tx.outputs.push(Resource.createCellOutput(asTt(locks[c.lock]), typeOf(c), c.capacity));
    tx.outputsData.push(dataOf(c));
  }
  if (shape.witnesses) tx.witnesses.push(...shape.witnesses.map((w) => ccc.hexFrom(w)));
  const hashes = Object.fromEntries(Object.entries(locks).map(([k, v]) => [k, v.hash()])) as Record<LockName, ccc.Hex>;
  return { verifier: Verifier.from(resource, tx), hashes, tokenHash: tokenType.hash() };
}

const codeOf = (r: { status: number | null; stdout: string; stderr: string }) => {
  if (r.status === 0) return 0;
  const m = (r.stdout + r.stderr).match(/Run result: (-?\d+)/);
  return m ? Number(m[1]) : Number.NaN;
};
/** Runs one lock group; returns its code and cycles. */
async function run(group: LockName, ...a: Parameters<typeof build>) {
  const { verifier, hashes } = build(...a);
  const results = await verifier.verify({ codeHash: hashes[group] });
  expect(results.length).toBe(1);
  const r = results[0];
  return { code: codeOf(r), cycles: r.status === 0 ? r.stdoutCycles : Number.NaN };
}
const ok = async (...a: Parameters<typeof build>) => {
  const { verifier, hashes } = build(...a);
  return verifier.verifySuccess(false, { codeHash: hashes.session });
};
const fails = async (code: number, ...a: Parameters<typeof build>) => {
  const { verifier, hashes } = build(...a);
  await verifier.verifyFailure(code, false, { codeHash: hashes.session });
};

const D = block(1_000_000n);
const TS = timestamp(1_800_000_000n); // Jan 2027, in seconds
const plainShape: Shape = { deadline: D };
const tokenShape: Shape = { deadline: D, token: 10n };
const S = (capacity: bigint, since: bigint | undefined = D, extra: Partial<Cell> = {}): Cell => ({ lock: "session", capacity, since, ...extra });
const OWNER_OUT = (capacity: bigint, extra: Partial<Cell> = {}): Cell => ({ lock: "owner", capacity, ...extra });

it.runIf(REQUIRE)("the new session-lock binary is present", () => {
  expect(NEW_BINARY).toBeDefined();
});

describe.skipIf(!NEW_BINARY)("session lock, return mode (deadline revoke)", () => {
  // A host-specific build (HOST_LOCK_BUILD, CI on Linux) has other bytes than the
  // deployed Windows build: the lock-hash job checks the source against the
  // deployed hash there, and this file tests the host build's behaviour (review I4).
  it.skipIf(HOST_BUILD && !NEW_IS_DEPLOYED)("the new binary is on DEADLINE_CAPABLE_BINARIES (update the list when the contract changes)", () => {
    expect(DEADLINE_CAPABLE_BINARIES).toContain(NEW_CODE_HASH);
  });
  it.runIf(HOST_BUILD && !NEW_IS_DEPLOYED)("a host build is tested without being claimed: its hash is not on DEADLINE_CAPABLE_BINARIES", () => {
    expect(DEADLINE_CAPABLE_BINARIES).not.toContain(NEW_CODE_HASH);
    expect(newBinaryDeployment().codeHash).toBe(NEW_CODE_HASH);
  });

  describe("accepted", () => {
    const layouts: [string, Shape][] = [
      ["plain (88 bytes)", { deadline: D }],
      ["plain with recipient (120 bytes)", { deadline: D, recipient: true }],
      ["token (136 bytes)", { deadline: D, token: 10n }],
      ["token with recipient (168 bytes, A28: a 221-byte script fits the buffer)", { deadline: D, token: 10n, recipient: true }],
    ];
    for (const [name, shape] of layouts) {
      const tokens = shape.token !== undefined;
      const extra = tokens ? { token: 500n } : {};
      it(`${name}: one input, since = D, fee 0`, async () => {
        await ok(shape, [S(200n * CKB, D, extra)], [OWNER_OUT(200n * CKB, extra)]);
      });
      it(`${name}: fee exactly the cap`, async () => {
        await ok(shape, [S(200n * CKB, D, extra)], [OWNER_OUT(200n * CKB - CAP, extra)]);
      });
      it(`${name}: refuses fee cap + 1 (24, A11)`, async () => {
        await fails(E.RETURN_FEE_EXCEEDED, shape, [S(200n * CKB, D, extra)], [OWNER_OUT(200n * CKB - CAP - 1n, extra)]);
      });
    }

    it("several group inputs: 2, since = D and since > D", async () => {
      await ok(plainShape, [S(200n * CKB, D), S(100n * CKB, D + 5n)], [OWNER_OUT(300n * CKB - CAP)]);
    });

    it("16 group inputs, one owner output", async () => {
      await ok(plainShape, Array.from({ length: 16 }, () => S(100n * CKB)), [OWNER_OUT(1600n * CKB - 1000n)]);
    });

    it("timestamp metric: since = D and since > D", async () => {
      await ok({ deadline: TS }, [S(200n * CKB, TS), S(100n * CKB, TS + 3600n)], [OWNER_OUT(300n * CKB - 5000n)]);
    });

    it("timestamp deadline of exactly 2^35 seconds is well formed", async () => {
      const d = timestamp(1n << 35n);
      await ok({ deadline: d }, [S(200n * CKB, d)], [OWNER_OUT(200n * CKB)]);
    });

    it("block deadline at the 56-bit maximum", async () => {
      const d = block((1n << 56n) - 1n);
      await ok({ deadline: d }, [S(200n * CKB, d)], [OWNER_OUT(200n * CKB)]);
    });

    it("token session whose cells hold no tokens: untyped output", async () => {
      await ok(tokenShape, [S(200n * CKB)], [OWNER_OUT(200n * CKB)]);
    });

    it("token-typed cells holding amount 0: untyped output (total 0)", async () => {
      await ok(tokenShape, [S(200n * CKB, D, { token: 0n }), S(100n * CKB)], [OWNER_OUT(300n * CKB)]);
    });

    it("token session: untyped and token cells mixed, token output with the total", async () => {
      await ok(tokenShape, [S(200n * CKB, D, { token: 300n }), S(100n * CKB), S(150n * CKB, D, { token: 200n })], [OWNER_OUT(450n * CKB, { token: 500n })]);
    });

    it("token input with extension data after the amount (>= 16 bytes) is counted", async () => {
      await ok(tokenShape, [S(200n * CKB, D, { token: 7n, data: u128le(7n) + "abcd" })], [OWNER_OUT(200n * CKB, { token: 7n })]);
    });

    it("token output holding more than the group (minting is xUDT's business; the lock only requires >=)", async () => {
      await ok(tokenShape, [S(200n * CKB, D, { token: 7n })], [OWNER_OUT(200n * CKB, { token: 8n })]);
    });

    it("A13/T13: a planted untyped cell included in the return goes to the owner too", async () => {
      // Planted cells are cells under the same lock: to the lock they are just more group inputs.
      await ok(plainShape, [S(200n * CKB), S(61n * CKB)], [OWNER_OUT(261n * CKB)]);
    });

    it("A20: witnesses are not read (junk witnesses accepted, none needed)", async () => {
      await ok({ ...plainShape, witnesses: ["0xdeadbeef", "0x"] }, [S(200n * CKB)], [OWNER_OUT(200n * CKB)]);
    });

    it("the rest of the args (max_per_tx 0, min_interval, recipient) does not bound a return", async () => {
      await ok({ deadline: D, maxPerTx: 0n, minInterval: 1000n, recipient: true }, [S(200n * CKB)], [OWNER_OUT(200n * CKB - CAP)]);
    });

    describe.skipIf(!existsSync(XUDT_BINARY))("with the real xUDT script", () => {
      it("token return: the whole transaction (lock and xUDT) verifies", async () => {
        const { verifier } = build({ ...tokenShape, xudt: true }, [S(200n * CKB, D, { token: 500n })], [OWNER_OUT(200n * CKB - CAP, { token: 500n })]);
        await verifier.verifySuccess();
      });
      it("A8: burning one unit passes xUDT (outputs <= inputs) but the lock refuses, 23", async () => {
        const { verifier, hashes, tokenHash } = build({ ...tokenShape, xudt: true }, [S(200n * CKB, D, { token: 500n })], [OWNER_OUT(200n * CKB, { token: 499n })]);
        await verifier.verifySuccess(false, { codeHash: tokenHash });
        await verifier.verifyFailure(E.RETURN_BAD_OUTPUT, false, { codeHash: hashes.session });
      });
    });
  });

  describe("R2: the deadline proof (21)", () => {
    it("since 0", async () => {
      await fails(E.DEADLINE_NOT_REACHED, plainShape, [S(200n * CKB, 0n)], [OWNER_OUT(200n * CKB)]);
    });
    it("no since at all (the default 0)", async () => {
      await fails(E.DEADLINE_NOT_REACHED, plainShape, [{ lock: "session", capacity: 200n * CKB }], [OWNER_OUT(200n * CKB)]);
    });
    it("value D - 1", async () => {
      await fails(E.DEADLINE_NOT_REACHED, plainShape, [S(200n * CKB, D - 1n)], [OWNER_OUT(200n * CKB)]);
    });
    it("timestamp value D - 1", async () => {
      await fails(E.DEADLINE_NOT_REACHED, { deadline: TS }, [S(200n * CKB, TS - 1n)], [OWNER_OUT(200n * CKB)]);
    });
    it("A2/T1: relative since with value >= D (mature long before D)", async () => {
      await fails(E.DEADLINE_NOT_REACHED, plainShape, [S(200n * CKB, relative(D))], [OWNER_OUT(200n * CKB)]);
      await fails(E.DEADLINE_NOT_REACHED, plainShape, [S(200n * CKB, relative((1n << 56n) - 1n))], [OWNER_OUT(200n * CKB)]);
    });
    it("A4/T3: other metric: a timestamp since against a block D, and a block since against a timestamp D", async () => {
      await fails(E.DEADLINE_NOT_REACHED, plainShape, [S(200n * CKB, timestamp(D))], [OWNER_OUT(200n * CKB)]);
      await fails(E.DEADLINE_NOT_REACHED, { deadline: TS }, [S(200n * CKB, block((1n << 56n) - 1n))], [OWNER_OUT(200n * CKB)]);
    });
    it("A3/T2: the epoch raw-value vector (E=0, I=0, L=65535, mature from genesis) against a block D", async () => {
      const vector = epoch(0n, 0n, 65535n);
      expect(vector & ((1n << 56n) - 1n)).toBeGreaterThan(D); // a raw comparison would pass
      await fails(E.DEADLINE_NOT_REACHED, plainShape, [S(200n * CKB, vector)], [OWNER_OUT(200n * CKB)]);
    });
    it.each([56n, 57n, 58n, 59n, 60n])("reserved flag bit %i set on the since", async (bit) => {
      await fails(E.DEADLINE_NOT_REACHED, plainShape, [S(200n * CKB, D | (1n << bit))], [OWNER_OUT(200n * CKB)]);
    });
    it("one of two inputs without since", async () => {
      await fails(E.DEADLINE_NOT_REACHED, plainShape, [S(200n * CKB, D), S(100n * CKB, 0n)], [OWNER_OUT(300n * CKB)]);
      await fails(E.DEADLINE_NOT_REACHED, plainShape, [S(100n * CKB, 0n), S(200n * CKB, D)], [OWNER_OUT(300n * CKB)]);
    });
    it("one of sixteen inputs one block short", async () => {
      const inputs = Array.from({ length: 16 }, (_, i) => S(100n * CKB, i === 9 ? D - 1n : D));
      await fails(E.DEADLINE_NOT_REACHED, plainShape, inputs, [OWNER_OUT(1600n * CKB)]);
    });
  });

  describe("deadline well-formedness: a malformed deadline disables return mode (11) and nothing else", () => {
    const malformed: [string, bigint][] = [
      ["zero", 0n],
      ["relative flag", relative(D)],
      ["epoch metric (A3: refused at selection)", epoch(1000n, 0n, 1n)],
      ["metric 11", (0b11n << 61n) | D],
      ["reserved bit 56", D | (1n << 56n)],
      ["reserved bit 60", D | (1n << 60n)],
      ["zero value in the timestamp metric", timestamp(0n)],
      ["timestamp 2^35 + 1 (A5: milliseconds written as seconds)", timestamp((1n << 35n) + 1n)],
      ["timestamp u64::MAX / 1000 + 1 (the node's * 1000 overflows)", timestamp(((U64_MAX / 1000n) + 1n) & ((1n << 56n) - 1n))],
      ["all ones", U64_MAX],
    ];
    for (const [name, d] of malformed) {
      it(`${name}: a return with since = D is refused, 11`, async () => {
        await fails(E.NOT_AUTHORIZED, { deadline: d }, [S(200n * CKB, d)], [OWNER_OUT(200n * CKB)]);
      });
      it(`${name}: A6/T14: the owner still sweeps`, async () => {
        await ok({ deadline: d }, [S(200n * CKB, 0n), { lock: "owner", capacity: 61n * CKB }], [{ lock: "stranger", capacity: 261n * CKB }]);
      });
      it(`${name}: session mode as without a deadline`, async () => {
        await ok({ deadline: d }, [S(500n * CKB, 0n), { lock: "key", capacity: 61n * CKB }], [
          { lock: "stranger", capacity: 100n * CKB },
          S(400n * CKB),
          { lock: "key", capacity: 61n * CKB },
        ]);
      });
    }
    it("the u64::MAX / 1000 + 1 vector is above 2^35 once masked (sanity)", () => {
      expect(((U64_MAX / 1000n) + 1n) & ((1n << 56n) - 1n)).toBeGreaterThan(1n << 35n);
    });
  });

  describe("R1: only this group's inputs (22)", () => {
    it("A19: a fee payer's input", async () => {
      await fails(E.RETURN_FOREIGN_INPUT, plainShape, [S(200n * CKB), { lock: "stranger", capacity: 100n * CKB, since: D }], [OWNER_OUT(300n * CKB)]);
    });
    it("A1/T5: two sessions of one owner, one owner output claimed by both: both groups refuse", async () => {
      const shape = plainShape;
      const inputs: Cell[] = [S(100n * CKB), { lock: "sibling", capacity: 100n * CKB, since: D }];
      const outputs: Cell[] = [OWNER_OUT(100n * CKB), { lock: "stranger", capacity: 100n * CKB }];
      expect((await run("session", shape, inputs, outputs)).code).toBe(E.RETURN_FOREIGN_INPUT);
      expect((await run("sibling", shape, inputs, outputs)).code).toBe(E.RETURN_FOREIGN_INPUT);
    });
    it("A1: the same with a single owner output of both totals: still refused (no batching in v1)", async () => {
      const inputs: Cell[] = [S(100n * CKB), { lock: "sibling", capacity: 100n * CKB, since: D }];
      expect((await run("session", plainShape, inputs, [OWNER_OUT(200n * CKB)])).code).toBe(E.RETURN_FOREIGN_INPUT);
      expect((await run("sibling", plainShape, inputs, [OWNER_OUT(200n * CKB)])).code).toBe(E.RETURN_FOREIGN_INPUT);
    });
    it("a legacy-layout session of the same owner as a foreign input", async () => {
      await fails(E.RETURN_FOREIGN_INPUT, plainShape, [S(100n * CKB), { lock: "legacy", capacity: 100n * CKB, since: D }], [OWNER_OUT(200n * CKB)]);
    });
    it("R1 is checked before R2: a foreign input and a missing since give 22", async () => {
      await fails(E.RETURN_FOREIGN_INPUT, plainShape, [S(200n * CKB, 0n), { lock: "stranger", capacity: 100n * CKB }], [OWNER_OUT(300n * CKB)]);
    });
    it("A18: the key cell present switches to session mode, never return mode (session-mode codes, not 22)", async () => {
      // A return-shaped transaction plus the key cell: session mode's outflow rule refuses it.
      await fails(E.OUTFLOW_EXCEEDED, { deadline: D, maxPerTx: 10n * CKB }, [S(200n * CKB), { lock: "key", capacity: 61n * CKB }], [OWNER_OUT(261n * CKB)]);
    });
    it("A24: session mode with the key present and an absolute deadline since: the rate limit refuses it, 14", async () => {
      await fails(E.RATE_LIMITED, { deadline: D, minInterval: 24n }, [S(200n * CKB, D), { lock: "key", capacity: 61n * CKB }], [
        { lock: "stranger", capacity: 10n * CKB },
        S(190n * CKB),
        { lock: "key", capacity: 61n * CKB },
      ]);
    });
    it("owner mode keeps priority with a deadline, before D (since 0)", async () => {
      await ok(plainShape, [S(200n * CKB, 0n), { lock: "owner", capacity: 61n * CKB }], [{ lock: "stranger", capacity: 261n * CKB }]);
    });
    it("owner mode keeps priority with a deadline, after D (since = D), paying anyone", async () => {
      await ok(plainShape, [S(200n * CKB, D), { lock: "owner", capacity: 61n * CKB }], [{ lock: "stranger", capacity: 100n * CKB }, { lock: "stranger", capacity: 161n * CKB }]);
    });
  });

  describe("R3: one output, to the owner (23)", () => {
    it("A12/T9: two outputs, both the owner's", async () => {
      await fails(E.RETURN_BAD_OUTPUT, plainShape, [S(200n * CKB)], [OWNER_OUT(100n * CKB), OWNER_OUT(100n * CKB)]);
    });
    it("A4/T4: output to another lock", async () => {
      await fails(E.RETURN_BAD_OUTPUT, plainShape, [S(200n * CKB)], [{ lock: "stranger", capacity: 200n * CKB }]);
    });
    it("output to the recipient (the session's recipient is not the owner)", async () => {
      await fails(E.RETURN_BAD_OUTPUT, { deadline: D, recipient: true }, [S(200n * CKB)], [{ lock: "recipient", capacity: 200n * CKB }]);
    });
    it("output back to the session lock itself", async () => {
      await fails(E.RETURN_BAD_OUTPUT, plainShape, [S(200n * CKB)], [S(200n * CKB)]);
    });
    it("no output at all", async () => {
      await fails(E.RETURN_BAD_OUTPUT, plainShape, [S(200n * CKB)], []);
    });
    it("A7/T8: typed output in a plain session", async () => {
      await fails(E.RETURN_BAD_OUTPUT, plainShape, [S(200n * CKB)], [OWNER_OUT(200n * CKB, { typed: true })]);
    });
    it("A7: token-typed output in a plain session", async () => {
      await fails(E.RETURN_BAD_OUTPUT, plainShape, [S(200n * CKB)], [OWNER_OUT(200n * CKB, { token: 0n })]);
    });
    it("output with data (plain session)", async () => {
      await fails(E.RETURN_BAD_OUTPUT, plainShape, [S(200n * CKB)], [OWNER_OUT(200n * CKB, { data: "00" })]);
    });
    it("untyped output with data in a token session holding no tokens", async () => {
      await fails(E.RETURN_BAD_OUTPUT, tokenShape, [S(200n * CKB)], [OWNER_OUT(200n * CKB, { data: "00" })]);
    });
    it.each([15, 17, 0, 32])("token output with %i bytes of data", async (len) => {
      const data = len >= 16 ? u128le(500n) + "00".repeat(len - 16) : "00".repeat(len);
      await fails(E.RETURN_BAD_OUTPUT, tokenShape, [S(200n * CKB, D, { token: 500n })], [OWNER_OUT(200n * CKB, { token: 500n, data })]);
    });
    it("A8/T10: token amount one unit short", async () => {
      await fails(E.RETURN_BAD_OUTPUT, tokenShape, [S(200n * CKB, D, { token: 500n })], [OWNER_OUT(200n * CKB, { token: 499n })]);
    });
    it("A8: untyped output while the group holds tokens", async () => {
      await fails(E.RETURN_BAD_OUTPUT, tokenShape, [S(200n * CKB, D, { token: 1n })], [OWNER_OUT(200n * CKB)]);
    });
    it("A7: another type on the output of a token session", async () => {
      await fails(E.RETURN_BAD_OUTPUT, tokenShape, [S(200n * CKB)], [OWNER_OUT(200n * CKB, { typed: true })]);
    });
    it("R3 before R5: a bad output and an excess fee give 23", async () => {
      await fails(E.RETURN_BAD_OUTPUT, plainShape, [S(200n * CKB)], [{ lock: "stranger", capacity: 1n * CKB }]);
    });
  });

  describe("R4: group inputs carry nothing foreign (18, 19, 15)", () => {
    it("A15/T13: a planted cell with another type in a plain session, 18", async () => {
      await fails(E.TYPED_CELL, plainShape, [S(200n * CKB), S(100n * CKB, D, { typed: true })], [OWNER_OUT(300n * CKB)]);
    });
    it("a token-typed input in a plain session, 18", async () => {
      await fails(E.TYPED_CELL, plainShape, [S(200n * CKB, D, { token: 5n })], [OWNER_OUT(200n * CKB)]);
    });
    it("another type in a token session, 18", async () => {
      await fails(E.TYPED_CELL, tokenShape, [S(200n * CKB, D, { typed: true })], [OWNER_OUT(200n * CKB)]);
    });
    it("a token input with 15 data bytes, 19", async () => {
      await fails(E.TOKEN_DATA, tokenShape, [S(200n * CKB, D, { token: 0n, data: "00".repeat(15) })], [OWNER_OUT(200n * CKB)]);
    });
    it("A16: token sum over u128, 15", async () => {
      await fails(E.CAPACITY_OVERFLOW, tokenShape, [S(200n * CKB, D, { token: U128_MAX }), S(100n * CKB, D, { token: 1n })], [OWNER_OUT(300n * CKB, { token: U128_MAX })]);
    });
    it("capacity sum over u64, 15", async () => {
      await fails(E.CAPACITY_OVERFLOW, plainShape, [S(U64_MAX), S(1n)], [OWNER_OUT(U64_MAX)]);
    });
  });

  describe("args lengths", () => {
    it.each([81, 87, 89, 119, 121, 135, 137, 167, 169])("%i bytes: bad args, 10, owner present or not", async (n) => {
      const argsOverride = "0x" + "00".repeat(n);
      await fails(E.BAD_ARGS, { argsOverride }, [S(200n * CKB)], [OWNER_OUT(200n * CKB)]);
      await fails(E.BAD_ARGS, { argsOverride }, [S(200n * CKB), { lock: "owner", capacity: 61n * CKB }], [OWNER_OUT(261n * CKB)]);
    });
    it.each([
      ["80", {}],
      ["112", { recipient: true }],
      ["128", { token: 10n }],
      ["160", { token: 10n, recipient: true }],
    ] as [string, Shape][])("legacy %s-byte args with no owner and no key: 11 even with a perfect return shape", async (_, shape) => {
      await fails(E.NOT_AUTHORIZED, shape, [S(200n * CKB, D)], [OWNER_OUT(200n * CKB)]);
    });
  });

  describe("the deployed binary on deadline lengths (why the library allowlists binaries, T19)", () => {
    it.skipIf(!PREVIOUS_BINARY).each([
      ["88", { deadline: D }],
      ["168", { deadline: D, token: 10n, recipient: true }],
    ] as [string, Shape][])("%s-byte args: 10 even in owner mode: such a cell is frozen for good", async (_, shape) => {
      const { verifier, hashes } = build(shape, [S(200n * CKB, 0n), { lock: "owner", capacity: 61n * CKB }], [OWNER_OUT(261n * CKB)], PREVIOUS_BINARY);
      await verifier.verifyFailure(E.BAD_ARGS, false, { codeHash: hashes.session });
    });
  });

  describe("cycles (design: measure, do not guess)", () => {
    it("return mode with 1, 4 and 16 inputs, plain and token; session mode on both binaries", async () => {
      const figures: Record<string, number> = {};
      for (const n of [1, 4, 16]) {
        const inputs = Array.from({ length: n }, () => S(100n * CKB));
        figures[`return plain x${n}`] = (await run("session", plainShape, inputs, [OWNER_OUT(BigInt(n) * 100n * CKB)])).cycles;
        const tInputs = Array.from({ length: n }, () => S(100n * CKB, D, { token: 10n }));
        figures[`return token x${n}`] = (await run("session", tokenShape, tInputs, [OWNER_OUT(BigInt(n) * 100n * CKB, { token: 10n * BigInt(n) })])).cycles;
      }
      const spend = (shape: Shape): [Shape, Cell[], Cell[]] => [
        shape,
        [S(500n * CKB, 0n), { lock: "key", capacity: 61n * CKB }],
        [{ lock: "stranger", capacity: 100n * CKB }, S(400n * CKB), { lock: "key", capacity: 61n * CKB }],
      ];
      figures["session spend, new binary, 80 B"] = (await run("session", ...spend({}))).cycles;
      figures["session spend, new binary, 88 B"] = (await run("session", ...spend({ deadline: D }))).cycles;
      if (PREVIOUS_BINARY) figures["session spend, deployed binary, 80 B"] = (await run("session", ...spend({}), PREVIOUS_BINARY)).cycles;
      if (process.env.PRINT_CYCLES) process.stderr.write(`session-lock cycles: ${JSON.stringify(figures)}
`);
      for (const [k, v] of Object.entries(figures)) {
        expect(v, k).toBeGreaterThan(0);
        expect(v, k).toBeLessThan(200_000);
      }
    });
  });
});
