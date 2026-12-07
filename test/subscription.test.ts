import { ccc } from "@ckb-ccc/core";
import { afterEach, describe, expect, it, vi } from "vitest";

// A stand-in code on the deadline-capable allowlist (as in test/deadline-library.test.ts);
// TEST_DEPLOYMENT (FAKE_CODE) stays off it, like today's deployed binary.
vi.mock("../src/lock.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lock.js")>();
  const { hashCkb, hexFrom } = (await import("@ckb-ccc/core")).ccc;
  return { ...actual, DEADLINE_CAPABLE_BINARIES: Object.freeze([...actual.DEADLINE_CAPABLE_BINARIES, hashCkb(hexFrom("0x7f454c46" + "dd".repeat(60)))]) };
});

import { TESTNET_LEGACY_DEPLOYMENTS, type SessionLockDeployment } from "../src/lock.js";
import { codeCellAt, TEST_DEPLOYMENT as d } from "./fixtures/deployment.js";
import { SessionBalanceError } from "../src/onchain.js";
import { SessionPolicyError } from "../src/session.js";
import {
  cancelSubscription,
  chargesLeftOf,
  CLEAR_PLANTED_MEMO,
  clearPlantedCells,
  chargeSubscription,
  findSubscriptionCells,
  MAX_CREATED_HISTORY,
  MAX_SUBSCRIPTION_CELLS,
  subscriptionMemo,
  subscriptionStatus,
  openSubscription,
  subscriptionLock,
  verifySubscription,
  type Subscription,
} from "../src/subscription.js";

const CKB = 100_000_000n;
const h = (b: string) => ("0x" + b.repeat(32)) as ccc.Hex;
const PERIOD = 20n;
/** A deployment of a binary with the deadline return path (on the mocked allowlist). */
const dc: SessionLockDeployment = { ...d, codeHash: ccc.hashCkb(ccc.hexFrom("0x7f454c46" + "dd".repeat(60))) };

/** One transaction in a lock's indexer history: whether it spent a cell under the lock, or only created one. */
type Touched = { txHash: ccc.Hex; blockNumber: bigint; spent: boolean };

/**
 * A testnet client whose chain is the given cells; the tip is block 1000, every cell
 * born at `born`. `history` is what the indexer returns for any lock, newest first.
 */
function fakeClient(
  cells: ccc.Cell[],
  born = 900n,
  creating: ccc.Transaction | ((hash: string) => ccc.Transaction) = ccc.Transaction.default(),
  history: Touched[] = [],
) {
  const sent: ccc.Transaction[] = [];
  const client = Object.assign(new ccc.ClientPublicTestnet(), {
    async *findCellsByLock(lock: ccc.ScriptLike) {
      for (const c of cells) if (c.cellOutput.lock.eq(ccc.Script.from(lock))) yield c;
    },
    // The indexer's filter on the type script, as CKB applies it: by prefix, and by its
    // length (code hash, hash type and args: 33 + args bytes, as CCC's own cache counts it).
    async *findCells(key: ccc.ClientIndexerSearchKeyLike) {
      const k = ccc.ClientIndexerSearchKey.from(key);
      for (const c of cells) {
        if (!c.cellOutput.lock.eq(k.script)) continue;
        const type = c.cellOutput.type;
        const f = k.filter?.script;
        if (f && !(type && type.codeHash === f.codeHash && type.hashType === f.hashType && type.args.startsWith(f.args))) continue;
        const len = type ? type.occupiedSize : 0;
        const range = k.filter?.scriptLenRange;
        if (range && (len < range[0] || len >= range[1])) continue;
        yield c;
      }
    },
    async *findTransactionsByLock() {
      for (const t of history) {
        yield { txHash: t.txHash, blockNumber: t.blockNumber, txIndex: 0n, cells: [{ isInput: t.spent, cellIndex: 0n }] };
      }
    },
    getCellLive: async (op: ccc.OutPointLike) => cells.find((c) => c.outPoint.eq(ccc.OutPoint.from(op))) ?? codeCellAt(op),
    getCell: async (op: ccc.OutPointLike) => cells.find((c) => c.outPoint.eq(ccc.OutPoint.from(op))),
    getTip: async () => 1000n,
    getTransactionNoCache: async (hash: ccc.HexLike) => ({
      blockNumber: born,
      status: "committed",
      transaction: typeof creating === "function" ? creating(ccc.hexFrom(hash)) : creating,
    }),
    sendTransaction: async (tx: ccc.Transaction) => {
      sent.push(tx);
      return tx.hash();
    },
  });
  return { client: client as unknown as ccc.Client, sent };
}

const keys = { subscriber: h("51"), charger: h("c1") };
async function roles(client: ccc.Client) {
  const subscriber = new ccc.SignerCkbPrivateKey(client, keys.subscriber);
  const charger = new ccc.SignerCkbPrivateKey(client, keys.charger);
  const payToLock = ccc.Script.from({ ...(await client.getKnownScript(ccc.KnownScript.AnyoneCanPay)), args: "0x" + "77".repeat(20) });
  const payTo = ccc.Address.fromScript(payToLock, client).toString();
  const subscriberLock = (await subscriber.getRecommendedAddressObj()).script;
  const chargerLock = (await charger.getRecommendedAddressObj()).script;
  const sub: Subscription = {
    subscriberLockHash: subscriberLock.hash(),
    chargerLockHash: chargerLock.hash(),
    payToLockHash: payToLock.hash(),
    price: 10n * CKB,
    periodBlocks: PERIOD,
  };
  return { subscriber, charger, payTo, payToLock, chargerLock, sub };
}

let n = 0;
const cellOf = (lock: ccc.Script, capacity: bigint, extra: Partial<ccc.CellOutputLike> = {}, data = "0x") =>
  ccc.Cell.from({ outPoint: { txHash: h("0" + (n++ % 10)), index: n }, cellOutput: { lock, capacity, ...extra }, outputData: data });

afterEach(() => vi.restoreAllMocks());

const blockHash = (n: bigint) => ("0x" + n.toString(16).padStart(64, "0")) as ccc.Hex;
/**
 * Puts `client`'s transactions in blocks with hashes, at `blockOf[txHash]` (else
 * where it said), with a main chain whose hash at each height is `canonical`'s
 * (undefined: no such block). Counts tip reads.
 */
function onChain(client: ccc.Client, blockOf: Record<string, bigint> = {}, canonical: (n: bigint) => ccc.Hex | undefined = blockHash) {
  const calls = { tip: 0 };
  const get = client.getTransactionNoCache.bind(client);
  client.getTransactionNoCache = (async (hash: ccc.HexLike) => {
    const res = await get(hash);
    const block = blockOf[ccc.hexFrom(hash)] ?? ccc.numFrom(res!.blockNumber!);
    return { ...res, blockNumber: block, blockHash: blockHash(block) };
  }) as never;
  const tip = client.getTip.bind(client);
  client.getTip = (async () => (calls.tip++, tip())) as never;
  client.getHeaderByNumberNoCache = (async (n: ccc.NumLike) => {
    const hash = canonical(ccc.numFrom(n));
    return hash && { hash, number: ccc.numFrom(n) };
  }) as never;
  return calls;
}

describe("subscriptionLock", () => {
  it("is the 112-byte session lock layout: subscriber, charger, price, period, payout", async () => {
    const { sub } = await roles(fakeClient([]).client);
    const args = ccc.bytesFrom(subscriptionLock(d, sub).args);
    expect(args.length).toBe(112);
    expect(ccc.hexFrom(args.slice(0, 32))).toBe(sub.subscriberLockHash);
    expect(ccc.hexFrom(args.slice(32, 64))).toBe(sub.chargerLockHash);
    expect(ccc.numLeFromBytes(args.slice(64, 72))).toBe(sub.price);
    expect(ccc.numLeFromBytes(args.slice(72, 80))).toBe(PERIOD);
    expect(ccc.hexFrom(args.slice(80, 112))).toBe(sub.payToLockHash);
  });
});

describe("openSubscription refuses terms the lock would not enforce as meant", () => {
  const open = async (o: Partial<{ charger: string; payTo: string; price: bigint; periodBlocks: bigint }>) => {
    const { client } = fakeClient([]);
    const r = await roles(client);
    const charger = (await r.charger.getRecommendedAddressObj()).toString();
    return openSubscription(r.subscriber, d, { charger, payTo: r.payTo, price: 10n * CKB, periodBlocks: PERIOD, budget: 500n * CKB, ...o });
  };

  it("a payout address equal to the charger (every charge would fail with error 17)", async () => {
    const { client } = fakeClient([]);
    const charger = (await new ccc.SignerCkbPrivateKey(client, keys.charger).getRecommendedAddressObj()).toString();
    await expect(open({ payTo: charger })).rejects.toThrow(/error 17/);
  });

  it("a period of 0, which is no rate limit at all", async () => {
    await expect(open({ periodBlocks: 0n })).rejects.toThrow(SessionPolicyError);
  });

  it("a price of 0", async () => {
    await expect(open({ price: 0n })).rejects.toThrow(SessionPolicyError);
  });

  it("a charger or payout address that is the subscriber", async () => {
    const { client } = fakeClient([]);
    const me = (await new ccc.SignerCkbPrivateKey(client, keys.subscriber).getRecommendedAddressObj()).toString();
    await expect(open({ charger: me })).rejects.toThrow(/charger must not be the subscriber/);
    await expect(open({ payTo: me })).rejects.toThrow(/payTo must not be the subscriber/);
  });

  it("an old deployment of the lock (the 8 Oct code lacks errors 16-18)", async () => {
    const { client } = fakeClient([]);
    const r = await roles(client);
    const charger = (await r.charger.getRecommendedAddressObj()).toString();
    await expect(
      openSubscription(r.subscriber, TESTNET_LEGACY_DEPLOYMENTS[1], { charger, payTo: r.payTo, price: 10n * CKB, periodBlocks: PERIOD, budget: 500n * CKB }),
    ).rejects.toThrow(/old deployment/);
  });

  it("a second subscription with exactly the same terms (one group, two charges per period)", async () => {
    const { client: c0 } = fakeClient([]);
    const r = await roles(c0);
    const { client } = fakeClient([cellOf(subscriptionLock(d, r.sub), 500n * CKB)]);
    const subscriber = new ccc.SignerCkbPrivateKey(client, keys.subscriber);
    const charger = (await r.charger.getRecommendedAddressObj()).toString();
    await expect(
      openSubscription(subscriber, d, { charger, payTo: r.payTo, price: 10n * CKB, periodBlocks: PERIOD, budget: 500n * CKB }),
    ).rejects.toThrow(/already open/);
    await expect(
      openSubscription(subscriber, d, { charger, payTo: r.payTo, price: 10n * CKB, periodBlocks: PERIOD, budget: 500n * CKB }),
    ).rejects.toMatchObject({ name: "SessionPolicyError", reason: "subscription-already-open" });
  });

  it("a price below the size of a new payout cell, when payTo is not anyone-can-pay", async () => {
    const { client } = fakeClient([]);
    const plain = (await new ccc.SignerCkbPrivateKey(client, h("99")).getRecommendedAddressObj()).toString();
    await expect(open({ payTo: plain, price: 60n * CKB })).rejects.toThrow(/raise the price/);
  });
});

describe("openSubscription", () => {
  // Review H1: a new cell cannot be charged for a whole period, so the opening pays the first one.
  it("pays the first period to payTo at once and commits to the account in the subscriber's witness", async () => {
    const { client: c0 } = fakeClient([]);
    const r = await roles(c0);
    const subscriberLock = (await r.subscriber.getRecommendedAddressObj()).script;
    const own = cellOf(subscriberLock, 1000n * CKB);
    const acpCell = cellOf(r.payToLock, 200n * CKB);
    vi.spyOn(ccc.Transaction.prototype, "completeInputsByCapacity").mockImplementation(async function (this: ccc.Transaction) {
      this.inputs.push(ccc.CellInput.from({ previousOutput: own.outPoint }));
      return 1 as never;
    });
    vi.spyOn(ccc.Transaction.prototype, "completeFeeBy").mockResolvedValue([0, false] as never);
    const { client, sent } = fakeClient([own, acpCell]);
    const subscriber = new ccc.SignerCkbPrivateKey(client, keys.subscriber);
    const charger = (await r.charger.getRecommendedAddressObj()).toString();
    await openSubscription(subscriber, d, { charger, payTo: r.payTo, price: 10n * CKB, periodBlocks: PERIOD, budget: 173n * CKB, account: "alice" });

    const tx = sent[0];
    expect(tx.outputs[0].lock.eq(subscriptionLock(d, r.sub))).toBe(true);
    expect(tx.outputs[0].capacity).toBe(173n * CKB);
    expect(tx.outputs[1].lock.eq(r.payToLock)).toBe(true);
    expect(tx.outputs[1].capacity).toBe(210n * CKB);
    expect(tx.inputs[0].previousOutput.eq(acpCell.outPoint)).toBe(true);
    expect(tx.getWitnessArgsAt(1)?.inputType).toBe(subscriptionMemo("alice"));
  });

  // Review, 28 Oct: openings at once must not all compete for the first payout cell.
  it("tops up a random one of payTo's cells", async () => {
    const { client: c0 } = fakeClient([]);
    const r = await roles(c0);
    const subscriberLock = (await r.subscriber.getRecommendedAddressObj()).script;
    const own = cellOf(subscriberLock, 1000n * CKB);
    const first = cellOf(r.payToLock, 200n * CKB);
    const last = cellOf(r.payToLock, 300n * CKB);
    vi.spyOn(ccc.Transaction.prototype, "completeInputsByCapacity").mockImplementation(async function (this: ccc.Transaction) {
      this.inputs.push(ccc.CellInput.from({ previousOutput: own.outPoint }));
      return 1 as never;
    });
    vi.spyOn(ccc.Transaction.prototype, "completeFeeBy").mockResolvedValue([0, false] as never);
    vi.spyOn(Math, "random").mockReturnValue(0); // the shuffle then puts the last cell first
    const { client, sent } = fakeClient([own, first, last]);
    const subscriber = new ccc.SignerCkbPrivateKey(client, keys.subscriber);
    const charger = (await r.charger.getRecommendedAddressObj()).toString();
    await openSubscription(subscriber, d, { charger, payTo: r.payTo, price: 10n * CKB, periodBlocks: PERIOD, budget: 173n * CKB });
    expect(sent[0].inputs[0].previousOutput.eq(last.outPoint)).toBe(true);
    expect(sent[0].outputs[1].capacity).toBe(310n * CKB);
  });

  // Adversarial review, 7 Dec: an opening is not retried, so it never tops up an own pending
  // output whose transaction the node does not know (it may not exist); it adds a new cell.
  it("adds a new payTo cell rather than topping up an own pending output whose transaction the node does not know", async () => {
    const { client: c0 } = fakeClient([]);
    const r = await roles(c0);
    const subscriberLock = (await r.subscriber.getRecommendedAddressObj()).script;
    const own = cellOf(subscriberLock, 1000n * CKB);
    const pending = ccc.Cell.from({ outPoint: { txHash: h("fe"), index: 1 }, cellOutput: { lock: r.payToLock, capacity: 70n * CKB }, outputData: "0x" });
    vi.spyOn(ccc.Transaction.prototype, "completeInputsByCapacity").mockImplementation(async function (this: ccc.Transaction) {
      this.inputs.push(ccc.CellInput.from({ previousOutput: own.outPoint }));
      return 1 as never;
    });
    vi.spyOn(ccc.Transaction.prototype, "completeFeeBy").mockResolvedValue([0, false] as never);
    const { client, sent } = fakeClient([own, pending]);
    await client.cache.markUsable(pending);
    const get = client.getTransactionNoCache.bind(client);
    client.getTransactionNoCache = (async (hash: ccc.HexLike) => (ccc.hexFrom(hash) === h("fe") ? undefined : get(hash))) as never;
    const subscriber = new ccc.SignerCkbPrivateKey(client, keys.subscriber);
    const charger = (await r.charger.getRecommendedAddressObj()).toString();
    await openSubscription(subscriber, d, { charger, payTo: r.payTo, price: 70n * CKB, periodBlocks: PERIOD, budget: 173n * CKB });
    expect(sent).toHaveLength(1);
    expect(sent[0].inputs.some((i) => i.previousOutput.eq(pending.outPoint))).toBe(false);
    expect(sent[0].outputs[1].lock.eq(r.payToLock)).toBe(true);
    expect(sent[0].outputs[1].capacity).toBe(70n * CKB);
  });
});

// Review, 1 Dec, L4: verifySubscription requires the opening to spend a cell under the
// subscriber's own lock. CCC may fill an opening from the signer's other addresses (an
// anyone-can-pay address under the same key); with or without `account`, the opening then
// takes one plain cell of the subscriber's own, or refuses before anything is signed.
describe("openSubscription always spends a cell under the subscriber's own lock", () => {
  async function opening(ownCells: (lock: ccc.Script) => ccc.Cell[], account?: string) {
    const { client: c0 } = fakeClient([]);
    const r = await roles(c0);
    const subscriberLock = (await r.subscriber.getRecommendedAddressObj()).script;
    const acp = await c0.getKnownScript(ccc.KnownScript.AnyoneCanPay);
    // The same key's anyone-can-pay address: another lock, so not proof of the subscriber.
    const otherLock = ccc.Script.from({ codeHash: acp.codeHash, hashType: acp.hashType, args: subscriberLock.args });
    const other = cellOf(otherLock, 1000n * CKB);
    const own = ownCells(subscriberLock);
    vi.spyOn(ccc.Transaction.prototype, "completeInputsByCapacity").mockImplementation(async function (this: ccc.Transaction) {
      this.inputs.push(ccc.CellInput.from({ previousOutput: other.outPoint }));
      return 1 as never;
    });
    vi.spyOn(ccc.Transaction.prototype, "completeFeeBy").mockResolvedValue([0, false] as never);
    const { client, sent } = fakeClient([other, ...own, cellOf(r.payToLock, 200n * CKB)]);
    const subscriber = new ccc.SignerCkbPrivateKey(client, keys.subscriber);
    const charger = (await r.charger.getRecommendedAddressObj()).toString();
    const result = await openSubscription(subscriber, d, {
      charger,
      payTo: r.payTo,
      price: 10n * CKB,
      periodBlocks: PERIOD,
      budget: 173n * CKB,
      ...(account !== undefined && { account }),
    }).catch((e: unknown) => e);
    return { result, sent, own, other, subscriberLock };
  }

  it("without `account`, adds one plain cell of the subscriber's own when CCC picked none", async () => {
    const { sent, own } = await opening((lock) => [cellOf(lock, 0n, { type: ccc.Script.from({ codeHash: h("ee"), hashType: "type", args: "0x" }) }), cellOf(lock, 100n * CKB)]);
    expect(sent).toHaveLength(1);
    const ins = sent[0].inputs.map((i) => i.previousOutput);
    expect(ins.some((op) => op.eq(own[1].outPoint))).toBe(true); // the plain one
    expect(ins.some((op) => op.eq(own[0].outPoint))).toBe(false); // never a typed one
  });

  it("with `account`, puts the memo on that added cell", async () => {
    const { sent, own } = await opening((lock) => [cellOf(lock, 100n * CKB)], "alice");
    const i = sent[0].inputs.findIndex((x) => x.previousOutput.eq(own[0].outPoint));
    expect(i).toBeGreaterThanOrEqual(0);
    expect(sent[0].getWitnessArgsAt(i)?.inputType).toBe(subscriptionMemo("alice"));
  });

  it("refuses with no-owner-cell, before signing, when the subscriber's own address holds no plain cell", async () => {
    for (const account of [undefined, "alice"]) {
      const { result, sent } = await opening(() => [], account);
      expect(result).toBeInstanceOf(SessionBalanceError);
      expect(result).toMatchObject({ reason: "no-owner-cell" });
      expect(sent).toHaveLength(0);
      vi.restoreAllMocks();
    }
  });

  it("adds nothing when CCC already picked a cell of the subscriber's own", async () => {
    const { client: c0 } = fakeClient([]);
    const r = await roles(c0);
    const subscriberLock = (await r.subscriber.getRecommendedAddressObj()).script;
    const own = cellOf(subscriberLock, 1000n * CKB);
    const spare = cellOf(subscriberLock, 100n * CKB);
    vi.spyOn(ccc.Transaction.prototype, "completeInputsByCapacity").mockImplementation(async function (this: ccc.Transaction) {
      this.inputs.push(ccc.CellInput.from({ previousOutput: own.outPoint }));
      return 1 as never;
    });
    vi.spyOn(ccc.Transaction.prototype, "completeFeeBy").mockResolvedValue([0, false] as never);
    const { client, sent } = fakeClient([own, spare, cellOf(r.payToLock, 200n * CKB)]);
    const subscriber = new ccc.SignerCkbPrivateKey(client, keys.subscriber);
    const charger = (await r.charger.getRecommendedAddressObj()).toString();
    await openSubscription(subscriber, d, { charger, payTo: r.payTo, price: 10n * CKB, periodBlocks: PERIOD, budget: 173n * CKB });
    expect(sent[0].inputs.some((i) => i.previousOutput.eq(spare.outPoint))).toBe(false);
    expect(sent[0].inputs).toHaveLength(2); // payTo's cell and the subscriber's
  });
});

describe("chargeSubscription", () => {
  it("refuses before a full period, saying how long to wait", async () => {
    const { client } = fakeClient([]);
    const r = await roles(client);
    const young = fakeClient([cellOf(subscriptionLock(d, r.sub), 500n * CKB)], 990n).client;
    const charger = new ccc.SignerCkbPrivateKey(young, keys.charger);
    await expect(chargeSubscription(charger, d, r.sub, { payTo: r.payTo })).rejects.toThrow(/next charge in 10 blocks/);
  });

  it("refuses a signer that is not the charger", async () => {
    const { client } = fakeClient([]);
    const r = await roles(client);
    await expect(chargeSubscription(r.subscriber, d, r.sub, { payTo: r.payTo })).rejects.toThrow(/not the subscription's charger/);
    await expect(chargeSubscription(r.subscriber, d, r.sub, { payTo: r.payTo })).rejects.toMatchObject({
      name: "SessionPolicyError",
      reason: "wrong-signer",
    });
  });

  it("cancelSubscription refuses a signer that is not the subscriber, with reason wrong-signer", async () => {
    const { client, sent } = fakeClient([]);
    const r = await roles(client);
    const e = await cancelSubscription(r.charger, d, r.sub).catch((x) => x);
    expect(e).toBeInstanceOf(SessionPolicyError);
    expect(e).toMatchObject({ reason: "wrong-signer" });
    expect(String(e)).toMatch(/this signer is not the subscriber/);
    expect(sent).toHaveLength(0);
  });

  it("takes exactly the price with the period as since, tops up payTo, and the charger pays the fee", async () => {
    vi.spyOn(ccc.Transaction.prototype, "completeFeeChangeToOutput").mockImplementation(async function (this: ccc.Transaction) {
      const last = this.outputs[this.outputs.length - 1];
      last.capacity = this.inputs.length ? 100n * CKB - 1000n : 0n; // the charger cell, minus a fee
      return [0, true] as never;
    });
    const { client: c0 } = fakeClient([]);
    const r = await roles(c0);
    const subCell = cellOf(subscriptionLock(d, r.sub), 500n * CKB);
    const acpCell = cellOf(r.payToLock, 200n * CKB);
    const feeCell = cellOf(r.chargerLock, 100n * CKB);
    const { client, sent } = fakeClient([subCell, acpCell, feeCell]);
    await chargeSubscription(new ccc.SignerCkbPrivateKey(client, keys.charger), d, r.sub, { payTo: r.payTo, topUp: true });

    const tx = sent[0];
    expect(tx.inputs[0].previousOutput.eq(subCell.outPoint)).toBe(true);
    expect(tx.inputs[0].since).toBe((1n << 63n) | PERIOD);
    expect(tx.outputs[0]).toMatchObject({ capacity: 210n * CKB });
    expect(tx.outputs[0].lock.eq(r.payToLock)).toBe(true);
    expect(tx.outputs[1].capacity).toBe(490n * CKB); // the change: exactly one price left the subscription
    expect(tx.outputs[2].lock.eq(r.chargerLock)).toBe(true);
    expect(tx.outputs[2].capacity).toBeLessThan(100n * CKB); // the key cell paid the fee, did not grow
  });

  // Code review, 26 Oct: the rate limit is per cell, so every mature cell goes into one charge.
  it("merges every mature cell into one change, so two cells cannot pay two prices a period", async () => {
    vi.spyOn(ccc.Transaction.prototype, "completeFeeChangeToOutput").mockResolvedValue([0, true] as never);
    const { client: c0 } = fakeClient([]);
    const r = await roles(c0);
    const lock = subscriptionLock(d, r.sub);
    const a = cellOf(lock, 300n * CKB);
    const b = cellOf(lock, 200n * CKB);
    const { client, sent } = fakeClient([a, b, cellOf(r.payToLock, 200n * CKB), cellOf(r.chargerLock, 100n * CKB)]);
    await chargeSubscription(new ccc.SignerCkbPrivateKey(client, keys.charger), d, r.sub, { payTo: r.payTo, topUp: true });
    const tx = sent[0];
    expect(tx.inputs.filter((i) => i.since === ((1n << 63n) | PERIOD))).toHaveLength(2);
    expect(tx.outputs.filter((o) => o.lock.eq(lock)).map((o) => o.capacity)).toEqual([490n * CKB]);
  });

  // Review, 28 Oct: an older cell (a top-up) must not pay a second price in the period of the last charge.
  it("refuses while the last charge is under a period old, even if another cell is mature", async () => {
    const { client: c0 } = fakeClient([]);
    const r = await roles(c0);
    const lock = subscriptionLock(d, r.sub);
    const fee = cellOf(r.chargerLock, 100n * CKB);
    const CHARGED = h("0f");
    const change = ccc.Cell.from({ outPoint: { txHash: CHARGED, index: 1 }, cellOutput: { lock, capacity: 300n * CKB }, outputData: "0x" });
    const topUp = cellOf(lock, 200n * CKB);
    const charge = ccc.Transaction.from({ inputs: [{ previousOutput: fee.outPoint }] });
    const { client } = fakeClient(
      [change, topUp, fee, cellOf(r.payToLock, 200n * CKB)],
      900n,
      (hash) => (hash === CHARGED ? charge : ccc.Transaction.default()),
      [
        { txHash: CHARGED, blockNumber: 990n, spent: true },
        { txHash: topUp.outPoint.txHash, blockNumber: 900n, spent: false },
      ],
    );
    const getTransaction = client.getTransactionNoCache.bind(client);
    // The charge's change is 10 blocks old; the top-up 100.
    client.getTransactionNoCache = (async (hash: ccc.HexLike) => {
      const res = await getTransaction(hash);
      return ccc.hexFrom(hash) === CHARGED ? { ...res, blockNumber: 990n } : res;
    }) as never;
    await expect(
      chargeSubscription(new ccc.SignerCkbPrivateKey(client, keys.charger), d, r.sub, { payTo: r.payTo, topUp: true }),
    ).rejects.toThrow(/next charge in 10 blocks/);
  });

  // 30 Oct: a charge of the whole balance leaves no change cell; the lock's history still dates it.
  it("refuses while the last charge is under a period old, even when that charge left no change", async () => {
    const { client: c0 } = fakeClient([]);
    const r = await roles(c0);
    const lock = subscriptionLock(d, r.sub);
    const topUp = cellOf(lock, 200n * CKB); // 100 blocks old: mature on its own
    const history = [
      { txHash: h("1f"), blockNumber: 995n, spent: false }, // someone created a cell here: not a charge
      { txHash: h("0f"), blockNumber: 990n, spent: true }, // the charge, which took a whole cell
      { txHash: topUp.outPoint.txHash, blockNumber: 900n, spent: false },
    ];
    const { client, sent } = fakeClient([topUp, cellOf(r.chargerLock, 100n * CKB), cellOf(r.payToLock, 200n * CKB)], 900n, undefined, history);
    const charger = new ccc.SignerCkbPrivateKey(client, keys.charger);
    await expect(chargeSubscription(charger, d, r.sub, { payTo: r.payTo, topUp: true })).rejects.toThrow(/next charge in 10 blocks/);
    expect(sent).toHaveLength(0);
  });

  it("charges once the last spend is a full period old, without looking further back", async () => {
    vi.spyOn(ccc.Transaction.prototype, "completeFeeChangeToOutput").mockResolvedValue([0, true] as never);
    const { client: c0 } = fakeClient([]);
    const r = await roles(c0);
    const lock = subscriptionLock(d, r.sub);
    const history = [
      { txHash: h("0f"), blockNumber: 1000n - PERIOD, spent: true },
      { txHash: h("1f"), blockNumber: 999n, spent: true }, // out of order: never reached
    ];
    const { client, sent } = fakeClient([cellOf(lock, 500n * CKB), cellOf(r.chargerLock, 100n * CKB), cellOf(r.payToLock, 200n * CKB)], 900n, undefined, history);
    await chargeSubscription(new ccc.SignerCkbPrivateKey(client, keys.charger), d, r.sub, { payTo: r.payTo, topUp: true });
    expect(sent).toHaveLength(1);
  });

  // Review, 28 Oct: charges at once (many subscriptions, one charger) must not all pick the first fee cell.
  it("pays the fee from a random one of the charger's cells", async () => {
    vi.spyOn(ccc.Transaction.prototype, "completeFeeChangeToOutput").mockResolvedValue([0, true] as never);
    vi.spyOn(Math, "random").mockReturnValue(0); // the shuffle (pickFreeCell, 1 Dec) then puts the last cell first
    const { client: c0 } = fakeClient([]);
    const r = await roles(c0);
    const small = cellOf(r.chargerLock, 61n * CKB); // at the floor: cannot pay a fee
    const first = cellOf(r.chargerLock, 100n * CKB);
    const last = cellOf(r.chargerLock, 100n * CKB);
    const { client, sent } = fakeClient([cellOf(subscriptionLock(d, r.sub), 500n * CKB), cellOf(r.payToLock, 200n * CKB), first, last, small]);
    await chargeSubscription(new ccc.SignerCkbPrivateKey(client, keys.charger), d, r.sub, { payTo: r.payTo, topUp: true });
    const tx = sent[0];
    expect(tx.inputs[tx.inputs.length - 1].previousOutput.eq(last.outPoint)).toBe(true);
  });

  // Review finding 1, 7 Dec: the charger's own pending change, read by a node (behind a
  // load-balanced URL) that does not know its transaction, is a last resort, not no-fee-cell.
  it("pays the fee from its own pending change whose transaction the node does not know, when no other fee cell is left", async () => {
    vi.spyOn(ccc.Transaction.prototype, "completeFeeChangeToOutput").mockResolvedValue([0, true] as never);
    const { client: c0 } = fakeClient([]);
    const r = await roles(c0);
    const change = ccc.Cell.from({ outPoint: { txHash: h("fe"), index: 1 }, cellOutput: { lock: r.chargerLock, capacity: 100n * CKB }, outputData: "0x" });
    const { client, sent } = fakeClient([cellOf(subscriptionLock(d, r.sub), 500n * CKB), cellOf(r.payToLock, 200n * CKB), change]);
    await client.cache.markUsable(change);
    const get = client.getTransactionNoCache.bind(client);
    client.getTransactionNoCache = (async (hash: ccc.HexLike) => (ccc.hexFrom(hash) === h("fe") ? undefined : get(hash))) as never;
    await chargeSubscription(new ccc.SignerCkbPrivateKey(client, keys.charger), d, r.sub, { payTo: r.payTo, topUp: true });
    expect(sent).toHaveLength(1);
    expect(sent[0].inputs[sent[0].inputs.length - 1].previousOutput.eq(change.outPoint)).toBe(true);
    // A confirmed fee cell that is free goes first.
    const confirmed = cellOf(r.chargerLock, 100n * CKB);
    const two = fakeClient([cellOf(subscriptionLock(d, r.sub), 500n * CKB), cellOf(r.payToLock, 200n * CKB), change, confirmed]);
    await two.client.cache.markUsable(change);
    const get2 = two.client.getTransactionNoCache.bind(two.client);
    two.client.getTransactionNoCache = (async (hash: ccc.HexLike) => (ccc.hexFrom(hash) === h("fe") ? undefined : get2(hash))) as never;
    for (const x of [0, 0.99]) {
      vi.spyOn(Math, "random").mockReturnValue(x);
      await chargeSubscription(new ccc.SignerCkbPrivateKey(two.client, keys.charger), d, r.sub, { payTo: r.payTo, topUp: true });
      const tx = two.sent[two.sent.length - 1];
      expect(tx.inputs[tx.inputs.length - 1].previousOutput.eq(confirmed.outPoint)).toBe(true);
    }
  });

  it("refuses once what is left cannot cover a price and a cell", async () => {
    const { client: c0 } = fakeClient([]);
    const r = await roles(c0);
    const { client } = fakeClient([cellOf(subscriptionLock(d, r.sub), 160n * CKB), cellOf(r.chargerLock, 100n * CKB)]);
    await expect(
      chargeSubscription(new ccc.SignerCkbPrivateKey(client, keys.charger), d, r.sub, { payTo: r.payTo, topUp: true }),
    ).rejects.toThrow(SessionBalanceError);
  });

  // 30 Oct: a creator's server tells its own missing cells (a fault to retry) from the
  // subscription's state by a reason code, not by matching the message.
  it("gives the creator's own missing cells a reason, and the subscription's state none", async () => {
    const { client: c0 } = fakeClient([]);
    const r = await roles(c0);
    const lock = subscriptionLock(d, r.sub);
    const reasonOf = async (cells: ccc.Cell[], born = 900n) => {
      const { client } = fakeClient(cells, born);
      const err = await chargeSubscription(new ccc.SignerCkbPrivateKey(client, keys.charger), d, r.sub, { payTo: r.payTo, topUp: true }).then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(SessionBalanceError);
      return (err as SessionBalanceError).reason;
    };
    const fee = () => cellOf(r.chargerLock, 100n * CKB);
    const payout = () => cellOf(r.payToLock, 200n * CKB);
    expect(await reasonOf([cellOf(lock, 500n * CKB), payout()])).toBe("no-fee-cell");
    expect(await reasonOf([cellOf(lock, 500n * CKB), fee()])).toBe("no-payout-cell");
    expect(await reasonOf([cellOf(lock, 500n * CKB), payout(), fee()], 990n)).toBeUndefined(); // not a full period
    expect(await reasonOf([cellOf(lock, 160n * CKB), payout(), fee()])).toBeUndefined(); // run dry
    expect(await reasonOf([payout(), fee()])).toBeUndefined(); // cancelled
  });

  // Audit round 2, 31 Oct (finding 14): a charger cell just above its floor passed
  // the filter, then CCC threw a plain "Insufficient CKB" for the fee.
  it("needs a charger cell with room for the fee, and turns CCC's fee shortfall into no-fee-cell", async () => {
    const { client: c0 } = fakeClient([]);
    const r = await roles(c0);
    const lock = subscriptionLock(d, r.sub);
    const charge = async (cells: ccc.Cell[]) => {
      const { client, sent } = fakeClient(cells);
      const err = await chargeSubscription(new ccc.SignerCkbPrivateKey(client, keys.charger), d, r.sub, { payTo: r.payTo, topUp: true }).then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(sent).toHaveLength(0);
      return err as SessionBalanceError;
    };
    const payout = () => cellOf(r.payToLock, 200n * CKB);
    const thin = await charge([cellOf(lock, 500n * CKB), payout(), cellOf(r.chargerLock, 61n * CKB + 1000n)]);
    expect(thin).toBeInstanceOf(SessionBalanceError);
    expect(thin.reason).toBe("no-fee-cell");
    vi.spyOn(ccc.Transaction.prototype, "completeFeeChangeToOutput").mockRejectedValue(new ccc.ErrorTransactionInsufficientCapacity(1000n));
    const short = await charge([cellOf(lock, 500n * CKB), payout(), cellOf(r.chargerLock, 100n * CKB)]);
    expect(short).toBeInstanceOf(SessionBalanceError);
    expect(short.reason).toBe("no-fee-cell");
  });

  // Review, 1 Dec, L1: chargesLeft must count what chargeSubscription will actually take.
  // Each step charges the real way and carries the change on; chargesLeft is checked before each.
  describe("chargesLeft matches the charges the library makes", () => {
    async function chargesMade(price: bigint, balance: bigint) {
      vi.spyOn(ccc.Transaction.prototype, "completeFeeChangeToOutput").mockResolvedValue([0, true] as never);
      const { client: c0 } = fakeClient([]);
      const r = await roles(c0);
      const sub = { ...r.sub, price };
      const lock = subscriptionLock(d, sub);
      const predicted = chargesLeftOf(sub, lock, balance, 0n);
      let made = 0n;
      for (let left = balance; left > 0n; ) {
        expect(chargesLeftOf(sub, lock, left, 0n)).toBe(predicted - made);
        const { client, sent } = fakeClient([cellOf(lock, left), cellOf(r.payToLock, 200n * CKB), cellOf(r.chargerLock, 100n * CKB)]);
        const ok = await chargeSubscription(new ccc.SignerCkbPrivateKey(client, keys.charger), d, sub, { payTo: r.payTo, topUp: true }).then(
          () => true,
          (e: unknown) => (expect(e).toBeInstanceOf(SessionBalanceError), false),
        );
        if (!ok) break;
        made++;
        left = sent[0].outputs.filter((o) => o.lock.eq(lock)).reduce((t, o) => t + o.capacity, 0n);
      }
      return { predicted, made };
    }

    for (const [price, balance] of [
      [200n, 200n], // exactly one price: taken whole
      [200n, 400n], // an exact multiple: the last charge takes the whole balance
      [200n, 600n],
      [153n, 306n], // the smallest price that can take a whole cell
      [200n, 553n], // 153 + 2 prices, then 153 left for the cancel
      [200n, 500n], // 100 left over after two charges: refused, back on cancel
      [10n, 500n], // a price under 153: always leaves a cell
      [10n, 160n],
    ] as const) {
      it(`price ${price} CKB, balance ${balance} CKB`, async () => {
        const { predicted, made } = await chargesMade(price * CKB, balance * CKB);
        expect(made).toBe(predicted);
      });
    }
  });

  // Review, 1 Dec, LM1: two charges in one block, over the charger's fee cells. The
  // fee cell is checked against the node's pool like a payout cell, and a cell a
  // rejection named is not picked again: CCC's cache, which would hide this client's
  // own pending spend, is cleared before each retry (and empty in a fresh client).
  describe("the charger's fee cell, with charges at the same moment", () => {
    async function charging(feeCells: ccc.Cell[], pool: Set<string>) {
      vi.spyOn(ccc.Transaction.prototype, "completeFeeChangeToOutput").mockResolvedValue([0, true] as never);
      const { client: c0 } = fakeClient([]);
      const r = await roles(c0);
      const subCell = cellOf(subscriptionLock(d, r.sub), 500n * CKB);
      const { client, sent } = fakeClient([subCell, cellOf(r.payToLock, 200n * CKB), ...feeCells]);
      const live = client.getCellLive.bind(client);
      let poolChecks = 0;
      // get_live_cell with include_tx_pool: a cell a pool transaction spends is dead.
      client.getCellLive = (async (op: ccc.OutPointLike, withData?: boolean, includeTxPool?: boolean) => {
        if (includeTxPool) {
          poolChecks++;
          if (pool.has(ccc.hexFrom(ccc.OutPoint.from(op).toBytes()))) return undefined;
        }
        return live(op, withData, includeTxPool);
      }) as never;
      // A refused send is unknown to the node (signAndSend asks before calling it a refusal).
      client.getTransaction = (async () => undefined) as never;
      const feeIn = (t: ccc.Transaction) => t.inputs[t.inputs.length - 1].previousOutput;
      return { r, client, sent, feeIn, poolChecks: () => poolChecks };
    }
    const k = (c: ccc.Cell) => ccc.hexFrom(c.outPoint.toBytes());

    it("takes a fee cell no transaction in the node's pool spends, whatever the random pick", async () => {
      const { client: c0 } = fakeClient([]);
      const { chargerLock } = await roles(c0);
      const spent = cellOf(chargerLock, 100n * CKB);
      const free = cellOf(chargerLock, 100n * CKB);
      for (const random of [0, 0.99]) {
        vi.spyOn(Math, "random").mockReturnValue(random);
        const t = await charging([spent, free], new Set([k(spent)]));
        await chargeSubscription(new ccc.SignerCkbPrivateKey(t.client, keys.charger), d, t.r.sub, { payTo: t.r.payTo, topUp: true });
        expect(t.sent).toHaveLength(1);
        expect(t.feeIn(t.sent[0]).eq(free.outPoint)).toBe(true);
        expect(t.poolChecks()).toBeGreaterThan(0);
        vi.restoreAllMocks();
      }
    });

    it("sends nothing while the only fee cell is spent in the pool, and says fee-busy after the last attempt", async () => {
      const { client: c0 } = fakeClient([]);
      const { chargerLock } = await roles(c0);
      const only = cellOf(chargerLock, 100n * CKB);
      const t = await charging([only], new Set([k(only)]));
      const e = await chargeSubscription(new ccc.SignerCkbPrivateKey(t.client, keys.charger), d, t.r.sub, {
        payTo: t.r.payTo,
        topUp: true,
        retry: { attempts: 3, delayMs: 0 },
      }).catch((x: unknown) => x);
      expect(e).toBeInstanceOf(SessionBalanceError);
      expect(e).toMatchObject({ reason: "fee-busy" });
      expect(t.sent).toHaveLength(0);
    });

    it("after an RBF rejection (no out point named), the retry takes another fee cell once the pool shows the first spent", async () => {
      const { client: c0 } = fakeClient([]);
      const { chargerLock } = await roles(c0);
      const a = cellOf(chargerLock, 100n * CKB);
      const b = cellOf(chargerLock, 100n * CKB);
      const pool = new Set<string>();
      const t = await charging([a, b], pool);
      vi.spyOn(Math, "random").mockReturnValue(0);
      const replies: ccc.Transaction[] = [];
      t.client.sendTransaction = (async (tx: ccc.TransactionLike) => {
        const sent = ccc.Transaction.from(tx);
        replies.push(sent);
        if (replies.length === 1) {
          // Another charge spending the same fee cell reached the pool first.
          pool.add(ccc.hexFrom(t.feeIn(sent).toBytes()));
          throw new ccc.ErrorClientRBFRejected(
            { message: "PoolRejectedRBF", code: -1111, data: 'RBFRejected("current fee is 1000, expect it to >= 2000 to replace old txs")' },
            1000n,
            2000n,
          );
        }
        return sent.hash();
      }) as never;
      await chargeSubscription(new ccc.SignerCkbPrivateKey(t.client, keys.charger), d, t.r.sub, { payTo: t.r.payTo, topUp: true, retry: { delayMs: 0 } });
      expect(replies).toHaveLength(2);
      expect(t.feeIn(replies[1]).eq(t.feeIn(replies[0]))).toBe(false);
    });

    it("does not pick a fee cell a Dead rejection named again, even while the pool check still says it is live", async () => {
      const { client: c0 } = fakeClient([]);
      const { chargerLock } = await roles(c0);
      const a = cellOf(chargerLock, 100n * CKB);
      const b = cellOf(chargerLock, 100n * CKB);
      const t = await charging([a, b], new Set());
      vi.spyOn(Math, "random").mockReturnValue(0);
      const replies: ccc.Transaction[] = [];
      t.client.sendTransaction = (async (tx: ccc.TransactionLike) => {
        const sent = ccc.Transaction.from(tx);
        replies.push(sent);
        if (replies.length === 1) throw new Error(`TransactionFailedToResolve: Resolve failed Dead(OutPoint(${ccc.hexFrom(t.feeIn(sent).toBytes())}))`);
        return sent.hash();
      }) as never;
      await chargeSubscription(new ccc.SignerCkbPrivateKey(t.client, keys.charger), d, t.r.sub, { payTo: t.r.payTo, topUp: true, retry: { delayMs: 0 } });
      expect(replies).toHaveLength(2);
      expect(t.feeIn(replies[1]).eq(t.feeIn(replies[0]))).toBe(false);
    });
  });
});

describe("verifySubscription", () => {
  /**
   * The cell `mutate` makes, created by a transaction that tops up the payout cell
   * by `paid` and spends a subscriber cell whose witness carries `memo`.
   */
  async function setup(
    mutate: (lock: ccc.Script) => ccc.Cell,
    paid = 10n * CKB,
    memo?: ccc.Hex,
    extra: ccc.CellOutputLike[] = [],
    dep: SessionLockDeployment = d,
  ) {
    const { client: c0 } = fakeClient([]);
    const r = await roles(c0);
    const cell = mutate(subscriptionLock(dep, r.sub));
    const subscriberLock = (await r.subscriber.getRecommendedAddressObj()).script;
    const payIn = cellOf(r.payToLock, 200n * CKB);
    const own = cellOf(subscriberLock, 1000n * CKB);
    const creating = ccc.Transaction.from({
      inputs: [{ previousOutput: payIn.outPoint }, { previousOutput: own.outPoint }],
      outputs: [cell.cellOutput, { lock: r.payToLock, capacity: 200n * CKB + paid }, ...extra],
      outputsData: ["0x", "0x", ...extra.map(() => "0x")],
    });
    if (memo) creating.setWitnessArgsAt(1, { inputType: memo });
    const { client } = fakeClient([cell, payIn, own], 900n, creating);
    const charger = (await r.charger.getRecommendedAddressObj()).toString();
    const expected = { charger, payTo: r.payTo, price: 10n * CKB, periodBlocks: PERIOD };
    return {
      check: (e: Partial<typeof expected & { account: string; minBalance: bigint; minConfirmations: number | bigint }> = {}) =>
        verifySubscription(client, dep, cell.outPoint, { ...expected, ...e }),
      r,
      client,
    };
  }

  it("accepts a live cell with exactly the terms and room for a charge", async () => {
    const { check, r } = await setup((lock) => cellOf(lock, 500n * CKB));
    expect(await check()).toEqual({
      ok: true,
      subscription: r.sub,
      balance: 500n * CKB,
      chargesLeft: 34n, // (500 - 153) / 10
      paidThroughBlock: 900n + PERIOD,
    });
  });

  // Review H1/H2: a cell the subscriber re-created in owner mode paid nothing.
  it("refuses a cell whose creating transaction did not pay the price to payTo", async () => {
    const { check } = await setup((lock) => cellOf(lock, 500n * CKB), 10n * CKB - 1n);
    expect(await check()).toMatchObject({ ok: false, reason: expect.stringMatching(/did not pay/) });
  });

  // Code review, 26 Oct: one payment must not open (or renew) several subscriptions.
  it("refuses one price paid for two subscription cells with the same payout address", async () => {
    const { client: c0 } = fakeClient([]);
    const r = await roles(c0);
    const other = subscriptionLock(d, { ...r.sub, subscriberLockHash: h("e7") });
    const one = await setup((lock) => cellOf(lock, 500n * CKB), 10n * CKB, undefined, [{ lock: other, capacity: 200n * CKB }]);
    expect(await one.check()).toMatchObject({ ok: false, reason: expect.stringMatching(/did not pay/) });
    const both = await setup((lock) => cellOf(lock, 500n * CKB), 20n * CKB, undefined, [{ lock: other, capacity: 200n * CKB }]);
    expect(await both.check()).toMatchObject({ ok: true });
  });

  // Review H3: subscription cells are public; the opening must commit to the account.
  it("accepts the account the subscriber signed for, and refuses any other", async () => {
    const { check } = await setup((lock) => cellOf(lock, 500n * CKB), 10n * CKB, subscriptionMemo("alice"));
    expect(await check({ account: "alice" })).toMatchObject({ ok: true });
    expect(await check({ account: "mallory" })).toMatchObject({ ok: false, reason: expect.stringMatching(/account/) });
  });

  it.each([
    ["a different price", { price: 11n * CKB }, /price/],
    ["a different period", { periodBlocks: PERIOD + 1n }, /period/],
  ])("refuses %s", async (_, e, reason) => {
    const { check } = await setup((lock) => cellOf(lock, 500n * CKB));
    expect(await check(e)).toMatchObject({ ok: false, reason: expect.stringMatching(reason) });
  });

  it("refuses a cell under an older deployment of the lock", async () => {
    const { check } = await setup((lock) =>
      cellOf(ccc.Script.from({ ...lock, codeHash: TESTNET_LEGACY_DEPLOYMENTS[0].codeHash }), 500n * CKB),
    );
    expect(await check()).toMatchObject({ ok: false, reason: expect.stringMatching(/deployment/) });
  });

  it("refuses a typed cell, and one under minBalance", async () => {
    const typed = await setup((lock) => cellOf(lock, 500n * CKB, { type: { codeHash: h("ee"), hashType: "type", args: "0x" } }));
    expect(await typed.check()).toMatchObject({ ok: false });
    const small = await setup((lock) => cellOf(lock, 160n * CKB));
    expect(await small.check({ minBalance: 163n * CKB })).toMatchObject({ ok: false, reason: expect.stringMatching(/minimum/) });
  });

  it("refuses an 80-byte session (no payout address) with the same prefix", async () => {
    const { check } = await setup((lock) => cellOf(ccc.Script.from({ ...lock, args: lock.args.slice(0, 2 + 160) }), 500n * CKB));
    expect(await check()).toMatchObject({ ok: false, reason: expect.stringMatching(/112 bytes/) });
  });

  // Deadline revoke (docs/design/deadline-revoke.md, "Shared args decoder"): a 120-byte
  // subscription (112 + a deadline) is a subscription; the deadline is the end of access.
  describe("with a deadline (120-byte args)", () => {
    const D = 5_000n;
    const withDeadline = (lock: ccc.Script, since = D) => ccc.Script.from({ ...lock, args: lock.args + ccc.hexFrom(ccc.numLeToBytes(since, 8)).slice(2) });
    // Under a deadline-capable binary (`dc`); see the L2 cases below for any other.
    const plain = (lock: ccc.Script) => cellOf(lock, 500n * CKB);

    it("accepts it, and reports the deadline as the end of access", async () => {
      const { check, r } = await setup((lock) => cellOf(withDeadline(lock), 500n * CKB), undefined, undefined, undefined, dc);
      expect(await check()).toMatchObject({
        ok: true,
        subscription: { ...r.sub, deadline: D },
        paidThroughBlock: 900n + PERIOD,
        deadline: { since: D, endsAt: { block: D } },
      });
    });
    it("a malformed deadline: accepted, the return path reported disabled", async () => {
      const bad = (1n << 63n) | D;
      const { check } = await setup((lock) => cellOf(withDeadline(lock, bad), 500n * CKB), undefined, undefined, undefined, dc);
      expect(await check()).toMatchObject({ ok: true, deadline: { since: bad, disabled: true } });
    });
    it("subscriptionLock of the subscription it returns is the cell's lock (charges find it)", async () => {
      const { check } = await setup((lock) => cellOf(withDeadline(lock), 500n * CKB), undefined, undefined, undefined, dc);
      const res = await check();
      if (!res.ok) throw new Error(res.reason);
      expect(ccc.bytesFrom(subscriptionLock(dc, res.subscription).args)).toHaveLength(120);
    });
    it("refuses a 120-byte one with another payout address or price", async () => {
      const { client: c0 } = fakeClient([]);
      const r = await roles(c0);
      const other = withDeadline(subscriptionLock(dc, { ...r.sub, payToLockHash: h("e8") }));
      const { check } = await setup(() => cellOf(other, 500n * CKB), undefined, undefined, undefined, dc);
      expect(await check()).toMatchObject({ ok: false, reason: expect.stringMatching(/payout/) });
      const dear = await setup((lock) => cellOf(withDeadline(lock), 500n * CKB), undefined, undefined, undefined, dc);
      expect(await dear.check({ price: 11n * CKB })).toMatchObject({ ok: false, reason: expect.stringMatching(/price/) });
    });
    it("paymentOf counts a 120-byte cell for the same payout: one price for a 112 and a 120 cell is not enough", async () => {
      const { client: c0 } = fakeClient([]);
      const r = await roles(c0);
      const other = withDeadline(subscriptionLock(dc, { ...r.sub, subscriberLockHash: h("e7") }));
      const one = await setup(plain, 10n * CKB, undefined, [{ lock: other, capacity: 200n * CKB }], dc);
      expect(await one.check()).toMatchObject({ ok: false, reason: expect.stringMatching(/did not pay/) });
      const both = await setup(plain, 20n * CKB, undefined, [{ lock: other, capacity: 200n * CKB }], dc);
      expect(await both.check()).toMatchObject({ ok: true });
    });

    // Review L2 (8 Dec): every other binary (today's deployed one, the legacy ones, this
    // suite's TEST_DEPLOYMENT) refuses 120/168-byte args in every mode: the cell is frozen.
    it("L2: a 120-byte cell under a binary without the return path is not a valid subscription (frozen)", async () => {
      const { check } = await setup((lock) => cellOf(withDeadline(lock), 500n * CKB));
      expect(await check()).toMatchObject({ ok: false, reason: expect.stringMatching(/never be charged, cancelled or swept/) });
      for (const legacy of TESTNET_LEGACY_DEPLOYMENTS) {
        const l = await setup((lock) => cellOf(withDeadline(lock), 500n * CKB), undefined, undefined, undefined, legacy);
        expect(await l.check()).toMatchObject({ ok: false, reason: expect.stringMatching(/deadline return path/) });
      }
      // Under hash_type type, whatever the code hash: the code can change.
      const typed = await setup((lock) => cellOf(withDeadline(lock), 500n * CKB), undefined, undefined, undefined, { ...dc, hashType: "type" });
      expect(await typed.check()).toMatchObject({ ok: false, reason: expect.stringMatching(/deadline return path/) });
    });
    it("L2: the payment check does not count a frozen 120-byte cell as a subscription paid for", async () => {
      const { client: c0 } = fakeClient([]);
      const r = await roles(c0);
      const frozen = withDeadline(subscriptionLock(d, { ...r.sub, subscriberLockHash: h("e7") }));
      const one = await setup(plain, 10n * CKB, undefined, [{ lock: frozen, capacity: 200n * CKB }]);
      expect(await one.check()).toMatchObject({ ok: true });
    });
  });

  // Review #47 point 5. The cell was created in block 900, the tip is 1000: 101 confirmations.
  describe("minConfirmations", () => {
    const accepted = (r: Subscription) => ({ ok: true, subscription: r, balance: 500n * CKB, chargesLeft: 34n, paidThroughBlock: 900n + PERIOD });

    it("0 is today's check, with no tip read", async () => {
      const { check, r, client } = await setup((lock) => cellOf(lock, 500n * CKB));
      const calls = onChain(client);
      expect(await check({ minConfirmations: 0 })).toEqual(accepted(r.sub));
      expect(calls.tip).toBe(0);
    });

    it("accepts exactly at the boundary, the creating block counting as 1, with one tip read", async () => {
      const { check, r, client } = await setup((lock) => cellOf(lock, 500n * CKB));
      const calls = onChain(client);
      expect(await check({ minConfirmations: 101 })).toEqual(accepted(r.sub));
      expect(calls.tip).toBe(1);
    });

    it("one below is unconfirmed, not unpaid", async () => {
      const { check, client } = await setup((lock) => cellOf(lock, 500n * CKB));
      onChain(client);
      expect(await check({ minConfirmations: 102 })).toEqual({
        ok: false,
        code: "unconfirmed",
        reason: "the transaction that created the cell has 101 of 102 confirmations",
        confirmations: 101n,
        minConfirmations: 102n,
      });
    });

    it("does not count a creating transaction whose block left the main chain", async () => {
      const { check, client } = await setup((lock) => cellOf(lock, 500n * CKB));
      onChain(client, {}, () => h("ee"));
      expect(await check({ minConfirmations: 1 })).toMatchObject({ ok: false, code: "reorged" });
    });

    it("a cell that did not pay keeps its own reason", async () => {
      const { check, client } = await setup((lock) => cellOf(lock, 500n * CKB), 10n * CKB - 1n);
      onChain(client);
      expect(await check({ minConfirmations: 500 })).toEqual({ ok: false, reason: expect.stringMatching(/did not pay/) });
    });

    it.each([-1, 0.5, 10_001, "1"])("rejects minConfirmations %s", async (bad) => {
      const { check } = await setup((lock) => cellOf(lock, 500n * CKB));
      await expect(check({ minConfirmations: bad as never })).rejects.toThrow(RangeError);
    });
  });
});

describe("subscriptionStatus (a server with no database)", () => {
  const OPEN = h("0a");
  async function setup(
    opts: {
      liveCreatedBy?: "opening" | "recreate" | "read" | "charge" | "none";
      memo?: string;
      history?: Touched[];
      /** The account memo the stranger puts in its own input's witness in `read`. */
      strangerMemo?: string;
    } = {},
  ) {
    const { client: c0 } = fakeClient([]);
    const r = await roles(c0);
    const lock = subscriptionLock(d, r.sub);
    const subscriberLock = (await r.subscriber.getRecommendedAddressObj()).script;
    const payIn = cellOf(r.payToLock, 200n * CKB);
    const own = cellOf(subscriberLock, 1000n * CKB);
    const opening = ccc.Transaction.from({
      inputs: [{ previousOutput: payIn.outPoint }, { previousOutput: own.outPoint }],
      outputs: [{ lock, capacity: 173n * CKB }, { lock: r.payToLock, capacity: 210n * CKB }],
      outputsData: ["0x", "0x"],
    });
    opening.setWitnessArgsAt(1, { inputType: subscriptionMemo(opts.memo ?? "alice") });
    // The subscriber re-creates the cell in owner mode: no payment to payTo.
    const recreate = ccc.Transaction.from({
      inputs: [{ previousOutput: own.outPoint }],
      outputs: [{ lock, capacity: 173n * CKB }],
      outputsData: ["0x"],
    });
    const RECREATE = h("0b");
    // Someone else's paid read that tops up payTo by a price and also puts a cell under this lock.
    const stranger = cellOf(ccc.Script.from({ ...r.payToLock, args: "0x" + "66".repeat(20) }), 500n * CKB);
    const read = ccc.Transaction.from({
      inputs: [{ previousOutput: payIn.outPoint }, { previousOutput: stranger.outPoint }],
      outputs: [{ lock, capacity: 173n * CKB }, { lock: r.payToLock, capacity: 210n * CKB }],
      outputsData: ["0x", "0x"],
    });
    if (opts.strangerMemo !== undefined) read.setWitnessArgsAt(1, { inputType: subscriptionMemo(opts.strangerMemo) });
    const READ = h("0c");
    // A charge: the charger's own cell is an input.
    const fee = cellOf(r.chargerLock, 100n * CKB);
    const charge = ccc.Transaction.from({
      inputs: [{ previousOutput: payIn.outPoint }, { previousOutput: fee.outPoint }],
      outputs: [{ lock: r.payToLock, capacity: 210n * CKB }, { lock, capacity: 173n * CKB }],
      outputsData: ["0x", "0x"],
    });
    const CHARGE = h("0d");
    // A charge of the whole balance (a price of 153 CKB or more): no cell left under the lock.
    const chargeAll = ccc.Transaction.from({
      inputs: [{ previousOutput: payIn.outPoint }, { previousOutput: fee.outPoint }],
      outputs: [{ lock: r.payToLock, capacity: 210n * CKB }],
      outputsData: ["0x"],
    });
    const CHARGE_ALL = h("0e");
    // The subscriber's sweep: owner mode, no charger cell, nothing to payTo.
    const cancel = ccc.Transaction.from({ inputs: [{ previousOutput: own.outPoint }], outputs: [{ lock: subscriberLock, capacity: 1000n * CKB }] });
    const CANCEL = h("0f");
    const created = { recreate: RECREATE, read: READ, charge: CHARGE, opening: OPEN, none: OPEN }[opts.liveCreatedBy ?? "opening"];
    const live = ccc.Cell.from({
      outPoint: { txHash: created, index: opts.liveCreatedBy === "charge" ? 1 : 0 },
      cellOutput: { lock, capacity: 173n * CKB },
      outputData: "0x",
    });
    // The subscriber's clearPlantedCells: owner mode too, marked in the subscriber's own witness.
    const cleanup = ccc.Transaction.from({ inputs: [{ previousOutput: own.outPoint }], outputs: [{ lock: subscriberLock, capacity: 1000n * CKB }] });
    cleanup.setWitnessArgsAt(0, { inputType: CLEAR_PLANTED_MEMO });
    const CLEANUP = h("1c");
    // A deadline return: only cells under the lock, no subscriber and no charger input.
    const returnTx = ccc.Transaction.from({ inputs: [{ previousOutput: live.outPoint }], outputs: [{ lock: subscriberLock, capacity: 173n * CKB }] });
    const RETURN = h("1d");
    const txs: Record<string, ccc.Transaction> = {
      [RETURN]: returnTx,
      [RECREATE]: recreate,
      [READ]: read,
      [CHARGE]: charge,
      [CHARGE_ALL]: chargeAll,
      [CANCEL]: cancel,
      [CLEANUP]: cleanup,
    };
    const liveCells = opts.liveCreatedBy === "none" ? [] : [live];
    const { client } = fakeClient([...liveCells, payIn, own, stranger, fee], 990n, (hash) => txs[hash] ?? opening, opts.history);
    return {
      client,
      status: (account = "alice", options?: { minConfirmations?: number | bigint }) =>
        subscriptionStatus(client, d, r.sub, { openTx: OPEN, account }, options),
      /** A status that presents the stranger's `read` as the opening. */
      statusFromRead: (account = "alice") => subscriptionStatus(client, d, r.sub, { openTx: READ, account }),
      r,
    };
  }

  it("L2: a subscription with a deadline under a binary without the return path is not ok (frozen)", async () => {
    const { client, r } = await setup();
    const frozen = await subscriptionStatus(client, d, { ...r.sub, deadline: 5_000n }, { openTx: OPEN, account: "alice" });
    expect(frozen).toMatchObject({ ok: false, reason: expect.stringMatching(/never be charged, cancelled or swept/) });
    // Under a capable binary the status goes on to the opening (which made no 120-byte cell here).
    const capable = await subscriptionStatus(client, dc, { ...r.sub, deadline: 5_000n }, { openTx: OPEN, account: "alice" });
    expect(capable).toMatchObject({ ok: false, reason: expect.not.stringMatching(/never be charged/) });
  });

  it("labels a deadline return after the last charge (returned)", async () => {
    const { status } = await setup({ history: [{ txHash: h("1d"), blockNumber: 995n, spent: true }] });
    expect(await status()).toMatchObject({ ok: true, status: { returned: true } });
    const plain = await (await setup()).status();
    expect(plain.ok && plain.status.returned).toBeFalsy();
  });

  it("is active through the opening's block plus one period, with the charges left", async () => {
    const { status } = await setup();
    expect(await status()).toEqual({
      ok: true,
      status: { paidThroughBlock: 990n + PERIOD, tip: 1000n, active: true, balance: 173n * CKB, chargesLeft: 2n, nextChargeIn: 10n },
    });
  });

  // Review, 27 Oct: one payment must not count as a paid read and a period at once.
  it("counts a cell created by another payment to payTo for nothing; a charge renews", async () => {
    expect(await (await setup({ liveCreatedBy: "read" })).status()).toMatchObject({
      ok: true,
      status: { paidThroughBlock: undefined, active: false },
    });
    expect(await (await setup({ liveCreatedBy: "charge" })).status()).toMatchObject({
      ok: true,
      status: { paidThroughBlock: 990n + PERIOD, active: true },
    });
  });

  // Review #47 point 4: a third party's transaction that pays payTo the price and
  // creates a cell under the lock cannot stand in for the opening, even with the
  // account memo in a witness: the memo must sit on an input under the subscriber's lock.
  it("refuses a stranger's paying transaction presented as the opening, memo and all", async () => {
    const { statusFromRead } = await setup({ liveCreatedBy: "read", strangerMemo: "alice" });
    expect(await statusFromRead()).toMatchObject({ ok: false, reason: "the opening does not commit to this account" });
  });

  it("refuses an account the opening did not commit to", async () => {
    const { status } = await setup();
    expect(await status("mallory")).toMatchObject({ ok: false, reason: expect.stringMatching(/account/) });
  });

  it("gives no paid period for a cell the subscriber re-created to reset its age (review H2)", async () => {
    const { status } = await setup({ liveCreatedBy: "recreate" });
    expect(await status()).toMatchObject({ ok: true, status: { paidThroughBlock: undefined, active: false } });
  });

  // 30 Oct: the last charge of a 153-CKB-or-more price takes the whole cell; its period is still paid.
  it("is active through a charge that took the whole balance, until a cancel ends it", async () => {
    const charged = { txHash: h("0e"), blockNumber: 990n, spent: true };
    expect(await (await setup({ liveCreatedBy: "none", history: [charged] })).status()).toEqual({
      ok: true,
      status: { paidThroughBlock: 990n + PERIOD, tip: 1000n, active: true, balance: 0n, chargesLeft: 0n, nextChargeIn: undefined },
    });
    // Its last block still counts, as a change cell's would.
    const old = await setup({ liveCreatedBy: "none", history: [{ ...charged, blockNumber: 1000n - PERIOD }] });
    const getTransaction = old.client.getTransactionNoCache.bind(old.client);
    old.client.getTransactionNoCache = (async (hash: ccc.HexLike) => ({ ...(await getTransaction(hash)), blockNumber: 1000n - PERIOD })) as never;
    expect(await old.status()).toMatchObject({ status: { paidThroughBlock: 1000n, active: true } });
    const cancelled = [{ txHash: h("0f"), blockNumber: 995n, spent: true }, charged];
    expect(await (await setup({ liveCreatedBy: "none", history: cancelled })).status()).toMatchObject({
      status: { paidThroughBlock: undefined, active: false },
    });
  });

  // Review W6 L2: a cleanup of planted cells is not a cancel; the paid period stays.
  it("keeps a charge of the whole balance paid through a later clearPlantedCells", async () => {
    const history = [
      { txHash: h("1c"), blockNumber: 995n, spent: true },
      { txHash: h("0e"), blockNumber: 990n, spent: true },
    ];
    expect(await (await setup({ liveCreatedBy: "none", history })).status()).toMatchObject({
      status: { paidThroughBlock: 990n + PERIOD, active: true },
    });
  });

  // Review #47 point 5. Every transaction is in block 990 unless moved; the tip is 1000.
  describe("minConfirmations", () => {
    const CHARGE = h("0d");
    const CHARGE_ALL = h("0e");
    const today = { paidThroughBlock: 990n + PERIOD, tip: 1000n, active: true, balance: 173n * CKB, chargesLeft: 2n, nextChargeIn: 10n };

    it("0 is today's status, and the tip is read once", async () => {
      const { client, status } = await setup();
      const calls = onChain(client);
      expect(await status("alice", { minConfirmations: 0 })).toEqual({ ok: true, status: today });
      expect(calls.tip).toBe(1);
    });

    it("at the boundary (11 = 1000 - 990 + 1) is the same status, with the tip still read once", async () => {
      const { client, status } = await setup();
      const calls = onChain(client);
      expect(await status("alice", { minConfirmations: 11 })).toEqual({ ok: true, status: today });
      expect(calls.tip).toBe(1);
    });

    it("an opening one confirmation short is unconfirmed", async () => {
      const { client, status } = await setup();
      onChain(client);
      expect(await status("alice", { minConfirmations: 12 })).toEqual({
        ok: false,
        code: "unconfirmed",
        reason: "the opening has 11 of 12 confirmations",
        confirmations: 11n,
        minConfirmations: 12n,
      });
    });

    it("an opening whose block left the main chain is refused", async () => {
      const { client, status } = await setup();
      onChain(client, {}, () => h("ee"));
      expect(await status("alice", { minConfirmations: 1 })).toMatchObject({ ok: false, code: "reorged" });
    });

    it("a charge short of the depth does not renew yet, and shows as unconfirmedThroughBlock", async () => {
      const deepEnough = await setup({ liveCreatedBy: "charge" });
      onChain(deepEnough.client, { [OPEN]: 900n, [CHARGE]: 995n }); // the charge: 6 confirmations
      expect(await deepEnough.status("alice", { minConfirmations: 6 })).toMatchObject({
        ok: true,
        status: { paidThroughBlock: 995n + PERIOD, active: true },
      });
      const short = await setup({ liveCreatedBy: "charge" });
      onChain(short.client, { [OPEN]: 900n, [CHARGE]: 995n });
      const r = await short.status("alice", { minConfirmations: 7 });
      expect(r).toMatchObject({ ok: true, status: { paidThroughBlock: undefined, active: false, unconfirmedThroughBlock: 995n + PERIOD } });
    });

    it("the same for a charge that took the whole balance, read from the history", async () => {
      const { client, status } = await setup({ liveCreatedBy: "none", history: [{ txHash: CHARGE_ALL, blockNumber: 995n, spent: true }] });
      onChain(client, { [OPEN]: 900n, [CHARGE_ALL]: 995n });
      expect(await status("alice", { minConfirmations: 7 })).toMatchObject({
        ok: true,
        status: { paidThroughBlock: undefined, active: false, unconfirmedThroughBlock: 995n + PERIOD },
      });
    });

    it("a charge whose block left the main chain counts for nothing, not even as unconfirmed", async () => {
      const { client, status } = await setup({ liveCreatedBy: "charge" });
      onChain(client, { [OPEN]: 900n, [CHARGE]: 995n }, (n) => (n === 995n ? h("ee") : blockHash(n)));
      const r = await status("alice", { minConfirmations: 2 });
      expect(r).toMatchObject({ ok: true, status: { paidThroughBlock: undefined, active: false } });
      expect(r.ok && r.status).not.toHaveProperty("unconfirmedThroughBlock");
    });

    it.each([-1, 2.5, Number.MAX_SAFE_INTEGER, 10_001n])("rejects minConfirmations %s", async (bad) => {
      const { status } = await setup();
      await expect(status("alice", { minConfirmations: bad })).rejects.toThrow(RangeError);
    });
  });
});

// Token subscriptions (docs/design/subscriptions.md, "Token subscriptions"): the
// 160-byte layout with max_per_tx 0; price in token units, paid into payTo's
// anyone-can-pay cell of the token.
describe("token subscriptions", () => {
  const T = 1_000_000n; // token units
  const PRICE = 10n * T;
  const units = (v: bigint) => ccc.hexFrom(ccc.numLeToBytes(v, 16));
  const xudtOf = async (client: ccc.Client, args: string) =>
    ccc.Script.from({ ...(await client.getKnownScript(ccc.KnownScript.XUdt)), args });

  async function tokenRoles(client: ccc.Client) {
    const r = await roles(client);
    const token = await xudtOf(client, h("33"));
    const sub: Subscription = {
      ...r.sub,
      price: PRICE,
      token: { type: { codeHash: token.codeHash, hashType: token.hashType, args: token.args } },
    };
    const charger = (await r.charger.getRecommendedAddressObj()).toString();
    const subscriberLock = (await r.subscriber.getRecommendedAddressObj()).script;
    return { ...r, token, sub, chargerAddr: charger, subscriberLock };
  }
  type Roles = Awaited<ReturnType<typeof tokenRoles>>;
  const tokenCell = (lock: ccc.Script, token: ccc.Script, amount: bigint, capacity = 142n * CKB, data = units(amount)) =>
    cellOf(lock, capacity, { type: token }, data);

  describe("subscriptionLock", () => {
    it("is the 160-byte token layout: no CKB may leave, the price is max_per_tx_token", async () => {
      const { sub, token } = await tokenRoles(fakeClient([]).client);
      const args = ccc.bytesFrom(subscriptionLock(d, sub).args);
      expect(args.length).toBe(160);
      expect(ccc.hexFrom(args.slice(0, 32))).toBe(sub.subscriberLockHash);
      expect(ccc.hexFrom(args.slice(32, 64))).toBe(sub.chargerLockHash);
      expect(ccc.numLeFromBytes(args.slice(64, 72))).toBe(0n);
      expect(ccc.numLeFromBytes(args.slice(72, 80))).toBe(PERIOD);
      expect(ccc.hexFrom(args.slice(80, 112))).toBe(token.hash());
      expect(ccc.numLeFromBytes(args.slice(112, 128))).toBe(PRICE);
      expect(ccc.hexFrom(args.slice(128, 160))).toBe(sub.payToLockHash);
    });
  });

  describe("openSubscription", () => {
    async function open(o: { payTo?: string; tokenArgs?: string; cells?: (r: Roles) => ccc.Cell[] } = {}) {
      const r = await tokenRoles(fakeClient([]).client);
      const { client, sent } = fakeClient(o.cells?.(r) ?? []);
      const subscriber = new ccc.SignerCkbPrivateKey(client, keys.subscriber);
      const type = o.tokenArgs ? await xudtOf(client, o.tokenArgs) : r.token;
      const result = openSubscription(subscriber, d, {
        charger: r.chargerAddr,
        payTo: o.payTo ?? r.payTo,
        price: PRICE,
        periodBlocks: PERIOD,
        token: { type, amount: 30n * T },
        account: "alice",
      });
      return { result, sent, r };
    }

    it("refuses a payTo that is not anyone-can-pay (no CKB may leave to make a new token cell)", async () => {
      const plain = (await new ccc.SignerCkbPrivateKey(fakeClient([]).client, h("99")).getRecommendedAddressObj()).toString();
      await expect((await open({ payTo: plain })).result).rejects.toThrow(/anyone-can-pay/);
    });

    it("refuses an xUDT with flags", async () => {
      await expect((await open({ tokenArgs: h("33") + "01000000" })).result).rejects.toThrow(SessionPolicyError);
    });

    it("refuses a payTo that holds no cell of the token", async () => {
      await expect((await open({ cells: (r) => [cellOf(r.payToLock, 200n * CKB)] })).result).rejects.toThrow(/no cell of this token/);
    });

    it("still requires a budget for a CKB subscription", async () => {
      const r = await roles(fakeClient([]).client);
      const charger = (await r.charger.getRecommendedAddressObj()).toString();
      await expect(
        openSubscription(r.subscriber, d, { charger, payTo: r.payTo, price: 10n * CKB, periodBlocks: PERIOD }),
      ).rejects.toThrow(/budget is required/);
    });

    it("pays the first price in tokens into payTo's token cell, keeps the rest in the cell, and commits to the account", async () => {
      let own: ccc.Cell | undefined;
      let ownTokens: ccc.Cell | undefined;
      vi.spyOn(ccc.Transaction.prototype, "completeInputsByUdt").mockImplementation(async function (this: ccc.Transaction) {
        this.inputs.push(ccc.CellInput.from({ previousOutput: ownTokens!.outPoint }));
        return 1 as never;
      });
      vi.spyOn(ccc.Transaction.prototype, "completeInputsByCapacity").mockImplementation(async function (this: ccc.Transaction) {
        this.inputs.push(ccc.CellInput.from({ previousOutput: own!.outPoint }));
        return 1 as never;
      });
      vi.spyOn(ccc.Transaction.prototype, "completeFeeBy").mockResolvedValue([0, false] as never);
      const { result, sent, r } = await open({
        cells: (r) => {
          own = cellOf(r.subscriberLock, 1000n * CKB);
          ownTokens = tokenCell(r.subscriberLock, r.token, 100n * T);
          return [own, ownTokens, cellOf(r.payToLock, 200n * CKB), tokenCell(r.payToLock, r.token, 5n * T)];
        },
      });
      const { subscription } = await result;
      expect(subscription.token?.type).toEqual({ codeHash: r.token.codeHash, hashType: r.token.hashType, args: r.token.args });

      const tx = sent[0];
      expect(tx.outputs[0].lock.eq(subscriptionLock(d, r.sub))).toBe(true);
      expect(tx.outputs[0].type?.eq(r.token)).toBe(true);
      expect(tx.outputsData[0]).toBe(units(30n * T));
      expect(tx.outputs[0].capacity).toBe(282n * CKB); // its own size, no more
      // The payout's token cell: the same CKB, one price more.
      expect(tx.outputs[1].lock.eq(r.payToLock)).toBe(true);
      expect(tx.outputs[1].capacity).toBe(142n * CKB);
      expect(tx.outputsData[1]).toBe(units(15n * T));
      // Token change back to the subscriber: 100 - 30 - 10.
      expect(tx.outputs[2].lock.eq(r.subscriberLock)).toBe(true);
      expect(tx.outputsData[2]).toBe(units(60n * T));
      expect(tx.getWitnessArgsAt(1)?.inputType).toBe(subscriptionMemo("alice")); // the first input of the subscriber
    });
  });

  describe("chargeSubscription", () => {
    async function charge(subCells: (lock: ccc.Script, token: ccc.Script) => ccc.Cell[]) {
      vi.spyOn(ccc.Transaction.prototype, "completeFeeChangeToOutput").mockImplementation(async function (this: ccc.Transaction) {
        this.outputs[this.outputs.length - 1].capacity = 100n * CKB - 1000n; // the charger cell, minus a fee
        return [0, true] as never;
      });
      const r = await tokenRoles(fakeClient([]).client);
      const lock = subscriptionLock(d, r.sub);
      const payoutCell = tokenCell(r.payToLock, r.token, 5n * T);
      const { client, sent } = fakeClient([
        ...subCells(lock, r.token),
        cellOf(r.payToLock, 200n * CKB), // a plain CKB cell of payTo: not the one to top up
        payoutCell,
        cellOf(r.chargerLock, 100n * CKB),
      ]);
      const result = chargeSubscription(new ccc.SignerCkbPrivateKey(client, keys.charger), d, r.sub, { payTo: r.payTo });
      return { result, sent, r, lock, payoutCell };
    }

    it("takes exactly the price in tokens, keeps every shannon in the change, and tops up payTo's token cell", async () => {
      const { result, sent, r, lock, payoutCell } = await charge((lock, token) => [tokenCell(lock, token, 30n * T, 282n * CKB)]);
      await result;
      const tx = sent[0];
      expect(tx.inputs[0].since).toBe((1n << 63n) | PERIOD);
      expect(tx.inputs[1].previousOutput.eq(payoutCell.outPoint)).toBe(true);
      expect(tx.outputs[0].lock.eq(r.payToLock)).toBe(true);
      expect(tx.outputs[0].type?.eq(r.token)).toBe(true);
      expect(tx.outputs[0].capacity).toBe(142n * CKB);
      expect(tx.outputsData[0]).toBe(units(15n * T));
      expect(tx.outputs[1].lock.eq(lock)).toBe(true);
      expect(tx.outputs[1].type?.eq(r.token)).toBe(true);
      expect(tx.outputs[1].capacity).toBe(282n * CKB); // CKB outflow 0
      expect(tx.outputsData[1]).toBe(units(20n * T)); // exactly 16 bytes
      expect(tx.outputs[2].lock.eq(r.chargerLock)).toBe(true);
    });

    it("merges every mature token cell, and leaves out plain or foreign-typed cells under the lock", async () => {
      const { result, sent, lock } = await charge((lock, token) => [
        tokenCell(lock, token, 4n * T, 282n * CKB),
        tokenCell(lock, token, 8n * T, 300n * CKB, `${units(8n * T)}abcd`), // xUDT extension data: still the token
        cellOf(lock, 500n * CKB),
        cellOf(lock, 500n * CKB, { type: { codeHash: h("ee"), hashType: "type", args: "0x" } }, units(99n * T)),
      ]);
      await result;
      const tx = sent[0];
      expect(tx.inputs.filter((i) => i.since === ((1n << 63n) | PERIOD))).toHaveLength(2);
      const change = tx.outputs.findIndex((o) => o.lock.eq(lock));
      expect(tx.outputs[change].capacity).toBe(582n * CKB);
      expect(tx.outputsData[change]).toBe(units(2n * T));
    });

    // Review, 27 Oct: a planted cell of 2^128-1 free tokens would overflow xUDT's input sum and block every charge.
    it("leaves out a planted cell whose tokens would overflow the sum, and charges from the rest", async () => {
      const { result, sent, lock } = await charge((lock, token) => [
        tokenCell(lock, token, 30n * T, 282n * CKB),
        tokenCell(lock, token, (1n << 128n) - 1n, 142n * CKB),
      ]);
      await result;
      const tx = sent[0];
      expect(tx.inputs.filter((i) => i.since === ((1n << 63n) | PERIOD))).toHaveLength(1);
      const change = tx.outputs.findIndex((o) => o.lock.eq(lock));
      expect(tx.outputsData[change]).toBe(units(20n * T));
    });

    it("refuses once the cell holds less than a price in tokens", async () => {
      const { result } = await charge((lock, token) => [tokenCell(lock, token, PRICE - 1n, 282n * CKB)]);
      await expect(result).rejects.toThrow(SessionBalanceError);
    });

    it("refuses a payTo with no cell of the token, with the reason no-payout-cell", async () => {
      const r = await tokenRoles(fakeClient([]).client);
      const lock = subscriptionLock(d, r.sub);
      const { client } = fakeClient([tokenCell(lock, r.token, 30n * T, 282n * CKB), cellOf(r.payToLock, 200n * CKB), cellOf(r.chargerLock, 100n * CKB)]);
      await expect(chargeSubscription(new ccc.SignerCkbPrivateKey(client, keys.charger), d, r.sub, { payTo: r.payTo })).rejects.toMatchObject({
        name: "SessionBalanceError",
        reason: "no-payout-cell",
      });
    });
  });

  describe("verifySubscription", () => {
    /** A token subscription cell, created by a transaction that tops up payTo's token cell by `paid` units. */
    async function setup(
      o: {
        paid?: bigint;
        paidCkb?: bigint;
        memo?: ccc.Hex;
        extra?: (r: Roles) => ccc.CellOutputLike[];
        cell?: (lock: ccc.Script, token: ccc.Script) => ccc.Cell;
        dep?: SessionLockDeployment;
      } = {},
    ) {
      const dep = o.dep ?? d;
      const r = await tokenRoles(fakeClient([]).client);
      const lock = subscriptionLock(dep, r.sub);
      const cell = o.cell ? o.cell(lock, r.token) : tokenCell(lock, r.token, 30n * T, 282n * CKB);
      const payIn = tokenCell(r.payToLock, r.token, 5n * T);
      const own = cellOf(r.subscriberLock, 1000n * CKB);
      const extra = o.extra?.(r) ?? [];
      const creating = ccc.Transaction.from({
        inputs: [{ previousOutput: payIn.outPoint }, { previousOutput: own.outPoint }],
        outputs: [cell.cellOutput, { lock: r.payToLock, type: r.token, capacity: 142n * CKB + (o.paidCkb ?? 0n) }, ...extra],
        outputsData: [cell.outputData, units(5n * T + (o.paid ?? PRICE)), ...extra.map(() => units(0n))],
      });
      if (o.memo) creating.setWitnessArgsAt(1, { inputType: o.memo });
      const { client } = fakeClient([cell, payIn, own], 900n, creating);
      const expected = {
        charger: r.chargerAddr,
        payTo: r.payTo,
        price: PRICE,
        periodBlocks: PERIOD,
        token: r.token as ccc.ScriptLike | undefined,
      };
      return {
        check: (e: Partial<typeof expected & { account: string; minBalance: bigint }> = {}) =>
          verifySubscription(client, dep, cell.outPoint, { ...expected, ...e }),
        r,
      };
    }

    it("accepts a 168-byte token subscription (160 + a deadline) and reports the deadline; refuses another token", async () => {
      const ts = (0b10n << 61n) | 1_800_000_000n;
      const withDeadline = (lock: ccc.Script) => ccc.Script.from({ ...lock, args: lock.args + ccc.hexFrom(ccc.numLeToBytes(ts, 8)).slice(2) });
      const { check, r } = await setup({ cell: (lock, token) => tokenCell(withDeadline(lock), token, 30n * T, 290n * CKB), dep: dc });
      expect(await check()).toMatchObject({
        ok: true,
        subscription: { ...r.sub, deadline: ts },
        tokenBalance: 30n * T,
        deadline: { since: ts, endsAt: { seconds: 1_800_000_000n } },
      });
      const other = ccc.Script.from({ ...r.token, args: r.token.args.slice(0, -2) + "00" });
      expect(await check({ token: other })).toMatchObject({ ok: false });
    });

    it("L2: a 168-byte token subscription under a binary without the return path is not ok (frozen)", async () => {
      const ts = (0b10n << 61n) | 1_800_000_000n;
      const withDeadline = (lock: ccc.Script) => ccc.Script.from({ ...lock, args: lock.args + ccc.hexFrom(ccc.numLeToBytes(ts, 8)).slice(2) });
      const { check } = await setup({ cell: (lock, token) => tokenCell(withDeadline(lock), token, 30n * T, 290n * CKB) });
      expect(await check()).toMatchObject({ ok: false, reason: expect.stringMatching(/never be charged, cancelled or swept/) });
    });

    it("accepts a token cell with exactly the terms, the first price paid in tokens", async () => {
      const { check, r } = await setup();
      expect(await check()).toEqual({
        ok: true,
        subscription: r.sub,
        balance: 282n * CKB,
        tokenBalance: 30n * T,
        chargesLeft: 3n,
        paidThroughBlock: 900n + PERIOD,
      });
    });

    it("refuses an opening that paid one unit short, or paid in CKB instead of tokens", async () => {
      expect(await (await setup({ paid: PRICE - 1n })).check()).toMatchObject({ ok: false, reason: expect.stringMatching(/did not pay/) });
      expect(await (await setup({ paid: 0n, paidCkb: PRICE })).check()).toMatchObject({
        ok: false,
        reason: expect.stringMatching(/did not pay/),
      });
    });

    it("refuses one token price paid for two token subscriptions with the same payout address", async () => {
      const other = (r: Roles) => [{ lock: subscriptionLock(d, { ...r.sub, subscriberLockHash: h("e7") }), type: r.token, capacity: 282n * CKB }];
      expect(await (await setup({ extra: other })).check()).toMatchObject({ ok: false, reason: expect.stringMatching(/did not pay/) });
      expect(await (await setup({ extra: other, paid: 2n * PRICE })).check()).toMatchObject({ ok: true });
    });

    it("accepts the account the subscriber signed for, and refuses any other", async () => {
      const { check } = await setup({ memo: subscriptionMemo("alice") });
      expect(await check({ account: "alice" })).toMatchObject({ ok: true });
      expect(await check({ account: "mallory" })).toMatchObject({ ok: false, reason: expect.stringMatching(/account/) });
    });

    it("refuses a token cell when no token is expected, and a different token", async () => {
      const { check } = await setup();
      expect(await check({ token: undefined })).toMatchObject({ ok: false, reason: expect.stringMatching(/no type/) });
      const another = await xudtOf(fakeClient([]).client, h("34"));
      expect(await check({ token: another })).toMatchObject({ ok: false, reason: expect.stringMatching(/typed with the token/) });
    });

    it("refuses an untyped cell, or a 112-byte cell holding the token, when a token is expected", async () => {
      const { check } = await setup({ cell: (lock) => cellOf(lock, 500n * CKB) });
      expect(await check()).toMatchObject({ ok: false, reason: expect.stringMatching(/typed with the token/) });
      const r = await roles(fakeClient([]).client);
      const token = await xudtOf(fakeClient([]).client, h("33"));
      const typed = cellOf(subscriptionLock(d, r.sub), 500n * CKB, { type: token }, units(30n * T));
      const { client } = fakeClient([typed]);
      const charger = (await r.charger.getRecommendedAddressObj()).toString();
      expect(
        await verifySubscription(client, d, typed.outPoint, { charger, payTo: r.payTo, price: 10n * CKB, periodBlocks: PERIOD, token }),
      ).toMatchObject({ ok: false, reason: expect.stringMatching(/160 bytes/) });
    });

    it("refuses a 160-byte cell that lets CKB out (max_per_tx above 0)", async () => {
      const { check } = await setup({
        cell: (lock, token) => {
          const args = ccc.bytesFrom(lock.args);
          args.set(ccc.numLeToBytes(1n, 8), 64);
          return tokenCell(ccc.Script.from({ ...lock, args: ccc.hexFrom(args) }), token, 30n * T, 282n * CKB);
        },
      });
      expect(await check()).toMatchObject({ ok: false, reason: expect.stringMatching(/no CKB out/) });
    });

    it("compares minBalance in token units", async () => {
      const { check } = await setup();
      expect(await check({ minBalance: 30n * T })).toMatchObject({ ok: true });
      expect(await check({ minBalance: 30n * T + 1n })).toMatchObject({ ok: false, reason: expect.stringMatching(/minimum/) });
    });
  });

  describe("subscriptionStatus and cancelSubscription", () => {
    const OPEN = h("0a");
    async function setup() {
      const r = await tokenRoles(fakeClient([]).client);
      const lock = subscriptionLock(d, r.sub);
      const payIn = tokenCell(r.payToLock, r.token, 5n * T);
      const own = cellOf(r.subscriberLock, 1000n * CKB);
      const opening = ccc.Transaction.from({
        inputs: [{ previousOutput: payIn.outPoint }, { previousOutput: own.outPoint }],
        outputs: [
          { lock, type: r.token, capacity: 282n * CKB },
          { lock: r.payToLock, type: r.token, capacity: 142n * CKB },
        ],
        outputsData: [units(30n * T), units(15n * T)],
      });
      opening.setWitnessArgsAt(1, { inputType: subscriptionMemo("alice") });
      const live = ccc.Cell.from({ outPoint: { txHash: OPEN, index: 0 }, cellOutput: opening.outputs[0], outputData: units(30n * T) });
      const plainUnderLock = cellOf(lock, 500n * CKB); // plain CKB under the lock: a charger can leave the last change untyped
      const proof = cellOf(r.subscriberLock, 100n * CKB); // the plain cell a cancel spends to prove ownership
      const { client, sent } = fakeClient([live, plainUnderLock, payIn, own, proof], 990n, opening);
      return { client, sent, r, live, proof };
    }

    it("is active through the opening's block plus one period, counting token units", async () => {
      const { client, r } = await setup();
      expect(await subscriptionStatus(client, d, r.sub, { openTx: OPEN, account: "alice" })).toEqual({
        ok: true,
        status: {
          paidThroughBlock: 990n + PERIOD,
          tip: 1000n,
          active: true,
          balance: 282n * CKB,
          tokenBalance: 30n * T,
          chargesLeft: 3n,
          nextChargeIn: 10n,
        },
      });
    });

    // Review, 27 Oct: an untyped cell under the lock (a charger can make the last change one) is swept too.
    it("cancel sweeps the token cell back as tokens, and the untyped CKB under the lock with it", async () => {
      vi.spyOn(ccc.Transaction.prototype, "completeFeeBy").mockResolvedValue([0, false] as never);
      const { client, sent, r, live, proof } = await setup();
      const subscriber = new ccc.SignerCkbPrivateKey(client, keys.subscriber);
      vi.spyOn(subscriber, "findCells").mockImplementation(async function* () {
        yield proof;
      });
      expect(await cancelSubscription(subscriber, d, r.sub)).toMatchObject({ refunded: 782n * CKB, refundedTokens: 30n * T });
      const tx = sent[0];
      expect(tx.inputs[0].previousOutput.eq(live.outPoint)).toBe(true);
      expect(tx.inputs).toHaveLength(3); // the token cell, the untyped cell, the owner's proof
      expect(tx.outputs[0].lock.eq(r.subscriberLock)).toBe(true);
      expect(tx.outputs[0].type?.eq(r.token)).toBe(true);
      expect(tx.outputsData[0]).toBe(units(30n * T));
    });

    // Review, 28 Oct: which cells fit under u128 must not depend on indexer order.
    it("cancel keeps the subscriber's own cell when a planted overflow cell comes first", async () => {
      vi.spyOn(ccc.Transaction.prototype, "completeFeeBy").mockResolvedValue([0, false] as never);
      const r = await tokenRoles(fakeClient([]).client);
      const lock = subscriptionLock(d, r.sub);
      const own = cellOf(r.subscriberLock, 1000n * CKB);
      const stranger = cellOf(ccc.Script.from({ ...r.payToLock, args: "0x" + "66".repeat(20) }), 500n * CKB);
      const PLANT = h("0e");
      const planted = ccc.Cell.from({
        outPoint: { txHash: PLANT, index: 0 },
        cellOutput: { lock, type: r.token, capacity: 142n * CKB },
        outputData: units((1n << 128n) - 1n),
      });
      const live = ccc.Cell.from({
        outPoint: { txHash: OPEN, index: 0 },
        cellOutput: { lock, type: r.token, capacity: 282n * CKB },
        outputData: units(30n * T),
      });
      const proof = cellOf(r.subscriberLock, 100n * CKB);
      const creating = (hash: string) =>
        ccc.Transaction.from({ inputs: [{ previousOutput: (hash === PLANT ? stranger : own).outPoint }] });
      const { client, sent } = fakeClient([planted, live, own, stranger, proof], 990n, creating);
      const subscriber = new ccc.SignerCkbPrivateKey(client, keys.subscriber);
      vi.spyOn(subscriber, "findCells").mockImplementation(async function* () {
        yield proof;
      });
      expect(await cancelSubscription(subscriber, d, r.sub)).toMatchObject({ refundedTokens: 30n * T });
      const tx = sent[0];
      expect(tx.inputs.some((i) => i.previousOutput.eq(live.outPoint))).toBe(true);
      expect(tx.inputs.some((i) => i.previousOutput.eq(planted.outPoint))).toBe(false);
    });
  });

  // Review W6 M1: the indexer matches the type filter by args prefix, and xUDT with a
  // zero flags word ignores what follows (test/session-lock.test.ts, "look-alike").
  // Anyone can plant zero-amount look-alikes under the lock; they must neither count
  // toward the cap nor be left behind by a cleanup or a cancel.
  describe("look-alike token cells (xUDT args prefix)", () => {
    const OPEN = h("0a");
    const PLANT = h("e7");
    async function setup(count: number, opts: { suffix?: string; ignoreLength?: boolean } = {}) {
      const r = await tokenRoles(fakeClient([]).client);
      const lock = subscriptionLock(d, r.sub);
      const variant = ccc.Script.from({ ...r.token, args: r.token.args + (opts.suffix ?? "00000000" + "01") });
      const payIn = tokenCell(r.payToLock, r.token, 5n * T);
      const own = cellOf(r.subscriberLock, 1000n * CKB);
      const proof = cellOf(r.subscriberLock, 100n * CKB);
      const stranger = cellOf(ccc.Script.from({ ...r.payToLock, args: "0x" + "66".repeat(20) }), 50_000n * CKB);
      const opening = ccc.Transaction.from({
        inputs: [{ previousOutput: payIn.outPoint }, { previousOutput: own.outPoint }],
        outputs: [
          { lock, type: r.token, capacity: 282n * CKB },
          { lock: r.payToLock, type: r.token, capacity: 142n * CKB },
        ],
        outputsData: [units(30n * T), units(15n * T)],
      });
      opening.setWitnessArgsAt(1, { inputType: subscriptionMemo("alice") });
      const live = ccc.Cell.from({ outPoint: { txHash: OPEN, index: 0 }, cellOutput: opening.outputs[0], outputData: units(30n * T) });
      const planted = Array.from({ length: count }, (_, i) =>
        ccc.Cell.from({
          outPoint: { txHash: PLANT, index: i },
          cellOutput: { lock, type: variant, capacity: 290n * CKB },
          outputData: units(0n),
        }),
      );
      const plant = ccc.Transaction.from({ inputs: [{ previousOutput: stranger.outPoint }] });
      const { client, sent } = fakeClient([live, ...planted, payIn, own, proof, stranger], 990n, (hash) =>
        hash === PLANT ? plant : opening,
      );
      let read = 0;
      const find = client.findCells.bind(client);
      client.findCells = (async function* (key: ccc.ClientIndexerSearchKeyLike, ...rest: unknown[]) {
        // An indexer that ignores the length range, to show the reads stay bounded anyway.
        const k = opts.ignoreLength ? { ...key, filter: { ...key.filter, scriptLenRange: undefined } } : key;
        for await (const c of (find as (...a: unknown[]) => AsyncGenerator<ccc.Cell>)(k, ...rest)) {
          if (ccc.Script.from(key.script).eq(lock)) read++;
          yield c;
        }
      }) as never;
      const subscriber = new ccc.SignerCkbPrivateKey(client, keys.subscriber);
      vi.spyOn(subscriber, "findCells").mockImplementation(async function* () {
        yield proof;
      });
      vi.spyOn(ccc.Transaction.prototype, "completeFeeBy").mockResolvedValue([0, false] as never);
      return { r, client, sent, subscriber, live, planted, variant, reads: () => read };
    }

    it(`never count toward the cap: ${MAX_SUBSCRIPTION_CELLS + 1} of them do not block a status or a charge`, async () => {
      const { r, client } = await setup(MAX_SUBSCRIPTION_CELLS + 1);
      const found = await findSubscriptionCells(client, d, r.sub);
      expect(found.cells).toHaveLength(1);
      expect(found.tokenBalance).toBe(30n * T);
      expect(await subscriptionStatus(client, d, r.sub, { openTx: OPEN, account: "alice" })).toMatchObject({
        ok: true,
        status: { active: true, tokenBalance: 30n * T },
      });
    });

    it("clearPlantedCells sweeps them back to the subscriber, type kept, and leaves the subscription's own cell", async () => {
      const { r, sent, subscriber, live, planted, variant } = await setup(MAX_SUBSCRIPTION_CELLS + 1);
      const result = await clearPlantedCells(subscriber, d, { ...r.sub, openTx: OPEN });
      expect(result).toMatchObject({ swept: MAX_SUBSCRIPTION_CELLS + 1, more: false, refundedTokens: 0n });
      expect(result.refunded).toBe(BigInt(MAX_SUBSCRIPTION_CELLS + 1) * 290n * CKB);
      const ins = sent[0].inputs.map((i) => i.previousOutput);
      expect(planted.every((c) => ins.some((i) => i.eq(c.outPoint)))).toBe(true);
      expect(ins.some((i) => i.eq(live.outPoint))).toBe(false);
      const back = sent[0].outputs.findIndex((o) => o.type?.eq(variant));
      expect(sent[0].outputs[back].lock.eq(r.subscriberLock)).toBe(true);
      expect(sent[0].outputsData[back]).toBe(units(0n));
    });

    it("cancelSubscription sweeps them with the rest", async () => {
      const { r, sent, subscriber, planted } = await setup(3);
      expect(await cancelSubscription(subscriber, d, r.sub)).toMatchObject({
        refunded: 282n * CKB + 3n * 290n * CKB,
        refundedTokens: 30n * T,
      });
      const ins = sent[0].inputs.map((i) => i.previousOutput);
      expect(planted.every((c) => ins.some((i) => i.eq(c.outPoint)))).toBe(true);
    });

    it("leaves a look-alike with flags (extension scripts that may refuse a spend) alone, and does not count it", async () => {
      const { r, client, sent, subscriber } = await setup(MAX_SUBSCRIPTION_CELLS + 1, { suffix: "01000000" + "ab".repeat(32) });
      expect((await findSubscriptionCells(client, d, r.sub)).cells).toHaveLength(1);
      expect(await clearPlantedCells(subscriber, d, { ...r.sub, openTx: OPEN })).toMatchObject({ swept: 0, nothingFound: true });
      expect(sent).toHaveLength(0);
    });

    it("reads a bounded number of cells even from an indexer that ignores the length range", async () => {
      const many = 20 * MAX_SUBSCRIPTION_CELLS;
      const status = await setup(many, { ignoreLength: true });
      await expect(findSubscriptionCells(status.client, d, status.r.sub)).rejects.toMatchObject({ reason: "too-many-cells" });
      expect(status.reads()).toBeLessThanOrEqual(8 * MAX_SUBSCRIPTION_CELLS + 1);

      const clear = await setup(many, { ignoreLength: true });
      const result = await clearPlantedCells(clear.subscriber, d, { ...clear.r.sub, openTx: OPEN });
      expect(result.more).toBe(true);
      expect(result.swept).toBeGreaterThan(0);
      expect(clear.reads()).toBeLessThanOrEqual(16 * MAX_SUBSCRIPTION_CELLS + 2);
    });
  });
});

// Security audit, 30 Oct: anyone can create cells under a subscription's lock or
// at the charger's address; a status or a charge must not read without bound.
describe("a lock flooded with planted cells", () => {
  async function flooded(count: number, extra: (r: Awaited<ReturnType<typeof roles>>) => ccc.Cell[] = () => []) {
    const r = await roles(fakeClient([]).client);
    const lock = subscriptionLock(d, r.sub);
    const cells = Array.from({ length: count }, () => cellOf(lock, 173n * CKB));
    return { r, cells, ...fakeClient([...cells, ...extra(r)]) };
  }

  it(`reads up to MAX_SUBSCRIPTION_CELLS (${MAX_SUBSCRIPTION_CELLS}) cells, and refuses one more rather than read part`, async () => {
    const ok = await flooded(MAX_SUBSCRIPTION_CELLS);
    expect((await findSubscriptionCells(ok.client, d, ok.r.sub)).cells).toHaveLength(MAX_SUBSCRIPTION_CELLS);
    const over = await flooded(MAX_SUBSCRIPTION_CELLS + 1);
    const err = await findSubscriptionCells(over.client, d, over.r.sub).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SessionPolicyError);
    expect(err).toMatchObject({ reason: "too-many-cells" });
  });

  // The status side, with a valid opening, is in demo/app/api/subscription/route.test.ts.
  it("refuses a charge over the cap, so no mature cell is left out to pay a second price", async () => {
    const { r, client, sent } = await flooded(MAX_SUBSCRIPTION_CELLS + 1, (r) => [cellOf(r.chargerLock, 100n * CKB)]);
    await expect(
      chargeSubscription(new ccc.SignerCkbPrivateKey(client, keys.charger), d, r.sub, { payTo: r.payTo, topUp: true }),
    ).rejects.toMatchObject({ reason: "too-many-cells" });
    expect(sent).toHaveLength(0);
  });

  it("checks each creating transaction once, however many cells it made", async () => {
    const { r, client } = await flooded(MAX_SUBSCRIPTION_CELLS);
    const getTransaction = vi.spyOn(client, "getTransactionNoCache");
    const getCell = vi.spyOn(client, "getCell");
    await subscriptionStatus(client, d, r.sub, { openTx: h("0a"), account: "alice" });
    // cellOf spreads its cells over 10 transaction hashes; the opening is one of them.
    expect(getTransaction.mock.calls.length).toBeLessThanOrEqual(10);
    // The fake creating transaction pays payTo nothing: refused before its inputs are looked up.
    expect(getCell).not.toHaveBeenCalled();
  });

  it("lets the subscriber cancel past the cap, sweeping every cell", async () => {
    vi.spyOn(ccc.Transaction.prototype, "completeFeeBy").mockResolvedValue([0, false] as never);
    const n = MAX_SUBSCRIPTION_CELLS + 4;
    const subscriberLock = (await new ccc.SignerCkbPrivateKey(fakeClient([]).client, keys.subscriber).getRecommendedAddressObj()).script;
    const proof = cellOf(subscriberLock, 100n * CKB);
    const { r, client, sent } = await flooded(n, () => [proof]);
    const subscriber = new ccc.SignerCkbPrivateKey(client, keys.subscriber);
    vi.spyOn(subscriber, "findCells").mockImplementation(async function* () {
      yield proof;
    });
    expect(await cancelSubscription(subscriber, d, r.sub)).toMatchObject({ refunded: BigInt(n) * 173n * CKB });
    expect(sent[0].inputs.length).toBeGreaterThanOrEqual(n);
  });

  it("reads a bounded number of the charger's cells to pick a fee cell", async () => {
    vi.spyOn(ccc.Transaction.prototype, "completeFeeChangeToOutput").mockResolvedValue([0, true] as never);
    const r = await roles(fakeClient([]).client);
    const subCell = cellOf(subscriptionLock(d, r.sub), 500n * CKB);
    const gifts = Array.from({ length: 500 }, () => cellOf(r.chargerLock, 100n * CKB));
    const { client, sent } = fakeClient([subCell, cellOf(r.payToLock, 200n * CKB), ...gifts]);
    let read = 0;
    const find = client.findCellsByLock.bind(client);
    client.findCellsByLock = (async function* (lock: ccc.ScriptLike, ...rest: unknown[]) {
      for await (const c of (find as (...a: unknown[]) => AsyncGenerator<ccc.Cell>)(lock, ...rest)) {
        if (c.cellOutput.lock.eq(r.chargerLock)) read++;
        yield c;
      }
    }) as never;
    await chargeSubscription(new ccc.SignerCkbPrivateKey(client, keys.charger), d, r.sub, { payTo: r.payTo, topUp: true });
    expect(sent).toHaveLength(1);
    expect(read).toBeLessThanOrEqual(4 * MAX_SUBSCRIPTION_CELLS + 1);
  });
});

// Mentor review, tracker #47 (2 Nov): third-party cells pushing a subscription
// over MAX_SUBSCRIPTION_CELLS must be handled without cancelling and reopening.
describe("third-party cells over the cap, without cancelling", () => {
  const OPEN = h("0a");
  const PLANT = h("e5");
  const CHARGE = h("0d");
  const CLEAN = h("ce");

  async function setup(planted: number, opts: { history?: Touched[]; foreign?: number; noOwnerCell?: boolean } = {}) {
    const r = await roles(fakeClient([]).client);
    const lock = subscriptionLock(d, r.sub);
    const subscriberLock = (await r.subscriber.getRecommendedAddressObj()).script;
    const own = cellOf(subscriberLock, 1000n * CKB);
    const proof = cellOf(subscriberLock, 100n * CKB);
    const stranger = cellOf(ccc.Script.from({ ...r.payToLock, args: "0x" + "66".repeat(20) }), 5000n * CKB);
    const fee = cellOf(r.chargerLock, 100n * CKB);
    const payIn = cellOf(r.payToLock, 200n * CKB);
    const opening = ccc.Cell.from({ outPoint: { txHash: OPEN, index: 0 }, cellOutput: { lock, capacity: 500n * CKB }, outputData: "0x" });
    const plantedCells = Array.from({ length: planted }, (_, i) =>
      ccc.Cell.from({ outPoint: { txHash: PLANT, index: i }, cellOutput: { lock, capacity: 173n * CKB }, outputData: "0x" }),
    );
    // Cells of another kind (a type script of anyone's choosing) under the same lock.
    const foreignType = ccc.Script.from({ codeHash: h("99"), hashType: "type", args: "0x" });
    const foreign = Array.from({ length: opts.foreign ?? 0 }, (_, i) =>
      ccc.Cell.from({
        outPoint: { txHash: PLANT, index: 1000 + i },
        cellOutput: { lock, capacity: 300n * CKB, type: foreignType },
        outputData: "0x",
      }),
    );
    const unknownInput = ccc.Transaction.from({ inputs: [{ previousOutput: { txHash: h("dd"), index: 0 } }] });
    const txs: Record<string, ccc.Transaction> = {
      [OPEN]: ccc.Transaction.from({ inputs: [{ previousOutput: own.outPoint }] }),
      [PLANT]: ccc.Transaction.from({ inputs: [{ previousOutput: stranger.outPoint }] }),
      [CHARGE]: ccc.Transaction.from({ inputs: [{ previousOutput: own.outPoint }, { previousOutput: fee.outPoint }] }),
      // The subscriber's cleanup: owner mode, the subscriber's plain cell is the proof of ownership.
      [CLEAN]: ccc.Transaction.from({ inputs: [{ previousOutput: stranger.outPoint }, { previousOutput: proof.outPoint }] }),
    };
    // noOwnerCell: no plain cell under the subscriber's lock, so no owner sweep can prove ownership.
    const cells = [opening, ...plantedCells, ...foreign, ...(opts.noOwnerCell ? [] : [own, proof]), stranger, fee, payIn];
    const { client, sent } = fakeClient(cells, 900n, (hash) => txs[hash] ?? unknownInput, opts.history);
    const subscriber = new ccc.SignerCkbPrivateKey(client, keys.subscriber);
    vi.spyOn(subscriber, "findCells").mockImplementation(async function* () {
      yield proof;
    });
    vi.spyOn(ccc.Transaction.prototype, "completeFeeBy").mockResolvedValue([0, false] as never);
    vi.spyOn(ccc.Transaction.prototype, "completeFeeChangeToOutput").mockResolvedValue([0, true] as never);
    const commit = () => cells.splice(1, planted); // the cleanup committed: the planted cells are gone
    return { r, lock, client, sent, subscriber, opening, plantedCells, commit };
  }

  // Docs pass, 26 Nov: SessionBalanceReason names both subscription sweeps as raising no-owner-cell.
  describe("no plain cell under the subscriber's lock: reason no-owner-cell, nothing sent", () => {
    it("cancelSubscription", async () => {
      const { r, client, sent } = await setup(0, { noOwnerCell: true });
      const e = await cancelSubscription(new ccc.SignerCkbPrivateKey(client, keys.subscriber), d, r.sub).catch((x) => x);
      expect(e).toBeInstanceOf(SessionBalanceError);
      expect(e).toMatchObject({ reason: "no-owner-cell", message: "the owner needs one plain cell to prove ownership" });
      expect(sent).toHaveLength(0);
    });

    it("clearPlantedCells", async () => {
      const { r, client, sent } = await setup(3, { noOwnerCell: true });
      const e = await clearPlantedCells(new ccc.SignerCkbPrivateKey(client, keys.subscriber), d, { ...r.sub, openTx: OPEN }).catch((x) => x);
      expect(e).toBeInstanceOf(SessionBalanceError);
      expect(e).toMatchObject({ reason: "no-owner-cell" });
      expect(sent).toHaveLength(0);
    });
  });

  it("counts only cells of the subscription's own kind: cells under another type script never block it", async () => {
    const { r, client } = await setup(0, { foreign: 3 * MAX_SUBSCRIPTION_CELLS });
    expect((await findSubscriptionCells(client, d, r.sub)).cells).toHaveLength(1);
  });

  it("clearPlantedCells sweeps the planted cells back to the subscriber and leaves the subscription's own", async () => {
    const { r, client, sent, subscriber, opening, plantedCells, commit } = await setup(MAX_SUBSCRIPTION_CELLS + 4);
    await expect(findSubscriptionCells(client, d, r.sub)).rejects.toMatchObject({ reason: "too-many-cells" });

    const result = await clearPlantedCells(subscriber, d, { ...r.sub, openTx: OPEN });
    expect(result).toMatchObject({
      swept: MAX_SUBSCRIPTION_CELLS + 4,
      refunded: BigInt(MAX_SUBSCRIPTION_CELLS + 4) * 173n * CKB,
      more: false,
    });
    expect(result.txHash).toBe(sent[0].hash());
    const ins = sent[0].inputs.map((i) => i.previousOutput);
    expect(plantedCells.every((c) => ins.some((i) => i.eq(c.outPoint)))).toBe(true);
    expect(ins.some((i) => i.eq(opening.outPoint))).toBe(false);

    commit();
    const after = await findSubscriptionCells(client, d, r.sub);
    expect(after.cells.map((c) => c.outPoint.txHash)).toEqual([OPEN]);
  });

  it("keeps a cell the charger's charge made, and the opening without openTx (the subscriber's own transaction)", async () => {
    const { r, lock, client, sent, subscriber, opening } = await setup(3);
    const charged = ccc.Cell.from({ outPoint: { txHash: CHARGE, index: 1 }, cellOutput: { lock, capacity: 300n * CKB }, outputData: "0x" });
    const find = client.findCells.bind(client);
    client.findCells = (async function* (key: ccc.ClientIndexerSearchKeyLike, ...rest: unknown[]) {
      yield* (find as (...a: unknown[]) => AsyncGenerator<ccc.Cell>)(key, ...rest);
      if (ccc.Script.from(key.script).eq(lock)) yield charged;
    }) as never;
    const result = await clearPlantedCells(subscriber, d, r.sub);
    expect(result.swept).toBe(3);
    const ins = sent[0].inputs.map((i) => i.previousOutput);
    expect(ins.some((i) => i.eq(charged.outPoint) || i.eq(opening.outPoint))).toBe(false);
  });

  it("reads a bounded number of cells per call and says when more are left", async () => {
    const { r, client, subscriber } = await setup(5 * MAX_SUBSCRIPTION_CELLS);
    const getTransaction = vi.spyOn(client, "getTransactionNoCache");
    const result = await clearPlantedCells(subscriber, d, r.sub);
    expect(result.more).toBe(true);
    expect(result.swept).toBeLessThanOrEqual(4 * MAX_SUBSCRIPTION_CELLS);
    expect(result.swept).toBeGreaterThan(MAX_SUBSCRIPTION_CELLS);
    // One creating transaction for all the planted cells, one for the opening, and their inputs' ones.
    expect(getTransaction.mock.calls.length).toBeLessThanOrEqual(6);
  });

  // Review W6 L3: a cleanup of over MAX_PAYMENT_INPUTS (32) inputs would be dated as a charge.
  it("sweeps at most 30 planted cells per transaction, so the cleanup stays under 32 inputs", async () => {
    const { r, sent, subscriber } = await setup(40);
    const result = await clearPlantedCells(subscriber, d, { ...r.sub, openTx: OPEN });
    expect(result).toMatchObject({ swept: 30, more: true });
    expect(sent[0].inputs.length).toBeLessThanOrEqual(32);
  });

  it("marks its transaction in the subscriber's own witness, so a status does not take it for a cancel", async () => {
    const { r, sent, subscriber } = await setup(2);
    await clearPlantedCells(subscriber, d, { ...r.sub, openTx: OPEN });
    const subscriberLock = (await subscriber.getRecommendedAddressObj()).script;
    const client = subscriber.client;
    const mine: number[] = [];
    for (const [i, input] of sent[0].inputs.entries()) {
      if ((await client.getCell(input.previousOutput))?.cellOutput.lock.eq(subscriberLock)) mine.push(i);
    }
    expect(mine.length).toBeGreaterThan(0);
    expect(CLEAR_PLANTED_MEMO).toMatch(/^0x[0-9a-f]{64}$/);
    expect(sent[0].getWitnessArgsAt(mine[0])?.inputType).toBe(CLEAR_PLANTED_MEMO);
  });

  // Review W6 L1: past the scan, the cells read may all be planted, the own cell further on.
  it("sweeps the planted cells read even when the subscription's own cell lies past the scan", async () => {
    const { r, client, sent, subscriber, opening } = await setup(5 * MAX_SUBSCRIPTION_CELLS);
    const find = client.findCells.bind(client);
    client.findCells = (async function* (key: ccc.ClientIndexerSearchKeyLike, ...rest: unknown[]) {
      const all: ccc.Cell[] = [];
      for await (const c of (find as (...a: unknown[]) => AsyncGenerator<ccc.Cell>)(key, ...rest)) all.push(c);
      // The opening listed last, as after a charge re-created it: newer than every planted cell.
      yield* all.filter((c) => !c.outPoint.eq(opening.outPoint));
      yield* all.filter((c) => c.outPoint.eq(opening.outPoint));
    }) as never;
    const result = await clearPlantedCells(subscriber, d, { ...r.sub, openTx: OPEN });
    expect(result.more).toBe(true);
    expect(result.swept).toBeGreaterThan(0);
    expect(sent[0].inputs.some((i) => i.previousOutput.eq(opening.outPoint))).toBe(false);
  });

  it("does nothing without planted cells, refuses another signer, and refuses with no own cell left", async () => {
    const clean = await setup(0);
    expect(await clearPlantedCells(clean.subscriber, d, clean.r.sub)).toEqual({ swept: 0, refunded: 0n, more: false, nothingFound: true });
    expect(clean.sent).toHaveLength(0);
    await expect(clearPlantedCells(new ccc.SignerCkbPrivateKey(clean.client, keys.charger), d, clean.r.sub)).rejects.toThrow(
      /not the subscriber/,
    );
    await expect(clearPlantedCells(new ccc.SignerCkbPrivateKey(clean.client, keys.charger), d, clean.r.sub)).rejects.toMatchObject({
      reason: "wrong-signer",
    });
    const { r, client, subscriber, opening } = await setup(2);
    const find = client.findCells.bind(client);
    client.findCells = (async function* (key: ccc.ClientIndexerSearchKeyLike, ...rest: unknown[]) {
      for await (const c of (find as (...a: unknown[]) => AsyncGenerator<ccc.Cell>)(key, ...rest)) {
        if (!c.outPoint.eq(opening.outPoint)) yield c;
      }
    }) as never;
    await expect(clearPlantedCells(subscriber, d, r.sub)).rejects.toThrow(/cancel/);
  });

  it("does not delay the next charge: only the charger's spends date the last charge", async () => {
    const history: Touched[] = [
      { txHash: CLEAN, blockNumber: 995n, spent: true },
      { txHash: CHARGE, blockNumber: 900n, spent: true },
    ];
    const { r, client, sent } = await setup(0, { history });
    await chargeSubscription(new ccc.SignerCkbPrivateKey(client, keys.charger), d, r.sub, { payTo: r.payTo, topUp: true });
    expect(sent).toHaveLength(1);
  });

  // Review W6 M2: anyone can add transactions to the lock's history by creating
  // cells under it. Those must not use up the budget for the spends that matter.
  describe("a flooded transaction history (review W6 M2)", () => {
    const created = (n: number, blockNumber = 995n): Touched[] =>
      Array.from({ length: n }, (_, i) => ({ txHash: ("0x" + (0xa000 + i).toString(16).padStart(64, "0")) as ccc.Hex, blockNumber, spent: false }));
    const charge = (r: Awaited<ReturnType<typeof setup>>) =>
      chargeSubscription(new ccc.SignerCkbPrivateKey(r.client, keys.charger), d, r.r.sub, { payTo: r.r.payTo, topUp: true });

    it("transactions that only created cells do not count toward the spends read (64 + 1 of them)", async () => {
      const history = [...created(4 * MAX_SUBSCRIPTION_CELLS + 1), { txHash: CHARGE, blockNumber: 900n, spent: true }];
      const s = await setup(0, { history });
      await charge(s);
      expect(s.sent).toHaveLength(1);
    });

    it("an entry older than the window is never counted (the check comes first)", async () => {
      const spends: Touched[] = Array.from({ length: 4 * MAX_SUBSCRIPTION_CELLS }, () => ({ txHash: CLEAN, blockNumber: 995n, spent: true }));
      const s = await setup(0, { history: [...spends, { txHash: CHARGE, blockNumber: 900n, spent: true }] });
      await charge(s);
      expect(s.sent).toHaveLength(1);
    });

    it("still refuses, never stops short, past the budgets: spends, then created-only entries", async () => {
      const spends: Touched[] = Array.from({ length: 4 * MAX_SUBSCRIPTION_CELLS + 1 }, () => ({ txHash: CLEAN, blockNumber: 995n, spent: true }));
      const a = await setup(0, { history: [...spends, { txHash: CHARGE, blockNumber: 994n, spent: true }] });
      await expect(charge(a)).rejects.toMatchObject({ reason: "too-many-cells" });
      expect(a.sent).toHaveLength(0);
      const b = await setup(0, { history: [...created(MAX_CREATED_HISTORY + 1), { txHash: CHARGE, blockNumber: 994n, spent: true }] });
      await expect(charge(b)).rejects.toMatchObject({ reason: "too-many-cells" });
      expect(b.sent).toHaveLength(0);
    });
  });

  it("counts a spend it cannot tell apart as a charge", async () => {
    const history: Touched[] = [{ txHash: h("ee"), blockNumber: 995n, spent: true }];
    const { r, client, sent } = await setup(0, { history });
    await expect(
      chargeSubscription(new ccc.SignerCkbPrivateKey(client, keys.charger), d, r.sub, { payTo: r.payTo, topUp: true }),
    ).rejects.toThrow(/next charge in 15 blocks/);
    expect(sent).toHaveLength(0);
  });
});
