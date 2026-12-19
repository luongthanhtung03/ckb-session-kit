/**
 * `openSubscription({ deadline })` (2.8.0): a subscription that ends on its
 * own. The same checks as `openSession`'s `deadline` (test/deadline-library.test.ts),
 * with `periodBlocks` as the rate limit and no `expiresAt`; then every path a
 * subscription takes with deadline-length args (120 bytes, 168 with a token):
 * charges, cancel, the keeper's return after the deadline, recovery. Where the
 * deployed binary is built (test/fixtures/lock-binaries.ts), each transaction the
 * library builds for such a subscription is run through it in CKB-VM.
 *
 * The allowlist is mocked to hold a stand-in code (as in subscription.test.ts),
 * so the opening cases need no contract build.
 */
import { ccc } from "@ckb-ccc/core";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/lock.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lock.js")>();
  const { hashCkb, hexFrom } = (await import("@ckb-ccc/core")).ccc;
  return { ...actual, DEADLINE_CAPABLE_BINARIES: Object.freeze([...actual.DEADLINE_CAPABLE_BINARIES, hashCkb(hexFrom("0x7f454c46" + "dd".repeat(60)))]) };
});

import { absoluteBlockSince, absoluteTimestampSince, decodeSessionArgs, TESTNET_LEGACY_DEPLOYMENTS, type SessionLockDeployment } from "../src/lock.js";
import { DEADLINE_MIN_INTERVAL, findOwnedSessionCells, recoverSessions } from "../src/onchain.js";
import { findExpiredSessions, revokeExpired } from "../src/revoke.js";
import { SessionPolicyError } from "../src/session.js";
import { cancelSubscription, chargeSubscription, openSubscription, subscriptionLock, type Subscription } from "../src/subscription.js";
import { CODE_CELL, TEST_DEPLOYMENT as d } from "./fixtures/deployment.js";
import { Cells, CKB, DEPLOYMENT, fakeClient as chainClient, NEW_LOCK_CODE, Rng } from "./fuzz/harness.js";

const h = (b: string) => ("0x" + b.repeat(32)) as ccc.Hex;
const CAPABLE_CODE = ccc.hexFrom("0x7f454c46" + "dd".repeat(60));
/** A deployment of a binary with the deadline return path (on the mocked allowlist). */
const dc: SessionLockDeployment = { ...d, codeHash: ccc.hashCkb(CAPABLE_CODE) };
const capableCodeCell = ccc.Cell.from({ ...CODE_CELL, outputData: CAPABLE_CODE });
const TIP = 1000n;
const PERIOD = 24n;
const units = (v: bigint) => ccc.hexFrom(ccc.numLeToBytes(v, 16));

afterEach(() => vi.restoreAllMocks());

let n = 0;
const cellOf = (lock: ccc.Script, capacity: bigint, extra: Partial<ccc.CellOutputLike> = {}, data = "0x") =>
  ccc.Cell.from({ outPoint: { txHash: h("0" + (n++ % 10)), index: n }, cellOutput: { lock, capacity, ...extra }, outputData: data });

/** A testnet client whose chain is `cells`, tip block 1000, whose dep holds `code`; records what it would send. */
function mockClient(cells: ccc.Cell[], code: ccc.Cell) {
  const sent: ccc.Transaction[] = [];
  const at = (op: ccc.OutPointLike) => cells.find((c) => c.outPoint.eq(ccc.OutPoint.from(op)));
  const client = Object.assign(new ccc.ClientPublicTestnet(), {
    async *findCells(key: ccc.ClientIndexerSearchKeyLike) {
      const k = ccc.ClientIndexerSearchKey.from(key);
      for (const c of cells) if (c.cellOutput.lock.eq(k.script)) yield c;
    },
    async *findCellsByLock(lock: ccc.ScriptLike) {
      for (const c of cells) if (c.cellOutput.lock.eq(ccc.Script.from(lock))) yield c;
    },
    async *findTransactionsByLock() {},
    getCellLive: async (op: ccc.OutPointLike) => at(op) ?? (code.outPoint.eq(ccc.OutPoint.from(op)) ? code : undefined),
    getCell: async (op: ccc.OutPointLike) => at(op),
    getTip: async () => TIP,
    getTransactionNoCache: async () => ({ blockNumber: 900n, status: "committed", transaction: ccc.Transaction.default() }),
    sendTransaction: async (tx: ccc.Transaction) => {
      sent.push(tx);
      return tx.hash();
    },
  });
  return { client: client as unknown as ccc.Client, sent };
}

describe("openSubscription({ deadline }): openSession's checks, with periodBlocks as the rate limit", () => {
  type Opts = Parameters<typeof openSubscription>[2];
  async function open(dep: SessionLockDeployment, o: Partial<Opts>, code = capableCodeCell, token?: (client: ccc.Client) => Promise<ccc.Script>) {
    const probe = mockClient([], code).client;
    const subscriber0 = new ccc.SignerCkbPrivateKey(probe, h("51"));
    const subscriberLock = (await subscriber0.getRecommendedAddressObj()).script;
    const chargerLock = (await new ccc.SignerCkbPrivateKey(probe, h("c1")).getRecommendedAddressObj()).script;
    const payToLock = ccc.Script.from({ ...(await probe.getKnownScript(ccc.KnownScript.AnyoneCanPay)), args: "0x" + "77".repeat(20) });
    const type = token && (await token(probe));
    const own = cellOf(subscriberLock, 2000n * CKB);
    const ownTokens = type && cellOf(subscriberLock, 300n * CKB, { type }, units(100n));
    const cells = [own, cellOf(payToLock, 200n * CKB), ...(type && ownTokens ? [ownTokens, cellOf(payToLock, 142n * CKB, { type }, units(5n))] : [])];
    const { client, sent } = mockClient(cells, code);
    vi.spyOn(ccc.Transaction.prototype, "completeInputsByCapacity").mockImplementation(async function (this: ccc.Transaction) {
      this.inputs.push(ccc.CellInput.from({ previousOutput: own.outPoint }));
      return 1 as never;
    });
    vi.spyOn(ccc.Transaction.prototype, "completeInputsByUdt").mockImplementation(async function (this: ccc.Transaction) {
      this.inputs.push(ccc.CellInput.from({ previousOutput: ownTokens!.outPoint }));
      return 1 as never;
    });
    vi.spyOn(ccc.Transaction.prototype, "completeFeeBy").mockResolvedValue([0, false] as never);
    const subscriber = new ccc.SignerCkbPrivateKey(client, h("51"));
    const result = await openSubscription(subscriber, dep, {
      charger: ccc.Address.fromScript(chargerLock, client).toString(),
      payTo: ccc.Address.fromScript(payToLock, client).toString(),
      price: type ? 2n : 10n * CKB,
      periodBlocks: PERIOD,
      ...(type ? { token: { type, amount: 10n } } : { budget: 200n * CKB }),
      account: "alice",
      ...o,
    }).then(
      (r) => r,
      (e: unknown) => e as Error,
    );
    return { result, sent, subscriberLock };
  }
  const soon = () => ({ at: new Date(Date.now() + 3_600_000) });

  it("under today's stand-in (an unlisted binary) and every legacy deployment: refused, nothing sent", async () => {
    const r = await open(d, { deadline: soon() }, CODE_CELL);
    expect(r.result).toMatchObject({ name: "SessionPolicyError", reason: "deadline-unsupported" });
    expect(r.sent).toHaveLength(0);
    for (const legacy of TESTNET_LEGACY_DEPLOYMENTS) {
      const l = await open(legacy, { deadline: soon() });
      expect(l.result).toBeInstanceOf(SessionPolicyError);
      expect(l.sent).toHaveLength(0);
    }
  });
  it("a type deployment: refused (its code can be upgraded to one without the return path)", async () => {
    const r = await open({ ...dc, hashType: "type" }, { deadline: soon() });
    expect(r.result).toBeInstanceOf(SessionPolicyError);
    expect(r.sent).toHaveLength(0);
  });
  it(`periodBlocks under DEADLINE_MIN_INTERVAL (${DEADLINE_MIN_INTERVAL}) is refused; ${DEADLINE_MIN_INTERVAL} is taken`, async () => {
    const short = await open(dc, { deadline: soon(), periodBlocks: DEADLINE_MIN_INTERVAL - 1n });
    expect(short.result).toMatchObject({ reason: "deadline-terms" });
    expect((short.result as Error).message).toMatch(/periodBlocks must be at least 24/);
    expect(short.sent).toHaveLength(0);
    const ok = await open(dc, { deadline: soon(), periodBlocks: DEADLINE_MIN_INTERVAL });
    expect(ok.result).not.toBeInstanceOf(Error);
    expect(ok.sent).toHaveLength(1);
  });
  it('"expiresAt" is refused: a subscription has none', async () => {
    const r = await open(dc, { deadline: "expiresAt" as never });
    expect(r.result).toMatchObject({ reason: "deadline-terms" });
    expect((r.result as Error).message).toMatch(/no expiresAt/);
  });
  it("a timestamp in the past, invalid, or above 2^35 s is refused; so is a shape it does not know", async () => {
    for (const deadline of [
      { at: new Date(Date.now() - 1000) },
      { at: new Date(Number.NaN) },
      { at: new Date(Number((1n << 35n) + 10n) * 1000) },
      { when: 1 } as never,
    ]) {
      const r = await open(dc, { deadline });
      expect(r.result).toMatchObject({ reason: "deadline-terms" });
      expect(r.sent).toHaveLength(0);
    }
  });
  it("a block at or below the tip is refused; one above it is taken (no expiresAt to keep clear of)", async () => {
    const r = await open(dc, { deadline: { block: TIP } });
    expect(r.result).toMatchObject({ reason: "deadline-terms" });
    const ok = await open(dc, { deadline: { block: TIP + 1n } });
    expect((ok.result as { subscription: Subscription }).subscription.deadline).toBe(absoluteBlockSince(TIP + 1n));
  });

  it("{ at }: one 120-byte subscription cell whose deadline is that time in seconds; the Subscription keeps it", async () => {
    const at = new Date(Date.now() + 3_600_000);
    const r = await open(dc, { deadline: { at } });
    const { subscription } = r.result as { subscription: Subscription };
    expect(subscription.deadline).toBe(absoluteTimestampSince(at));
    const out = r.sent[0].outputs[0];
    expect(ccc.bytesFrom(out.lock.args)).toHaveLength(120);
    expect(decodeSessionArgs(out.lock.args)).toMatchObject({
      ownerLockHash: r.subscriberLock.hash(),
      minInterval: PERIOD,
      maxPerTx: 10n * CKB,
      deadline: { since: absoluteTimestampSince(at), wellFormed: true },
    });
    // Every other call finds the cell from the Subscription alone.
    expect(subscriptionLock(dc, subscription).eq(out.lock)).toBe(true);
    // And without the deadline it is another lock: the 112-byte one.
    expect(ccc.bytesFrom(subscriptionLock(dc, { ...subscription, deadline: undefined }).args)).toHaveLength(112);
  });
  it("the cell is 8 CKB bigger: a budget of 160 CKB is refused, 161 taken", async () => {
    const low = await open(dc, { deadline: soon(), budget: 160n * CKB });
    expect(low.result).toMatchObject({ name: "SessionBalanceError" });
    expect((low.result as Error).message).toMatch(/at least 161/);
    expect(low.sent).toHaveLength(0);
    const ok = await open(dc, { deadline: soon(), budget: 161n * CKB });
    expect(ok.result).not.toBeInstanceOf(Error);
  });
  it("a token subscription: 168-byte args, a 290 CKB cell", async () => {
    const xudt = async (c: ccc.Client) => ccc.Script.from({ ...(await c.getKnownScript(ccc.KnownScript.XUdt)), args: h("33") });
    const r = await open(dc, { deadline: soon() }, capableCodeCell, xudt);
    expect(r.result).not.toBeInstanceOf(Error);
    const out = r.sent[0].outputs[0];
    expect(ccc.bytesFrom(out.lock.args)).toHaveLength(168);
    expect(out.capacity).toBe(290n * CKB);
    expect(decodeSessionArgs(out.lock.args)?.deadline?.wellFormed).toBe(true);
  });
  it("without a deadline: 112-byte args as before, under the unlisted stand-in too", async () => {
    const r = await open(d, {}, CODE_CELL);
    expect(r.result).not.toBeInstanceOf(Error);
    expect(ccc.bytesFrom(r.sent[0].outputs[0].lock.args)).toHaveLength(112);
    expect((r.result as { subscription: Subscription }).subscription.deadline).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// The paths after the opening, on the fuzz harness's fake chain; every
// transaction is run through the deployed binary in CKB-VM.

describe.skipIf(!NEW_LOCK_CODE)("a subscription with a deadline, every path accepted by the deployed lock in CKB-VM", () => {
  const D = 1_000_000n; // a block deadline, far below the harness's tip (2^57): passed
  const LATER = absoluteTimestampSince(new Date("2030-01-01T00:00:00Z")); // not passed for any clock
  const PRICE = 100n * CKB;

  async function setup(seed: number, deadline: bigint, opts: { token?: boolean } = {}) {
    const rng = new Rng(seed);
    const cells = new Cells(rng, NEW_LOCK_CODE!);
    const { client, sent } = chainClient(cells);
    const subscriber = new ccc.SignerCkbPrivateKey(client, rng.hex(32));
    const charger = new ccc.SignerCkbPrivateKey(client, rng.hex(32));
    const subscriberLock = (await subscriber.getRecommendedAddressObj()).script;
    const chargerLock = (await charger.getRecommendedAddressObj()).script;
    const token = opts.token ? ccc.Script.from({ ...(await client.getKnownScript(ccc.KnownScript.XUdt)), args: rng.hex(32) }) : undefined;
    // A token subscription pays into an anyone-can-pay cell of the token; a CKB one into a new cell.
    const payToLock = token
      ? ccc.Script.from({ ...(await client.getKnownScript(ccc.KnownScript.AnyoneCanPay)), args: rng.hex(20) })
      : (await new ccc.SignerCkbPrivateKey(client, rng.hex(32)).getRecommendedAddressObj()).script;
    const sub: Subscription = {
      subscriberLockHash: subscriberLock.hash(),
      chargerLockHash: chargerLock.hash(),
      payToLockHash: payToLock.hash(),
      price: token ? 2n : PRICE,
      periodBlocks: PERIOD,
      ...(token && { token: { type: { codeHash: token.codeHash, hashType: token.hashType, args: token.args } } }),
      deadline,
    };
    const lock = subscriptionLock(DEPLOYMENT, sub);
    expect(ccc.bytesFrom(lock.args)).toHaveLength(token ? 168 : 120);
    cells.add({ lock: chargerLock, capacity: 200n * CKB });
    cells.add({ lock: subscriberLock, capacity: 500n * CKB });
    if (token) {
      cells.add({ lock: payToLock, capacity: 142n * CKB, type: token, data: units(5n) });
    }
    const payTo = ccc.Address.fromScript(payToLock, client).toString();
    return { cells, client, sent, subscriber, charger, subscriberLock, chargerLock, payToLock, payTo, sub, lock, token };
  }
  const codes = async (cells: Cells, tx: ccc.Transaction) => (await cells.run(tx)).map((x) => x.code);

  it("a charge before the deadline: the price to payTo, the change under the same 120-byte lock", async () => {
    const s = await setup(1, LATER);
    s.cells.add({ lock: s.lock, capacity: 461n * CKB, age: 30n });
    await chargeSubscription(s.charger, DEPLOYMENT, s.sub, { payTo: s.payTo });
    const tx = s.sent[0];
    expect(tx.outputs.find((o) => o.lock.eq(s.payToLock))?.capacity).toBe(PRICE);
    expect(tx.outputs.find((o) => o.lock.eq(s.lock))?.capacity).toBe(361n * CKB);
    expect(await codes(s.cells, tx)).toEqual([0]);
  });

  it("a token charge with a deadline (168-byte args): every shannon stays, one price of tokens leaves", async () => {
    const s = await setup(2, LATER, { token: true });
    s.cells.add({ lock: s.lock, capacity: 290n * CKB, type: s.token!, data: units(10n), age: 30n });
    await chargeSubscription(s.charger, DEPLOYMENT, s.sub, { payTo: s.payTo });
    const tx = s.sent[0];
    const change = tx.outputs.findIndex((o) => o.lock.eq(s.lock));
    expect(tx.outputs[change].capacity).toBe(290n * CKB);
    expect(tx.outputsData[change]).toBe(units(8n));
    expect(await codes(s.cells, tx)).toEqual([0]);
  });

  it("the cancel, before or after the deadline: everything back to the subscriber, owner mode", async () => {
    for (const [seed, deadline] of [[3, LATER], [4, D]] as const) {
      const s = await setup(seed, deadline);
      s.cells.add({ lock: s.lock, capacity: 361n * CKB });
      s.cells.add({ lock: s.lock, capacity: 161n * CKB, age: 2n });
      const r = await cancelSubscription(s.subscriber, DEPLOYMENT, s.sub);
      expect(r.refunded).toBe(522n * CKB);
      expect(await codes(s.cells, s.sent[0])).toEqual([0]);
    }
  });

  it("after the deadline the keeper finds it (the subscriber's lock from the opening, past a charge) and returns it", async () => {
    const s = await setup(5, D);
    // The live cell is a charge's change: its creating transaction spent only the
    // subscription's cell and the charger's. The opening, the lock's first
    // transaction, spent the subscriber's cell.
    const charged = s.cells.add({ lock: s.lock, capacity: 361n * CKB, age: 3n });
    const funding = s.cells.add({ lock: s.subscriberLock, capacity: 1000n * CKB });
    const opening = ccc.Transaction.from({ inputs: [{ previousOutput: funding.outPoint }], outputs: [{ lock: s.lock, capacity: 461n * CKB }] });
    const charge = ccc.Transaction.from({
      inputs: [{ previousOutput: { txHash: opening.hash(), index: 0 } }, { previousOutput: s.cells.add({ lock: s.chargerLock, capacity: 100n * CKB }).outPoint }],
    });
    const getTransaction = s.client.getTransaction.bind(s.client);
    Object.assign(s.client, {
      getTransaction: async (hash: ccc.HexLike) => {
        const hx = ccc.hexFrom(hash);
        if (hx === opening.hash()) return { blockNumber: 1n, status: "committed", transaction: opening };
        if (hx === charged.outPoint.txHash) return { blockNumber: 2n, status: "committed", transaction: charge };
        return getTransaction(hash);
      },
      async *findTransactionsByLock(lock: ccc.ScriptLike, _f: unknown, _g: unknown, order: string) {
        expect(ccc.Script.from(lock).eq(s.lock)).toBe(true);
        expect(order).toBe("asc");
        yield { txHash: opening.hash(), blockNumber: 1n, txIndex: 0n, cells: [{ isInput: false, cellIndex: 0n }] };
        yield { txHash: charged.outPoint.txHash, blockNumber: 2n, txIndex: 0n, cells: [{ isInput: true, cellIndex: 0n }, { isInput: false, cellIndex: 0n }] };
      },
    });
    const found = await findExpiredSessions(s.client, DEPLOYMENT);
    expect(found.map((e) => e.lock.hash())).toEqual([s.lock.hash()]);
    expect(found[0].ownerLock?.eq(s.subscriberLock)).toBe(true);

    const r = await revokeExpired(s.client, DEPLOYMENT, { lock: found[0].lock, ownerLock: found[0].ownerLock! });
    expect(r).toMatchObject({ cells: 1 });
    const tx = s.sent[0];
    expect(tx.inputs.every((i) => i.since === D)).toBe(true);
    expect(tx.outputs).toHaveLength(1);
    expect(tx.outputs[0].lock.eq(s.subscriberLock)).toBe(true);
    expect(await codes(s.cells, tx)).toEqual([0]);
  });

  /**
   * Review W12 finding 5: cells planted under the subscription's exact args
   * before its opening. Each planted transaction spent the attacker's cell and
   * left one under the lock; the subscription's own live cell is a charge's
   * change, so the owner is found only from the opening, listed after them.
   */
  async function plantedBeforeOpening(seed: number, planted: number) {
    const s = await setup(seed, D);
    const attackerLock = (await new ccc.SignerCkbPrivateKey(s.client, h("a7")).getRecommendedAddressObj()).script;
    const txs = new Map<ccc.Hex, ccc.Transaction>();
    const listing: { txHash: ccc.Hex; blockNumber: bigint; txIndex: bigint; cells: { isInput: boolean; cellIndex: bigint }[] }[] = [];
    for (let i = 0; i < planted; i++) {
      const cell = s.cells.add({ lock: s.lock, capacity: 130n * CKB, age: 50n });
      const from = s.cells.add({ lock: attackerLock, capacity: 200n * CKB });
      txs.set(cell.outPoint.txHash, ccc.Transaction.from({ inputs: [{ previousOutput: from.outPoint }], outputs: [{ lock: s.lock, capacity: 130n * CKB }] }));
      listing.push({ txHash: cell.outPoint.txHash, blockNumber: 1n, txIndex: BigInt(i), cells: [{ isInput: false, cellIndex: 0n }] });
    }
    const charged = s.cells.add({ lock: s.lock, capacity: 361n * CKB, age: 3n });
    const funding = s.cells.add({ lock: s.subscriberLock, capacity: 1000n * CKB });
    const opening = ccc.Transaction.from({ inputs: [{ previousOutput: funding.outPoint }], outputs: [{ lock: s.lock, capacity: 461n * CKB }] });
    const charge = ccc.Transaction.from({
      inputs: [{ previousOutput: { txHash: opening.hash(), index: 0 } }, { previousOutput: s.cells.add({ lock: s.chargerLock, capacity: 100n * CKB }).outPoint }],
    });
    txs.set(opening.hash(), opening);
    txs.set(charged.outPoint.txHash, charge);
    listing.push({ txHash: opening.hash(), blockNumber: 2n, txIndex: 0n, cells: [{ isInput: false, cellIndex: 0n }] });
    listing.push({ txHash: charged.outPoint.txHash, blockNumber: 3n, txIndex: 0n, cells: [{ isInput: true, cellIndex: 0n }, { isInput: false, cellIndex: 0n }] });
    const getTransaction = s.client.getTransaction.bind(s.client);
    let listed = 0;
    Object.assign(s.client, {
      getTransaction: async (hash: ccc.HexLike) => {
        const tx = txs.get(ccc.hexFrom(hash));
        return tx ? { blockNumber: 1n, status: "committed", transaction: tx } : getTransaction(hash);
      },
      async *findTransactionsByLock(lock: ccc.ScriptLike, _f: unknown, _g: unknown, order: string) {
        expect(ccc.Script.from(lock).eq(s.lock)).toBe(true);
        expect(order).toBe("asc");
        for (const t of listing) {
          listed++;
          yield t;
        }
      },
    });
    return { s, listedCount: () => listed };
  }

  it("cells planted under the exact args before the opening (5 transactions) do not hide the owner: the keeper returns it", async () => {
    const { s } = await plantedBeforeOpening(9, 5);
    const found = await findExpiredSessions(s.client, DEPLOYMENT);
    expect(found.map((e) => e.lock.hash())).toEqual([s.lock.hash()]);
    expect(found[0].ownerLock?.eq(s.subscriberLock)).toBe(true);
    const r = await revokeExpired(s.client, DEPLOYMENT, { lock: found[0].lock, ownerLock: found[0].ownerLock! });
    expect(r).toMatchObject({ cells: 6 });
    const tx = s.sent[0];
    expect(tx.outputs).toHaveLength(1);
    expect(tx.outputs[0].lock.eq(s.subscriberLock)).toBe(true);
    expect(await codes(s.cells, tx)).toEqual([0]);
  });

  it("the opening scan is bounded: 63 planted transactions are passed, 64 leave the owner unknown, and the listing stops there", async () => {
    const near = await plantedBeforeOpening(10, 63);
    expect((await findExpiredSessions(near.s.client, DEPLOYMENT, { limit: 100 }))[0].ownerLock?.eq(near.s.subscriberLock)).toBe(true);
    expect(near.listedCount()).toBe(64);
    const far = await plantedBeforeOpening(11, 64);
    const found = await findExpiredSessions(far.s.client, DEPLOYMENT, { limit: 100 });
    expect(found.map((e) => e.lock.hash())).toEqual([far.s.lock.hash()]);
    expect(found[0].ownerLock).toBeUndefined();
    expect(far.listedCount()).toBe(64);
  });

  it("a token subscription after the deadline: the tokens and the CKB back in one token cell", async () => {
    const s = await setup(6, D, { token: true });
    s.cells.add({ lock: s.lock, capacity: 290n * CKB, type: s.token!, data: units(8n) });
    const r = await revokeExpired(s.client, DEPLOYMENT, { lock: s.lock, ownerLock: s.subscriberLock });
    expect(r).toMatchObject({ cells: 1, returnedTokens: 8n });
    expect(s.sent[0].outputs[0].type?.eq(s.token!)).toBe(true);
    expect(await codes(s.cells, s.sent[0])).toEqual([0]);
  });

  it("before the deadline: no return (notYet), and the keeper lists nothing", async () => {
    const s = await setup(7, absoluteBlockSince(D));
    s.cells.add({ lock: s.lock, capacity: 361n * CKB });
    Object.assign(s.client, { getTip: async () => D - 2n });
    expect(await revokeExpired(s.client, DEPLOYMENT, { lock: s.lock, ownerLock: s.subscriberLock })).toMatchObject({ notYet: { reached: false } });
    expect(await findExpiredSessions(s.client, DEPLOYMENT, { ownerLock: s.subscriberLock })).toEqual([]);
    expect(s.sent).toHaveLength(0);
  });

  it("recovery lists the subscription's cells with the subscriber's sessions and sweeps them", async () => {
    const s = await setup(8, LATER);
    s.cells.add({ lock: s.lock, capacity: 361n * CKB });
    const owned = await findOwnedSessionCells(s.subscriber, DEPLOYMENT);
    expect(owned.map((c) => c.cellOutput.lock.hash())).toEqual([s.lock.hash()]);
    await recoverSessions(s.subscriber, DEPLOYMENT);
    expect(s.sent).toHaveLength(1);
    expect(await codes(s.cells, s.sent[0])).toEqual([0]);
  });
});
