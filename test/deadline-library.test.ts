/**
 * Deadline revoke, library side (docs/design/deadline-revoke.md, "Deadline-capable
 * binaries", "Shared args decoder", "Library API sketch", "Test plan: library").
 *
 * The allowlist `DEADLINE_CAPABLE_BINARIES` is mocked here to hold a stand-in code
 * (`CAPABLE_CODE`), so these tests need no contract build. Where the real new
 * binary is built (test/fixtures/lock-binaries.ts), returns built by `revokeExpired`
 * are also run through it in CKB-VM.
 */
import { ccc } from "@ckb-ccc/core";
import { afterEach, describe, expect, it, vi } from "vitest";

const CAPABLE_CODE = ccc.hexFrom("0x7f454c46" + "dd".repeat(60));

vi.mock("../src/lock.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lock.js")>();
  const { hashCkb, hexFrom } = (await import("@ckb-ccc/core")).ccc;
  // Importing anything that imports src/lock.js here would deadlock the mock.
  const capable = [hashCkb(hexFrom("0x7f454c46" + "dd".repeat(60)))];
  // A host-specific build (HOST_LOCK_BUILD, CI on Linux) runs below as a stand-in
  // deployment with its own hash, so it is listed here, in this mock only (review I4).
  if (process.env.HOST_LOCK_BUILD) {
    const { findLockBinaries } = await import("./fixtures/lock-binary-files.js");
    const legacy = actual.TESTNET_LEGACY_DEPLOYMENTS.map((d) => hexFrom(d.codeHash));
    for (const f of findLockBinaries()) if (!legacy.includes(f.hash) && !capable.includes(f.hash)) capable.push(f.hash);
  }
  // The real list stays on it too: the CKB-VM cases below run the built binary as a deployment.
  return { ...actual, DEADLINE_CAPABLE_BINARIES: Object.freeze([...actual.DEADLINE_CAPABLE_BINARIES, ...capable]) };
});

import { assertDeadlineCapable } from "../src/deployment.js";
import {
  absoluteBlockSince,
  DEADLINE_CAPABLE_BINARIES,
  absoluteTimestampSince,
  deadlineOf,
  deadlineWellFormed,
  decodeSessionArgs,
  existingSessionLockScript,
  REVOKE_FEE_CAP,
  SESSION_LOCK_ERRORS,
  sessionLockArgs,
  sessionLockErrorFrom,
  sessionLockScript,
  TESTNET_DEPLOYMENT,
  TESTNET_LEGACY_DEPLOYMENTS,
  type DeadlineCapable,
  type SessionLockDeployment,
  type SessionLockParams,
} from "../src/lock.js";
import { closeSession, DEADLINE_FASTEST_BLOCK_SECONDS, findOwnedSessionCells, keyLockOf, openSession, recoverSessions, sessionLockOf, type OnChainBinding } from "../src/onchain.js";
import { findExpiredSessions, findExpiredSessionsPage, planReturns, revokeExpired } from "../src/revoke.js";
import { createSession, SessionPolicyError, type Session } from "../src/session.js";
import { deserializeSession, serializeSession } from "../src/store.js";
import { CODE_CELL, FAKE_CODE, TEST_DEPLOYMENT } from "./fixtures/deployment.js";
import { NEW_LOCK_CODE, Cells, fakeClient, Rng } from "./fuzz/harness.js";
import { indexerFind } from "./fixtures/indexer.js";
import { KEY, OWNER, TOKEN } from "./fuzz/cases.js";

const CKB = 100_000_000n;
const h = (b: string) => ("0x" + b.repeat(32)) as ccc.Hex;
const U64_MAX = (1n << 64n) - 1n;

const CAPABLE: SessionLockDeployment = { ...TESTNET_DEPLOYMENT, codeHash: ccc.hashCkb(CAPABLE_CODE) };
const capableCodeCell = ccc.Cell.from({ ...CODE_CELL, outputData: CAPABLE_CODE });
const cellAt = (cells: ccc.Cell[]) => (op: ccc.OutPointLike) => cells.find((c) => c.outPoint.eq(ccc.OutPoint.from(op)));

afterEach(() => vi.restoreAllMocks());

const base: SessionLockParams = { ownerLockHash: h("01"), sessionLockHash: h("02"), maxPerTx: 5n * CKB, minInterval: 24n };
const tokenParams: SessionLockParams = { ...base, token: { typeHash: h("71"), maxPerTx: 9n } };

/** A DeadlineCapable for CAPABLE, from the real check against a client holding its code cell. */
async function capableFor(d = CAPABLE): Promise<DeadlineCapable> {
  const client = new ccc.ClientPublicTestnet();
  vi.spyOn(client, "getCellLive").mockImplementation(async (op) => cellAt([capableCodeCell])(op));
  return assertDeadlineCapable(client, d);
}

describe("decodeSessionArgs: the shared decoder, all eight lengths", () => {
  it("decodes what sessionLockArgs writes, on every layout, with and without a deadline", async () => {
    const capable = await capableFor();
    const since = absoluteBlockSince(1_000_000n);
    for (const token of [undefined, tokenParams.token]) {
      for (const recipientLockHash of [undefined, h("03")]) {
        for (const deadline of [undefined, { since, capable }]) {
          const p: SessionLockParams = { ...base, ...(token && { token }), ...(recipientLockHash && { recipientLockHash }), ...(deadline && { deadline }) };
          const args = sessionLockArgs(p);
          const len = ccc.bytesFrom(args).length;
          expect([80, 88, 112, 120, 128, 136, 160, 168]).toContain(len);
          expect(decodeSessionArgs(args)).toEqual({
            ownerLockHash: h("01"),
            sessionLockHash: h("02"),
            maxPerTx: 5n * CKB,
            minInterval: 24n,
            ...(token && { token: { typeHash: h("71"), maxPerTx: 9n } }),
            ...(recipientLockHash && { recipientLockHash }),
            ...(deadline && { deadline: { since, wellFormed: true } }),
          });
        }
      }
    }
  });

  it.each([0, 1, 64, 79, 81, 87, 89, 111, 113, 119, 121, 127, 129, 135, 137, 159, 161, 167, 169, 200])("undefined for %i bytes", (n) => {
    expect(decodeSessionArgs("0x" + "00".repeat(n))).toBeUndefined();
  });

  it("decodes a malformed deadline by length, marking it not well formed", () => {
    const args = ccc.hexFrom(ccc.bytesConcat(ccc.bytesFrom(sessionLockArgs(base)), ccc.numLeToBytes((1n << 63n) | 5n, 8)));
    expect(decodeSessionArgs(args)?.deadline).toEqual({ since: (1n << 63n) | 5n, wellFormed: false });
  });
});

describe("deadlineWellFormed mirrors the lock's deadline_well_formed (same vectors as test/deadline-revoke.test.ts)", () => {
  const ts = (s: bigint) => (0b10n << 61n) | s;
  it.each([
    ["block 1", 1n, true],
    ["block 2^56-1", (1n << 56n) - 1n, true],
    ["timestamp 1.8e9 s", ts(1_800_000_000n), true],
    ["timestamp 2^35", ts(1n << 35n), true],
    ["zero", 0n, false],
    ["relative", (1n << 63n) | 1000n, false],
    ["epoch", (0b01n << 61n) | 1000n, false],
    ["metric 11", (0b11n << 61n) | 1000n, false],
    ["reserved bit 56", (1n << 56n) | 1000n, false],
    ["reserved bit 60", (1n << 60n) | 1000n, false],
    ["timestamp 0", ts(0n), false],
    ["timestamp 2^35+1", ts((1n << 35n) + 1n), false],
    ["timestamp u64::MAX/1000+1 (masked)", ts((U64_MAX / 1000n + 1n) & ((1n << 56n) - 1n)), false],
    ["all ones", U64_MAX, false],
    ["negative", -1n, false],
    ["over u64", 1n << 64n, false],
  ] as const)("%s -> %s", (_, since, ok) => {
    expect(deadlineWellFormed(since)).toBe(ok);
  });

  it("deadlineOf reads the metric", () => {
    expect(deadlineOf(1234n)).toEqual({ block: 1234n });
    expect(deadlineOf(ts(1_800_000_000n))).toEqual({ timestamp: new Date(1_800_000_000_000), seconds: 1_800_000_000n });
    expect(deadlineOf(0n)).toBeUndefined();
  });
});

describe("absoluteTimestampSince / absoluteBlockSince", () => {
  it("writes seconds, metric 10, rounded up (never before the time given)", () => {
    expect(absoluteTimestampSince(new Date(1_800_000_000_000))).toBe((0b10n << 61n) | 1_800_000_000n);
    expect(absoluteTimestampSince(new Date(1_800_000_000_001))).toBe((0b10n << 61n) | 1_800_000_001n);
  });
  it("refuses an invalid date, the epoch and beyond 2^35 s", () => {
    expect(() => absoluteTimestampSince(new Date(Number.NaN))).toThrow(RangeError);
    expect(() => absoluteTimestampSince(new Date(0))).toThrow(RangeError);
    expect(() => absoluteTimestampSince(new Date(Number((1n << 35n) + 1n) * 1000))).toThrow(RangeError);
    expect(absoluteTimestampSince(new Date(Number(1n << 35n) * 1000))).toBe((0b10n << 61n) | (1n << 35n));
  });
  it("block: 1 to 2^56-1", () => {
    expect(absoluteBlockSince(1n)).toBe(1n);
    expect(() => absoluteBlockSince(0n)).toThrow(RangeError);
    expect(() => absoluteBlockSince(1n << 56n)).toThrow(RangeError);
  });
});

describe("args builders need a DeadlineCapable (T19: no deadline args for an unchecked binary)", () => {
  const since = absoluteBlockSince(1_000_000n);
  it("sessionLockArgs({ deadline }) without a DeadlineCapable throws", () => {
    expect(() => sessionLockArgs({ ...base, deadline: { since } as never })).toThrow(TypeError);
  });
  it("a forged DeadlineCapable (any object) throws", () => {
    expect(() => sessionLockArgs({ ...base, deadline: { since, capable: { deployment: CAPABLE } } })).toThrow(TypeError);
  });
  it("a malformed deadline throws even with a DeadlineCapable", async () => {
    const capable = await capableFor();
    for (const bad of [0n, (1n << 63n) | 5n, (0b01n << 61n) | 5n]) {
      expect(() => sessionLockArgs({ ...base, deadline: { since: bad, capable } })).toThrow(RangeError);
    }
  });
  it("sessionLockScript refuses a DeadlineCapable checked for another deployment", async () => {
    const capable = await capableFor();
    expect(() => sessionLockScript(TESTNET_DEPLOYMENT, { ...base, deadline: { since, capable } })).toThrow(TypeError);
    expect(ccc.bytesFrom(sessionLockScript(CAPABLE, { ...base, deadline: { since, capable } }).args)).toHaveLength(88);
  });
  it("a DeadlineCapable keeps a frozen copy: changing the caller's object afterwards changes nothing checked (review I1)", async () => {
    const mine = structuredClone(CAPABLE) as { codeHash: string; hashType: string; cellDep: { outPoint: { txHash: string; index: string }; depType: string } };
    const capable = await capableFor(mine as SessionLockDeployment);
    // The caller turns its object into another deployment of the lock, field by field.
    mine.codeHash = ccc.hexFrom(TESTNET_LEGACY_DEPLOYMENTS[0].codeHash);
    mine.hashType = "data1";
    mine.cellDep.outPoint.txHash = h("ab");
    mine.cellDep.outPoint.index = "0x7";
    mine.cellDep.depType = "depGroup";
    expect(capable.deployment).toEqual({
      codeHash: ccc.hexFrom(CAPABLE.codeHash),
      hashType: "data2",
      cellDep: { outPoint: { txHash: ccc.hexFrom(CAPABLE.cellDep.outPoint.txHash), index: "0x0" }, depType: "code" },
    });
    expect(capable.deployment).not.toBe(mine);
    for (const o of [capable, capable.deployment, capable.deployment.cellDep, capable.deployment.cellDep.outPoint]) expect(Object.isFrozen(o)).toBe(true);
    expect(() => {
      (capable.deployment as { codeHash: string }).codeHash = mine.codeHash;
    }).toThrow(TypeError);
    // The changed object is now another deployment: refused; the checked one still builds.
    expect(() => sessionLockScript(mine as SessionLockDeployment, { ...base, deadline: { since, capable } })).toThrow(/another deployment/);
    expect(ccc.bytesFrom(sessionLockScript(CAPABLE, { ...base, deadline: { since, capable } }).args)).toHaveLength(88);
  });
  it("a change to the caller's object during the code lookup does not change what was checked (review I1)", async () => {
    const mine = structuredClone(CAPABLE) as { codeHash: string };
    const client = new ccc.ClientPublicTestnet();
    vi.spyOn(client, "getCellLive").mockImplementation(async (op) => {
      mine.codeHash = ccc.hexFrom(TESTNET_LEGACY_DEPLOYMENTS[0].codeHash); // mid-check
      return cellAt([capableCodeCell])(op);
    });
    const capable = await assertDeadlineCapable(client, mine as unknown as SessionLockDeployment);
    expect(capable.deployment.codeHash).toBe(ccc.hexFrom(CAPABLE.codeHash));
    expect(() => sessionLockScript(mine as unknown as SessionLockDeployment, { ...base, deadline: { since, capable } })).toThrow(TypeError);
  });
  it("without a deadline, the builders write the same 80/112/128/160 bytes as before", () => {
    expect(ccc.bytesFrom(sessionLockArgs(base))).toHaveLength(80);
    expect(ccc.bytesFrom(sessionLockArgs({ ...tokenParams, recipientLockHash: h("03") }))).toHaveLength(160);
  });
});

describe("assertDeadlineCapable: an allowlist, failing closed", () => {
  const client = (cells: ccc.Cell[]) => {
    const c = new ccc.ClientPublicTestnet();
    const live = vi.spyOn(c, "getCellLive").mockImplementation(async (op) => cellAt(cells)(op));
    return { c, live };
  };
  it("lists TESTNET_DEPLOYMENT (0x9007..., deployed 8 Dec 2026) and none of the legacy ones", () => {
    expect(DEADLINE_CAPABLE_BINARIES).toContain(ccc.hexFrom(TESTNET_DEPLOYMENT.codeHash));
    for (const d of TESTNET_LEGACY_DEPLOYMENTS) expect(DEADLINE_CAPABLE_BINARIES).not.toContain(ccc.hexFrom(d.codeHash));
  });
  it.each(TESTNET_LEGACY_DEPLOYMENTS.map((d) => [ccc.hexFrom(d.codeHash).slice(0, 10), d] as const))("refuses legacy %s", async (_, d) => {
    await expect(assertDeadlineCapable(client([]).c, d)).rejects.toMatchObject({ reason: "deadline-unsupported" });
  });
  it("refuses an unknown data2 binary even when its dep is live and holds matching code", async () => {
    await expect(assertDeadlineCapable(client([CODE_CELL]).c, TEST_DEPLOYMENT)).rejects.toMatchObject({ reason: "deadline-unsupported" });
  });
  it("refuses hash_type type, whatever binary the code cell holds today", async () => {
    const typeDep: SessionLockDeployment = { ...CAPABLE, hashType: "type" };
    await expect(assertDeadlineCapable(client([capableCodeCell]).c, typeDep)).rejects.toMatchObject({ reason: "deadline-unsupported" });
    await expect(assertDeadlineCapable(client([capableCodeCell]).c, { ...CAPABLE, hashType: "data" })).rejects.toThrow(SessionPolicyError);
  });
  it("refuses a listed binary whose cell dep is not live on this network", async () => {
    await expect(assertDeadlineCapable(client([]).c, CAPABLE)).rejects.toThrow(/not a live cell/);
  });
  it("passes a listed data2/data1 binary with a live dep, and checks the dep on every call (no cache)", async () => {
    const { c, live } = client([capableCodeCell]);
    await assertDeadlineCapable(c, CAPABLE);
    await assertDeadlineCapable(c, { ...CAPABLE, hashType: "data1" });
    expect(live).toHaveBeenCalledTimes(2);
  });
});

/** A secp256k1 owner on `client`, as in test/r2-network.test.ts: every send is recorded. */
async function owner(client: ccc.Client, codeCells: ccc.Cell[]) {
  const sec = await client.getKnownScript(ccc.KnownScript.Secp256k1Blake160);
  const script = ccc.Script.from({ codeHash: sec.codeHash, hashType: sec.hashType, args: "0x" + "11".repeat(20) });
  const signer = new ccc.SignerCkbPrivateKey(client, "0x" + "42".repeat(32));
  const sent: ccc.Transaction[] = [];
  vi.spyOn(signer, "getRecommendedAddressObj").mockResolvedValue({ script } as never);
  vi.spyOn(signer, "signTransaction").mockImplementation(async (tx) => ccc.Transaction.from(tx));
  vi.spyOn(client, "sendTransaction").mockImplementation(async (tx) => {
    const t = ccc.Transaction.from(tx);
    sent.push(t);
    return t.hash();
  });
  vi.spyOn(client, "getCell").mockImplementation(async (op) => cellAt(codeCells)(op));
  vi.spyOn(client, "getCellLive").mockImplementation(async (op) => cellAt(codeCells)(op));
  vi.spyOn(client, "getTransaction").mockResolvedValue(undefined);
  vi.spyOn(client, "getTip").mockResolvedValue(20_000_000n);
  vi.spyOn(client, "findCells").mockImplementation(async function* () {} as never);
  vi.spyOn(client, "findCellsByLock").mockImplementation(async function* () {} as never);
  vi.spyOn(ccc.Transaction.prototype, "completeInputsByCapacity").mockResolvedValue(0 as never);
  vi.spyOn(ccc.Transaction.prototype, "completeFeeBy").mockResolvedValue([0, false] as never);
  return { signer, sent, ownerLock: script };
}

const newSession = (ms = 3_600_000) => createSession({ expiresAt: new Date(Date.now() + ms), scope: { maxPerTx: 5n * CKB } });

describe("openSession({ deadline })", () => {
  const open = async (d: SessionLockDeployment, opts: Partial<Parameters<typeof openSession>[3]>, codeCells = [capableCodeCell, CODE_CELL], session = newSession()) => {
    const client = new ccc.ClientPublicTestnet();
    const o = await owner(client, codeCells);
    const result = await openSession(o.signer, session, d, { budget: 200n * CKB, minInterval: 24n, onWarning: () => {}, ...opts }).then(
      (r) => r,
      (e: unknown) => e as Error,
    );
    return { ...o, result, session };
  };

  it("deadline + the previous deployment (0xab41, legacy): refused, nothing sent", async () => {
    const r = await open(TESTNET_LEGACY_DEPLOYMENTS[0], { deadline: "expiresAt" }, [ccc.Cell.from({ ...CODE_CELL, outputData: "0x7f454c46" })]);
    expect(r.result).toBeInstanceOf(SessionPolicyError);
    expect(r.sent).toHaveLength(0);
  });
  it.each(TESTNET_LEGACY_DEPLOYMENTS.map((d) => [ccc.hexFrom(d.codeHash).slice(0, 10), d] as const))("deadline + legacy %s: refused, nothing sent", async (_, d) => {
    const r = await open(d, { deadline: "expiresAt" });
    expect(r.result).toBeInstanceOf(SessionPolicyError);
    expect(r.sent).toHaveLength(0);
  });
  it("deadline + an unknown data2 binary with a live, matching dep: refused, nothing sent", async () => {
    const r = await open(TEST_DEPLOYMENT, { deadline: "expiresAt" }, [CODE_CELL]);
    expect(r.result).toMatchObject({ reason: "deadline-unsupported" });
    expect(r.sent).toHaveLength(0);
  });
  it("deadline + a type deployment whose code cell holds a listed binary: refused, nothing sent", async () => {
    const typeDep: SessionLockDeployment = { ...CAPABLE, hashType: "type", codeHash: h("ee") };
    const typed = ccc.Cell.from({ ...capableCodeCell, cellOutput: { ...capableCodeCell.cellOutput, type: { codeHash: h("00"), hashType: "type", args: "0x01" } } });
    const r = await open({ ...typeDep, codeHash: typed.cellOutput.type!.hash() }, { deadline: "expiresAt" }, [typed]);
    expect(r.result).toBeInstanceOf(SessionPolicyError);
    expect(r.sent).toHaveLength(0);
  });
  it("token session with a deadline under today's deployment: refused before anything is sent", async () => {
    const client = new ccc.ClientPublicTestnet();
    const o = await owner(client, [CODE_CELL]);
    const xudt = await client.getKnownScript(ccc.KnownScript.XUdt);
    const type = { codeHash: xudt.codeHash, hashType: xudt.hashType, args: "0x" + "22".repeat(32) };
    await expect(
      openSession(o.signer, newSession(), TEST_DEPLOYMENT, { budget: 300n * CKB, minInterval: 24n, token: { type, amount: 1n, maxPerTx: 1n }, deadline: "expiresAt", onWarning: () => {} }),
    ).rejects.toThrow(SessionPolicyError);
    expect(o.sent).toHaveLength(0);
  });

  it("minInterval 23 is refused (T6 floor 24), nothing sent", async () => {
    const r = await open(CAPABLE, { deadline: "expiresAt", minInterval: 23n });
    expect(r.result).toMatchObject({ reason: "deadline-terms" });
    expect(r.sent).toHaveLength(0);
  });
  it("no minInterval (0) is refused with a deadline", async () => {
    const r = await open(CAPABLE, { deadline: "expiresAt", minInterval: undefined });
    expect(r.result).toMatchObject({ reason: "deadline-terms" });
  });
  it("a missing, invalid or zero expiresAt is refused (never writes 0)", async () => {
    for (const expiresAt of [new Date(0), new Date(Number.NaN), undefined as unknown as Date]) {
      const session: Session = { ...newSession(), policy: { expiresAt, scope: { maxPerTx: 5n * CKB } } };
      const r = await open(CAPABLE, { deadline: "expiresAt" }, undefined, session);
      expect(r.result).toBeInstanceOf(Error);
      expect(r.sent).toHaveLength(0);
    }
  });
  it("a timestamp deadline before expiresAt, or in the past, is refused", async () => {
    const before = await open(CAPABLE, { deadline: { at: new Date(Date.now() + 60_000) } });
    expect(before.result).toMatchObject({ reason: "deadline-terms" });
    const past = await open(CAPABLE, { deadline: { at: new Date(Date.now() - 1000) } }, undefined, newSession(-500 + 3_600_000));
    expect(past.result).toMatchObject({ reason: "deadline-terms" });
  });
  it("a block deadline at or below the tip is refused", async () => {
    const r = await open(CAPABLE, { deadline: { block: 20_000_000n } });
    expect(r.result).toMatchObject({ reason: "deadline-terms" });
  });
  it("a block deadline the chain could reach before expiresAt is refused (review I3, 8 s a block)", async () => {
    // Tip 20,000,000; expiresAt in 1 h = 3600 s = 450 blocks at DEADLINE_FASTEST_BLOCK_SECONDS.
    expect(DEADLINE_FASTEST_BLOCK_SECONDS).toBe(8n);
    for (const block of [20_000_001n, 20_000_449n]) {
      const r = await open(CAPABLE, { deadline: { block } });
      expect(r.result).toMatchObject({ reason: "deadline-terms" });
      expect((r.result as Error).message).toMatch(/before expiresAt.*use block 20000450 or later/);
      expect(r.sent).toHaveLength(0);
    }
    const ok = await open(CAPABLE, { deadline: { block: 20_000_450n } });
    expect((ok.result as { binding: OnChainBinding }).binding.deadline).toBe(20_000_450n);
    expect(ok.sent).toHaveLength(1);
  });
  it("the block check scales with expiresAt: 10 minutes away needs 75 blocks", async () => {
    const short = newSession(600_000);
    const early = await open(CAPABLE, { deadline: { block: 20_000_074n } }, undefined, short);
    expect(early.result).toMatchObject({ reason: "deadline-terms" });
    const ok = await open(CAPABLE, { deadline: { block: 20_000_075n } }, undefined, newSession(600_000));
    expect(ok.result).not.toBeInstanceOf(Error);
  });
  it("a timestamp above 2^35 s is refused", async () => {
    const r = await open(CAPABLE, { deadline: { at: new Date(Number((1n << 35n) + 10n) * 1000) } });
    expect(r.result).toMatchObject({ reason: "deadline-terms" });
  });

  it('"expiresAt" under a listed binary: one 88-byte session cell whose deadline is expiresAt in seconds; binding keeps it', async () => {
    const r = await open(CAPABLE, { deadline: "expiresAt" });
    expect(r.result).not.toBeInstanceOf(Error);
    const { binding } = r.result as { binding: OnChainBinding };
    const want = absoluteTimestampSince(r.session.policy.expiresAt);
    expect(binding.deadline).toBe(want);
    expect(r.sent).toHaveLength(1);
    const cell = r.sent[0].outputs[0];
    expect(cell.lock.codeHash).toBe(CAPABLE.codeHash);
    const args = decodeSessionArgs(cell.lock.args)!;
    expect(ccc.bytesFrom(cell.lock.args)).toHaveLength(88);
    expect(args.deadline).toEqual({ since: want, wellFormed: true });
    expect(args.ownerLockHash).toBe(r.ownerLock.hash());
    // The kit finds the cell again from the binding (spend, close).
    const client = new ccc.ClientPublicTestnet();
    expect((await sessionLockOf(r.session, client, CAPABLE, binding)).eq(cell.lock)).toBe(true);
  });
  it("{ block } writes a block-number deadline", async () => {
    const r = await open(CAPABLE, { deadline: { block: 30_000_000n } });
    const { binding } = r.result as { binding: OnChainBinding };
    expect(binding.deadline).toBe(30_000_000n);
    expect(decodeSessionArgs(r.sent[0].outputs[0].lock.args)?.deadline?.since).toBe(30_000_000n);
  });
  it("without a deadline: the same 80-byte args as before, under today's deployment too", async () => {
    const r = await open(TEST_DEPLOYMENT, {}, [CODE_CELL]);
    expect(r.result).not.toBeInstanceOf(Error);
    expect(ccc.bytesFrom(r.sent[0].outputs[0].lock.args)).toHaveLength(80);
    expect((r.result as { binding: OnChainBinding }).binding.deadline).toBeUndefined();
  });
  it("a stored binding keeps its deadline across serialize/deserialize", async () => {
    const r = await open(CAPABLE, { deadline: "expiresAt" });
    const { binding } = r.result as { binding: OnChainBinding };
    const back = deserializeSession(serializeSession({ ...r.session, onchain: binding }));
    expect(back.onchain?.deadline).toBe(binding.deadline);
  });
});

describe("SESSION_LOCK_ERRORS 21-24", () => {
  it("names the return-mode codes and sessionLockErrorFrom reads them", () => {
    for (const code of [21, 22, 23, 24]) expect(SESSION_LOCK_ERRORS[code]).toBeTruthy();
    expect(sessionLockErrorFrom("TransactionScriptError { source: Inputs[0].Lock, cause: ValidationFailure: see error code 23 on page ...")).toMatchObject({ code: 23 });
  });
});

describe("planReturns: the keeper's split (design, T6 in detail), a pure function", () => {
  const c = (i: number) => ccc.Cell.from({ outPoint: { txHash: h("0" + i), index: 0 }, cellOutput: { lock: OWNER, capacity: 100n * CKB }, outputData: "0x" });
  const tip = 1000n;
  it("cells young for the key until the return can commit go together, first; each other cell alone", () => {
    // window = tip + 1 + 11 = 1012; young: height + 24 > 1012, i.e. height > 988
    const plan = planReturns(
      [
        { cell: c(1), height: 990n },
        { cell: c(2), height: 900n },
        { cell: c(3), height: 1000n },
        { cell: c(4), height: 988n },
        { cell: c(5) },
      ],
      24n,
      tip,
    );
    expect(plan.map((g) => g.map((x) => x.outPoint.txHash))).toEqual([[h("01"), h("03")], [h("02")], [h("04")], [h("05")]]);
  });
  it("no rate limit: every cell in its own return", () => {
    expect(planReturns([{ cell: c(1), height: 999n }, { cell: c(2), height: 999n }], 0n, tip)).toHaveLength(2);
  });
  it("a slower keeper widens the window", () => {
    expect(planReturns([{ cell: c(1), height: 995n }], 24n, tip, 1n)).toEqual([[c(1)]]);
    expect(planReturns([{ cell: c(1), height: 995n }], 24n, tip, 10n)).toHaveLength(1); // alone: contestable
  });
  it("more than 16 young cells split into returns of 16", () => {
    const cells = Array.from({ length: 20 }, (_, i) => ({ cell: c(i), height: 1000n }));
    expect(planReturns(cells, 24n, tip).map((g) => g.length)).toEqual([16, 4]);
  });
});

describe("findOwnedSessionCells / recoverSessions with deadline lengths", () => {
  const ownerLock = ccc.Script.from({ codeHash: h("aa"), hashType: "type", args: "0x" + "11".repeat(20) });
  const lockWith = (d: SessionLockDeployment, deadline: bigint | undefined, p: Partial<SessionLockParams> = {}) =>
    existingSessionLockScript(d, { ...base, ownerLockHash: ownerLock.hash(), ...p }, deadline);
  const cellUnder = (i: number, lock: ccc.Script) =>
    ccc.Cell.from({ outPoint: { txHash: h("0" + (i % 10)), index: i }, cellOutput: { lock, capacity: 300n * CKB }, outputData: "0x" });
  function fakeOwner(
    cells: ccc.Cell[],
    send: (tx: ccc.Transaction) => void = () => {},
    live: (op: ccc.OutPoint) => boolean = () => true,
    history: ccc.Transaction[] = [],
  ) {
    const sent: ccc.Transaction[] = [];
    const sendTransaction = async (tx: ccc.Transaction) => {
      send(tx);
      sent.push(tx);
      return tx.hash();
    };
    const o = {
      client: {
        async *findCells(key: { script: ccc.ScriptLike; scriptSearchMode?: string }) {
          if (key.scriptSearchMode === "exact") return yield* (o as unknown as { findCells(): AsyncGenerator<ccc.Cell> }).findCells();
          const s = ccc.Script.from(key.script);
          for (const c of cells) if (c.cellOutput.lock.codeHash === s.codeHash && c.cellOutput.lock.args.startsWith(s.args)) yield c;
        },
        sendTransaction,
        // Committed transactions that spent session cells, newest first, as the indexer lists them.
        async *findTransactionsByLock() {
          for (const tx of history) yield { txHash: tx.hash(), blockNumber: 1n, txIndex: 1n, cells: [{ isInput: true, cellIndex: 0n }] };
        },
        getTransaction: async (hash: ccc.HexLike) => {
          const tx = history.find((t) => t.hash() === ccc.hexFrom(hash));
          return tx && { transaction: tx, status: "committed", blockNumber: 1n };
        },
        getCellLive: async (op: ccc.OutPointLike) => (live(ccc.OutPoint.from(op)) ? cells.find((c) => c.outPoint.eq(ccc.OutPoint.from(op))) : undefined),
      },
      getRecommendedAddressObj: async () => ({ script: ownerLock }),
      async *findCells() {
        yield ccc.Cell.from({ outPoint: { txHash: h("99"), index: 0 }, cellOutput: { lock: ownerLock, capacity: 100n * CKB }, outputData: "0x" });
      },
      signTransaction: async (tx: ccc.Transaction) => tx,
      sendTransaction,
    } as unknown as ccc.Signer;
    return { owner: o, sent, history };
  }

  it("under a listed binary: 88- and 120-byte (plain) cells are found and swept", async () => {
    vi.spyOn(ccc.Transaction.prototype, "completeFeeBy").mockResolvedValue([0, false] as never);
    const cells = [cellUnder(1, lockWith(CAPABLE, 1000n)), cellUnder(2, lockWith(CAPABLE, 1000n, { recipientLockHash: h("03") })), cellUnder(3, lockWith(CAPABLE, undefined))];
    const { owner: o, sent } = fakeOwner(cells);
    expect(await findOwnedSessionCells(o, CAPABLE)).toHaveLength(3);
    expect(await recoverSessions(o, CAPABLE)).toMatchObject({ recovered: 900n * CKB, cells: 3, failed: 0 });
    expect(sent).toHaveLength(1);
  });
  it("a malformed deadline is still a sweepable cell (owner mode ignores it)", async () => {
    const cells = [cellUnder(1, lockWith(CAPABLE, (1n << 63n) | 7n))];
    expect(await findOwnedSessionCells(fakeOwner(cells).owner, CAPABLE)).toHaveLength(1);
  });
  it("under any other binary (the legacy deployments), deadline lengths are left out: that code refuses them even in owner mode", async () => {
    for (const d of TESTNET_LEGACY_DEPLOYMENTS) {
      const cells = [cellUnder(1, lockWith(d, 1000n)), cellUnder(2, lockWith(d, undefined))];
      const found = await findOwnedSessionCells(fakeOwner(cells).owner, d);
      expect(found.map((c) => ccc.bytesFrom(c.cellOutput.lock.args).length)).toEqual([80]);
    }
  });
  it("still drops malformed lengths (89 bytes) under a listed binary", async () => {
    const bad = ccc.Script.from({ codeHash: CAPABLE.codeHash, hashType: CAPABLE.hashType, args: ownerLock.hash() + "00".repeat(57) });
    expect(await findOwnedSessionCells(fakeOwner([cellUnder(1, bad)]).owner, CAPABLE)).toHaveLength(0);
  });
  it("T11: a session whose cells a deadline return took first counts as returned, not failed", async () => {
    vi.spyOn(ccc.Transaction.prototype, "completeFeeBy").mockResolvedValue([0, false] as never);
    const returned = cellUnder(1, lockWith(CAPABLE, 1000n));
    const kept = cellUnder(2, lockWith(CAPABLE, undefined, { sessionLockHash: h("05") }));
    const deadKey = ccc.hexFrom(returned.outPoint.toBytes());
    const { owner: o, sent, history } = fakeOwner(
      [returned, kept],
      (tx) => {
        if (tx.inputs.some((i) => i.previousOutput.eq(returned.outPoint))) throw new Error(`TransactionFailedToResolve: Resolve failed Dead(OutPoint(${deadKey}))`);
      },
      (op) => !op.eq(returned.outPoint),
    );
    // The return that took it: its one output is the owner's (R3).
    const ret = ccc.Transaction.from({ inputs: [{ previousOutput: returned.outPoint, since: 1000n }], outputs: [{ lock: ownerLock, capacity: 299n * CKB }], outputsData: ["0x"] });
    history.push(ret);
    const r = await recoverSessions(o, CAPABLE);
    expect(r).toMatchObject({ recovered: 300n * CKB, cells: 1, failed: 0, returned: 1 });
    expect(sent).toHaveLength(1);
  });

  // L1 (review, 8 Dec): "returned" needs positive evidence that the cells went to the owner.
  function deadSession(err: "Dead" | "Unknown") {
    vi.spyOn(ccc.Transaction.prototype, "completeFeeBy").mockResolvedValue([0, false] as never);
    const gone = cellUnder(1, lockWith(CAPABLE, 1000n));
    const key = ccc.hexFrom(gone.outPoint.toBytes());
    const { owner: o, sent, history } = fakeOwner(
      [gone],
      (tx) => {
        if (tx.inputs.some((i) => i.previousOutput.eq(gone.outPoint))) throw new Error(`TransactionFailedToResolve: Resolve failed ${err}(OutPoint(${key}))`);
      },
      (op) => !op.eq(gone.outPoint),
    );
    return { gone, o, sent, history };
  }
  it("L1: cells the key spent into its own change are failed, not returned", async () => {
    const keyLock = ccc.Script.from({ codeHash: h("bb"), hashType: "type", args: "0x" + "22".repeat(20) });
    const { gone, o, history } = deadSession("Dead");
    // The key's spend: a payment out and change back under the session lock.
    const spend = ccc.Transaction.from({
      inputs: [{ previousOutput: gone.outPoint }],
      outputs: [{ lock: keyLock, capacity: 5n * CKB }, { lock: gone.cellOutput.lock, capacity: 294n * CKB }],
      outputsData: ["0x", "0x"],
    });
    history.push(spend);
    const r = await recoverSessions(o, CAPABLE);
    expect(r).toMatchObject({ cells: 0, failed: 1 });
    expect(r.returned).toBeUndefined();
  });
  it("L1: one output, but not to the owner: failed", async () => {
    const { gone, o, history } = deadSession("Dead");
    const other = ccc.Script.from({ codeHash: h("cc"), hashType: "type", args: "0x" });
    const spend = ccc.Transaction.from({ inputs: [{ previousOutput: gone.outPoint }], outputs: [{ lock: other, capacity: 299n * CKB }], outputsData: ["0x"] });
    history.push(spend);
    const r = await recoverSessions(o, CAPABLE);
    expect(r).toMatchObject({ failed: 1 });
    expect(r.returned).toBeUndefined();
  });
  it("L1: Dead with no spending transaction found (not indexed yet): failed", async () => {
    const { o } = deadSession("Dead");
    const r = await recoverSessions(o, CAPABLE);
    expect(r).toMatchObject({ failed: 1 });
    expect(r.returned).toBeUndefined();
  });
  it("L1: Unknown (a lagging node) is failed, even beside a return-shaped transaction", async () => {
    const { gone, o, history } = deadSession("Unknown");
    const ret = ccc.Transaction.from({ inputs: [{ previousOutput: gone.outPoint, since: 1000n }], outputs: [{ lock: ownerLock, capacity: 299n * CKB }], outputsData: ["0x"] });
    history.push(ret);
    const r = await recoverSessions(o, CAPABLE);
    expect(r).toMatchObject({ failed: 1 });
    expect(r.returned).toBeUndefined();
  });
  it("L1: a session without a deadline is failed on Dead, as in 2.6.0, whatever the history", async () => {
    vi.spyOn(ccc.Transaction.prototype, "completeFeeBy").mockResolvedValue([0, false] as never);
    const gone = cellUnder(1, lockWith(CAPABLE, undefined));
    const key = ccc.hexFrom(gone.outPoint.toBytes());
    const ret = ccc.Transaction.from({ inputs: [{ previousOutput: gone.outPoint }], outputs: [{ lock: ownerLock, capacity: 299n * CKB }], outputsData: ["0x"] });
    const { owner: o } = fakeOwner(
      [gone],
      () => {
        throw new Error(`TransactionFailedToResolve: Resolve failed Dead(OutPoint(${key}))`);
      },
      () => false,
      [ret],
    );
    const r = await recoverSessions(o, CAPABLE);
    expect(r).toMatchObject({ failed: 1 });
    expect(r.returned).toBeUndefined();
  });
});

describe("closeSession racing a deadline return (impl notes, point 5; review 8 Dec)", () => {
  // A mocked node as in test/review-24nov.test.ts: the CCC client, fee completion and
  // signing are real; only its RPC calls are replaced.
  it("a sweep killed by a return that committed first is rebuilt once: no sweep, the key cell still comes back", async () => {
    const client = new ccc.ClientPublicTestnet();
    const owner = new ccc.SignerCkbPrivateKey(client, h("07"));
    const session = createSession({ expiresAt: new Date(Date.now() + 3_600_000), scope: { maxPerTx: 5n * CKB } });
    const ownerLock = (await owner.getRecommendedAddressObj()).script;
    const binding: OnChainBinding = {
      ownerLock: { codeHash: ownerLock.codeHash, hashType: ownerLock.hashType, args: ownerLock.args },
      minInterval: 24n,
      deadline: absoluteBlockSince(900n),
    };
    const lock = await sessionLockOf(session, client, CAPABLE, binding);
    expect(ccc.bytesFrom(lock.args)).toHaveLength(88);
    const keyLock = await keyLockOf(session, client);
    const at = (txHash: ccc.Hex, index: number, out: ccc.CellOutputLike) => ccc.Cell.from({ outPoint: { txHash, index }, cellOutput: out, outputData: "0x" });
    const sessionCell = at(h("a1"), 0, { lock, capacity: 300n * CKB });
    const keyCell = at(h("b1"), 0, { lock: keyLock, capacity: 100n * CKB });
    const live = [sessionCell, keyCell, at(h("d1"), 0, { lock: ownerLock, capacity: 200n * CKB })];
    const c = client as unknown as Record<string, unknown>;
    c.findCellsPagedNoCache = async (k: ccc.ClientIndexerSearchKeyLike) => ({ cells: [...indexerFind(live, k)], lastCursor: "0x" });
    c.getCell = async (op: ccc.OutPointLike) => live.find((x) => x.outPoint.eq(ccc.OutPoint.from(op)))?.clone();
    c.getCellLiveNoCache = async (op: ccc.OutPointLike) => live.find((x) => x.outPoint.eq(ccc.OutPoint.from(op)));
    c.getTip = async () => 1000n;
    c.getFeeRate = async () => 1000n;
    c.getTransactionNoCache = async () => undefined;
    const sent: ccc.Transaction[] = [];
    const refused: ccc.Transaction[] = [];
    c.sendTransactionNoCache = async (tx: ccc.TransactionLike) => {
      const t = ccc.Transaction.from(tx);
      const i = live.indexOf(sessionCell);
      if (i >= 0 && t.inputs.some((x) => x.previousOutput.eq(sessionCell.outPoint))) {
        // A keeper's return committed just before the owner's sweep reached the node.
        live.splice(i, 1);
        refused.push(t);
        throw new Error(`TransactionFailedToResolve: Resolve failed Dead(OutPoint(${ccc.hexFrom(sessionCell.outPoint.toBytes())}))`);
      }
      sent.push(t);
      return t.hash();
    };
    vi.spyOn(Math, "random").mockReturnValue(0); // the rebuild's back-off, at its shortest

    const r = await closeSession(owner, session, CAPABLE, binding);
    expect(refused).toHaveLength(1); // the sweep, built while the session cell was live
    expect(r.sweepTx).toBeUndefined(); // rebuilt from live cells: nothing left to sweep
    expect(r.keyError).toBeUndefined();
    expect(r.keyTx).toBe(sent[0].hash());
    expect(sent).toHaveLength(1);
    expect(sent[0].inputs.map((x) => x.previousOutput.txHash)).toEqual([keyCell.outPoint.txHash]);
    expect(sent[0].outputs.every((o) => o.lock.eq(ownerLock))).toBe(true);
  }, 15_000);
});

// ---------------------------------------------------------------------------
// revokeExpired and findExpiredSessions on the fuzz harness's fake chain; where
// the new binary is built, every return sent is run through it in CKB-VM.

describe.skipIf(!NEW_LOCK_CODE)("revokeExpired / findExpiredSessions, returns verified in CKB-VM by the new binary", () => {
  const D = 1_000_000n; // a block deadline, far below the fake tip (2^57)
  const dep = (): SessionLockDeployment => ({ ...TESTNET_DEPLOYMENT, codeHash: NEW_LOCK_CODE!.codeHash });
  const sessionLock = (deadline: bigint, p: Partial<SessionLockParams> = {}) =>
    existingSessionLockScript(dep(), { ownerLockHash: OWNER.hash(), sessionLockHash: KEY.hash(), maxPerTx: 5n * CKB, minInterval: 24n, ...p }, deadline);

  function chain(seed: number) {
    const cells = new Cells(new Rng(seed), NEW_LOCK_CODE!);
    const { client, sent } = fakeClient(cells);
    return { cells, client, sent };
  }

  it("plain session: young cells in one return first, the mature one alone; every return accepted by the lock", async () => {
    const { cells, client, sent } = chain(1);
    const lock = sessionLock(D);
    cells.add({ lock, capacity: 300n * CKB, age: 2n });
    cells.add({ lock, capacity: 200n * CKB, age: 3n });
    cells.add({ lock, capacity: 400n * CKB, age: 500n });
    cells.add({ lock, capacity: 100n * CKB, type: TOKEN, data: "0x" + "00".repeat(16) }); // planted typed cell: left out (R4)
    const r = await revokeExpired(client, dep(), { lock, ownerLock: OWNER });
    expect(r).toMatchObject({ cells: 3, returned: 900n * CKB - ("fee" in r ? r.fee : 0n) });
    expect(sent.map((t) => t.inputs.length)).toEqual([2, 1]);
    for (const tx of sent) {
      expect(tx.inputs.every((i) => i.since === D)).toBe(true);
      expect(tx.outputs).toHaveLength(1);
      expect(tx.outputs[0].lock.eq(OWNER)).toBe(true);
      const spent = tx.inputs.reduce((s, i) => s + cells.get(i.previousOutput)!.cellOutput.capacity, 0n);
      expect(spent - tx.outputs[0].capacity).toBeLessThanOrEqual(REVOKE_FEE_CAP);
      expect((await cells.run(tx)).map((x) => x.code)).toEqual([0]);
    }
  });

  it("token session: every unit back in one 16-byte token cell, accepted by the lock", async () => {
    const { cells, client, sent } = chain(2);
    const lock = sessionLock(D, { token: { typeHash: TOKEN.hash(), maxPerTx: 5n }, recipientLockHash: h("03") });
    cells.add({ lock, capacity: 300n * CKB, type: TOKEN, data: ccc.hexFrom(ccc.numLeToBytes(70n, 16)) });
    const r = await revokeExpired(client, dep(), { lock, ownerLock: OWNER });
    expect(r).toMatchObject({ cells: 1, returnedTokens: 70n });
    expect(sent[0].outputs[0].type?.eq(TOKEN)).toBe(true);
    expect(sent[0].outputsData[0]).toBe(ccc.hexFrom(ccc.numLeToBytes(70n, 16)));
    expect((await cells.run(sent[0])).map((x) => x.code)).toEqual([0]);
  });

  it("before the deadline: notYet, nothing sent", async () => {
    const { cells, client, sent } = chain(3);
    const lock = sessionLock(D);
    cells.add({ lock, capacity: 300n * CKB });
    Object.assign(client, { getTip: async () => D - 2n }); // the next block is D - 1
    const r = await revokeExpired(client, dep(), { lock, ownerLock: OWNER });
    expect(r).toMatchObject({ notYet: { reached: false, now: D - 1n, deadline: { block: D } } });
    expect(sent).toHaveLength(0);
  });

  it("timestamp deadline: compared with the node's median time (get_blockchain_info), seconds against ms", async () => {
    const { cells, client, sent } = chain(4);
    const at = 1_800_000_000n;
    const lock = sessionLock((0b10n << 61n) | at);
    cells.add({ lock, capacity: 300n * CKB });
    let median = at * 1000n - 1n;
    Object.assign(client, { requestor: { request: async () => ({ median_time: ccc.numToHex(median) }) } });
    expect(await revokeExpired(client, dep(), { lock, ownerLock: OWNER })).toMatchObject({ notYet: { reached: false } });
    median = at * 1000n;
    const r = await revokeExpired(client, dep(), { lock, ownerLock: OWNER });
    expect(r).toMatchObject({ cells: 1 });
    expect(sent[0].inputs[0].since).toBe((0b10n << 61n) | at);
    expect((await cells.run(sent[0])).map((x) => x.code)).toEqual([0]);
  });

  it("nothingFound when no cell is left; refuses a wrong ownerLock, no deadline, a malformed one, another deployment", async () => {
    const { client } = chain(5);
    expect(await revokeExpired(client, dep(), { lock: sessionLock(D), ownerLock: OWNER })).toEqual({ nothingFound: true });
    await expect(revokeExpired(client, dep(), { lock: sessionLock(D), ownerLock: KEY })).rejects.toThrow(SessionPolicyError);
    const legacyArgs = existingSessionLockScript(dep(), { ownerLockHash: OWNER.hash(), sessionLockHash: KEY.hash(), maxPerTx: 1n });
    await expect(revokeExpired(client, dep(), { lock: legacyArgs, ownerLock: OWNER })).rejects.toThrow(/no deadline/);
    await expect(revokeExpired(client, dep(), { lock: sessionLock((1n << 63n) | D), ownerLock: OWNER })).rejects.toThrow(/malformed/);
    await expect(revokeExpired(client, TESTNET_LEGACY_DEPLOYMENTS[0], { lock: sessionLock(D), ownerLock: OWNER })).rejects.toThrow(/deployment/);
  });

  it("a fee rate whose fee is above REVOKE_FEE_CAP is refused locally, nothing sent", async () => {
    const { cells, client, sent } = chain(6);
    const lock = sessionLock(D);
    cells.add({ lock, capacity: 300n * CKB });
    await expect(revokeExpired(client, dep(), { lock, ownerLock: OWNER }, { feeRate: 1_000_000n })).rejects.toThrow(/REVOKE_FEE_CAP/);
    expect(sent).toHaveLength(0);
  });

  it("an owner lock too large for what the cell holds: refused locally (only the owner can sweep)", async () => {
    const { cells, client, sent } = chain(7);
    const big = ccc.Script.from({ codeHash: h("aa"), hashType: "type", args: "0x" + "ab".repeat(400) });
    const lock = existingSessionLockScript(dep(), { ownerLockHash: big.hash(), sessionLockHash: KEY.hash(), maxPerTx: 1n, minInterval: 24n }, D);
    cells.add({ lock, capacity: 130n * CKB });
    await expect(revokeExpired(client, dep(), { lock, ownerLock: big })).rejects.toThrow(/does not fit/);
    expect(sent).toHaveLength(0);
  });

  it("findExpiredSessions lists the owner's expired sessions with their cells, not the unexpired or malformed ones", async () => {
    const { cells, client } = chain(8);
    const expired = sessionLock(D);
    const later = sessionLock(2n * D, { maxPerTx: 6n * CKB });
    Object.assign(client, { getTip: async () => D + 5n });
    const malformed = sessionLock((1n << 63n) | D, { maxPerTx: 7n * CKB });
    cells.add({ lock: expired, capacity: 300n * CKB });
    cells.add({ lock: expired, capacity: 100n * CKB });
    cells.add({ lock: later, capacity: 300n * CKB });
    cells.add({ lock: malformed, capacity: 300n * CKB });
    const found = await findExpiredSessions(client, dep(), { ownerLock: OWNER });
    expect(found).toHaveLength(1);
    expect(found[0].lock.eq(expired)).toBe(true);
    expect(found[0].cells).toHaveLength(2);
    expect(found[0].ownerLock?.eq(OWNER)).toBe(true);
    expect(found[0].deadline).toMatchObject({ reached: true, deadline: { block: D } });
  });

  // Review L3 (8 Dec): without ownerLock the search used to stop after `limit` cells, so
  // cells planted to sort first hid every real session after them.
  it("L3: without ownerLock, cells that sort first do not hide an expired session after them (paged)", async () => {
    const { cells, client } = chain(9);
    Object.assign(client, { getTip: async () => D + 5n });
    const planter = h("00");
    for (let i = 0; i < 5; i++) {
      // Legacy lengths, and well-formed deadline sessions not yet expired, all under a planter's hash.
      cells.add({ lock: existingSessionLockScript(dep(), { ownerLockHash: planter, sessionLockHash: KEY.hash(), maxPerTx: BigInt(i + 1) }), capacity: 100n * CKB });
      cells.add({ lock: existingSessionLockScript(dep(), { ownerLockHash: planter, sessionLockHash: KEY.hash(), maxPerTx: BigInt(i + 1), minInterval: 24n }, 2n * D), capacity: 100n * CKB });
    }
    const expired = sessionLock(D);
    cells.add({ lock: expired, capacity: 300n * CKB });
    const found = await findExpiredSessions(client, dep(), { limit: 3 });
    expect(found.map((s) => s.lock.hash())).toEqual([expired.hash()]);
    // The same, one page per call: the cursor walks every cell, then ends.
    const seen: ccc.Hex[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const page = await findExpiredSessionsPage(client, dep(), { limit: 3, ...(cursor !== undefined && { cursor }) });
      seen.push(...page.sessions.map((s) => s.lock.hash()));
      cursor = page.cursor;
      pages++;
    } while (cursor !== undefined);
    expect(seen).toEqual([expired.hash()]);
    expect(pages).toBe(4); // 11 cells, 3 a page
    await expect(findExpiredSessions(client, dep(), { limit: 0 })).rejects.toThrow(RangeError);
    await expect(findExpiredSessions(client, dep(), { limit: 10_001 })).rejects.toThrow(RangeError);
  });

  it("L3: under a binary without the return path nothing is listed (no return could spend there)", async () => {
    const { cells, client } = chain(10);
    Object.assign(client, { getTip: async () => D + 5n });
    const lock = existingSessionLockScript(TESTNET_LEGACY_DEPLOYMENTS[0], { ownerLockHash: OWNER.hash(), sessionLockHash: KEY.hash(), maxPerTx: 1n, minInterval: 24n }, D);
    cells.add({ lock, capacity: 300n * CKB });
    expect(await findExpiredSessions(client, TESTNET_LEGACY_DEPLOYMENTS[0], { ownerLock: OWNER })).toEqual([]);
    expect(await findExpiredSessionsPage(client, TESTNET_LEGACY_DEPLOYMENTS[0])).toEqual({ sessions: [] });
  });
});

it("FAKE_CODE (today's stand-in) is not on the mocked allowlist; CAPABLE_CODE is", async () => {
  const { DEADLINE_CAPABLE_BINARIES } = await import("../src/lock.js");
  expect(DEADLINE_CAPABLE_BINARIES).toContain(ccc.hashCkb(CAPABLE_CODE));
  expect(DEADLINE_CAPABLE_BINARIES).not.toContain(ccc.hashCkb(FAKE_CODE));
});
