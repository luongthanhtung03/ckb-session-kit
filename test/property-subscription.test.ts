/**
 * Seeded property tests for the subscription changes of 2.5.0 (review, 1 Dec):
 *
 * 1. `chargesLeftOf` against a step-by-step model of `chargeSubscription`'s rule.
 * 2. `pickFreeCell` over random cells, pool-spent sets, unreachable nodes,
 *    cached cells and rejected (avoided) out points.
 * 3. `chargeSubscription`'s retry: "fee-busy" is retried exactly like
 *    "payout-busy", and a send that may have landed is never followed by another.
 *
 * fast-check is not a dependency, so these are seeded loops over the fuzz
 * harness's Rng. FUZZ_SEED / FUZZ_SCALE change the run; a failure names its seed.
 */
import { ccc } from "@ckb-ccc/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MAX_POOL_CHECKS, pickFreeCell, SendOutcomeUnknownError, SessionBalanceError } from "../src/onchain.js";
import { chargesLeftOf, chargeSubscription, subscriptionLock, type Subscription } from "../src/subscription.js";
import { codeCellAt, TEST_DEPLOYMENT as d } from "./fixtures/deployment.js";
import { CKB, Rng, SCALE, SEED } from "./fuzz/harness.js";

afterEach(() => vi.restoreAllMocks());

const h = (b: string) => ("0x" + b.repeat(32)) as ccc.Hex;
const PERIOD = 20n;
const keys = { subscriber: h("51"), charger: h("c1") };
const key = (c: ccc.Cell) => ccc.hexFrom(c.outPoint.toBytes());
const runs = (n: number) => Math.max(1, Math.round(n * SCALE));

let serial = 0;
const cellOf = (lock: ccc.Script, capacity: bigint) => {
  serial++;
  return ccc.Cell.from({
    outPoint: { txHash: ("0x" + serial.toString(16).padStart(64, "0")) as ccc.Hex, index: serial % 7 },
    cellOutput: { lock, capacity },
    outputData: "0x",
  });
};

/** A testnet client whose chain is `cells`, every one born at block 900, the tip at 1000. */
function fakeClient(cells: ccc.Cell[]) {
  const client = Object.assign(new ccc.ClientPublicTestnet(), {
    async *findCellsByLock(lock: ccc.ScriptLike) {
      for (const c of cells) if (c.cellOutput.lock.eq(ccc.Script.from(lock))) yield c;
    },
    async *findCells(k: ccc.ClientIndexerSearchKeyLike) {
      const key = ccc.ClientIndexerSearchKey.from(k);
      for (const c of cells) {
        if (!c.cellOutput.lock.eq(key.script)) continue;
        const range = key.filter?.scriptLenRange;
        const len = c.cellOutput.type ? c.cellOutput.type.occupiedSize : 0;
        if (key.filter?.script || (range && (len < range[0] || len >= range[1]))) continue;
        yield c;
      }
    },
    async *findTransactionsByLock() {},
    getCellLive: async (op: ccc.OutPointLike) => cells.find((c) => c.outPoint.eq(ccc.OutPoint.from(op))) ?? codeCellAt(op),
    getCell: async (op: ccc.OutPointLike) => cells.find((c) => c.outPoint.eq(ccc.OutPoint.from(op))),
    getTip: async () => 1000n,
    getTransactionNoCache: async () => ({ blockNumber: 900n, status: "committed", transaction: ccc.Transaction.default() }),
    sendTransaction: async (tx: ccc.Transaction) => tx.hash(),
  });
  return client as unknown as ccc.Client;
}

async function roles(client: ccc.Client) {
  const subscriber = new ccc.SignerCkbPrivateKey(client, keys.subscriber);
  const charger = new ccc.SignerCkbPrivateKey(client, keys.charger);
  const payToLock = ccc.Script.from({ ...(await client.getKnownScript(ccc.KnownScript.AnyoneCanPay)), args: "0x" + "77".repeat(20) });
  const payTo = ccc.Address.fromScript(payToLock, client).toString();
  const chargerLock = (await charger.getRecommendedAddressObj()).script;
  const sub: Subscription = {
    subscriberLockHash: (await subscriber.getRecommendedAddressObj()).script.hash(),
    chargerLockHash: chargerLock.hash(),
    payToLockHash: payToLock.hash(),
    price: 10n * CKB,
    periodBlocks: PERIOD,
  };
  return { payTo, payToLock, chargerLock, sub };
}

// ---------------------------------------------------------------------------
// 1. chargesLeftOf

/**
 * The reference: chargeSubscription's rule, one charge at a time. A charge takes
 * one price from the whole balance and is made only if what is left is nothing
 * or at least a cell (`cellSize`); otherwise it is refused and the rest comes
 * back on cancel. Runs of charges that clearly leave over a cell plus a price are
 * skipped in one step (each of them is allowed), so a 1-shannon price stays fast.
 */
function chargesModel(balance: bigint, price: bigint, cellSize: bigint): bigint {
  let b = balance;
  let n = 0n;
  for (;;) {
    if (b >= cellSize + 2n * price) {
      const m = (b - cellSize) / price - 1n; // every state b - price .. b - m*price is >= cellSize + price
      b -= m * price;
      n += m;
      continue;
    }
    const change = b - price;
    if (change === 0n || change >= cellSize) {
      b = change;
      n++;
      continue;
    }
    return n;
  }
}

/** The token rule: each charge takes one price of tokens while the cell holds one (all CKB stays). */
function tokenChargesModel(tokens: bigint, price: bigint): bigint {
  let n = 0n;
  for (let t = tokens; t >= price; t -= price) n++;
  return n;
}

describe("chargesLeftOf (property)", () => {
  // Invariant: for every reachable balance (0, or at least one cell: every cell
  // under the lock holds at least its own size) and every positive price,
  // chargesLeftOf(balance) is the number of charges chargeSubscription makes one
  // after another from that balance before it refuses, and after each charge it
  // is exactly one less (it counts down to 0 with the real charges).
  it("equals the step-by-step model over random balances and prices, edges included", async () => {
    const { sub } = await roles(fakeClient([]));
    const lock = subscriptionLock(d, sub);
    const cellSize = ccc.CellOutput.from({ lock }, "0x").capacity;
    expect(cellSize).toBe(153n * CKB);
    const anchors = [1n, CKB, 61n * CKB, cellSize - 1n, cellSize, cellSize + 1n, 2n * cellSize, 1000n * CKB];
    const rng = new Rng(SEED + 1);
    const kinds = new Map<string, number>();
    for (let i = 0; i < runs(20_000); i++) {
      const price = rng.edgy(1n, 2000n * CKB, anchors);
      const k = rng.big(0n, rng.bool(0.5) ? 5n : 400n);
      const shape = rng.pick(["multiple", "cell+multiple", "near", "random"] as const);
      let balance =
        shape === "multiple"
          ? k * price
          : shape === "cell+multiple"
            ? cellSize + k * price
            : shape === "near"
              ? k * price + rng.pick([-1n, 1n, -cellSize, cellSize - 1n, cellSize + 1n])
              : rng.big(0n, 100_000n * CKB);
      if (balance > 0n && balance < cellSize) balance = rng.bool() ? 0n : cellSize; // unreachable: no cell holds less
      if (balance < 0n) balance = 0n;
      const want = chargesModel(balance, price, cellSize);
      const got = chargesLeftOf({ ...sub, price }, lock, balance, 0n);
      if (got !== want) throw new Error(`seed ${SEED + 1} run ${i}: price ${price}, balance ${balance}: chargesLeftOf ${got}, model ${want}`);
      // Counting down: one charge later, one less (when a charge was possible).
      if (want > 0n) {
        const after = balance - price;
        expect(chargesLeftOf({ ...sub, price }, lock, after, 0n)).toBe(want - 1n);
      }
      const tag = `${price >= cellSize ? "price>=cell" : "price<cell"} ${balance % price === 0n ? "exact" : "inexact"}`;
      kinds.set(tag, (kinds.get(tag) ?? 0) + 1);
    }
    // Every region was reached, the exact multiples above the 153 CKB edge (L1) among them.
    for (const tag of ["price>=cell exact", "price>=cell inexact", "price<cell exact", "price<cell inexact"]) {
      expect(kinds.get(tag) ?? 0).toBeGreaterThan(50);
    }
  });

  it("at the 153 CKB edge, shannon by shannon", async () => {
    const { sub } = await roles(fakeClient([]));
    const lock = subscriptionLock(d, sub);
    const cellSize = 153n * CKB;
    for (let dp = -3n; dp <= 3n; dp++) {
      const price = cellSize + dp;
      for (let k = 0n; k <= 6n; k++) {
        for (let db = -2n; db <= 2n; db++) {
          let balance = k * price + db;
          if (balance > 0n && balance < cellSize) continue;
          if (balance < 0n) balance = 0n;
          expect(chargesLeftOf({ ...sub, price }, lock, balance, 0n), `price ${price} balance ${balance}`).toBe(chargesModel(balance, price, cellSize));
        }
      }
    }
    // The L1 case itself: an exact multiple of a price of 153 CKB or more pays every price.
    expect(chargesLeftOf({ ...sub, price: cellSize }, lock, 4n * cellSize, 0n)).toBe(4n);
    expect(chargesLeftOf({ ...sub, price: cellSize - 1n }, lock, 4n * (cellSize - 1n), 0n)).toBe(chargesModel(4n * (cellSize - 1n), cellSize - 1n, cellSize));
  });

  it("token subscriptions: tokens / price, whatever the CKB balance", async () => {
    const { sub } = await roles(fakeClient([]));
    const lock = subscriptionLock(d, sub);
    const token = { type: { codeHash: h("ab"), hashType: "type" as const, args: "0x" as ccc.Hex } };
    const rng = new Rng(SEED + 2);
    for (let i = 0; i < runs(5_000); i++) {
      const price = rng.edgy(1n, (1n << 128n) - 1n, [1n, 1000n, 1n << 64n]);
      // At most 1000 prices, so the model can count one charge at a time.
      const most = price * 1000n > (1n << 128n) - 1n ? (1n << 128n) - 1n : price * 1000n;
      const tokens = rng.bool(0.3) ? price * rng.big(0n, 10n) : rng.edgy(0n, most, [price - 1n, price, price + 1n, 2n * price]);
      const ckb = rng.big(0n, 10_000n * CKB);
      expect(chargesLeftOf({ ...sub, price, token }, lock, ckb, tokens)).toBe(tokenChargesModel(tokens, price));
    }
  });

  // The model above is only as good as its reading of chargeOnce: check it against
  // the real chargeSubscription for random (small) cases, charging until refused.
  it("the model agrees with the real chargeSubscription (random small cases)", async () => {
    vi.spyOn(ccc.Transaction.prototype, "completeFeeChangeToOutput").mockResolvedValue([0, true] as never);
    const r = await roles(fakeClient([]));
    const cellSize = 153n * CKB;
    const rng = new Rng(SEED + 3);
    for (let i = 0; i < runs(12); i++) {
      const price = rng.pick([rng.big(100n * CKB, 400n * CKB), cellSize + rng.pick([-1n, 0n, 1n]), rng.big(1n * CKB, 60n * CKB)]);
      const balance = rng.pick([price * rng.big(1n, 4n), cellSize + price * rng.big(0n, 4n) + rng.big(0n, 2n * CKB), rng.big(cellSize, 900n * CKB)]);
      if (balance < cellSize || balance / price > 12n) continue;
      const sub = { ...r.sub, price };
      const lock = subscriptionLock(d, sub);
      let made = 0n;
      for (let left = balance; left > 0n; ) {
        const client = fakeClient([cellOf(lock, left), cellOf(r.payToLock, 200n * CKB), cellOf(r.chargerLock, 100n * CKB)]);
        let sent: ccc.Transaction | undefined;
        client.sendTransaction = (async (tx: ccc.TransactionLike) => ((sent = ccc.Transaction.from(tx)), sent.hash())) as never;
        const ok = await chargeSubscription(new ccc.SignerCkbPrivateKey(client, keys.charger), d, sub, { payTo: r.payTo, topUp: true }).then(
          () => true,
          (e: unknown) => (expect(e).toBeInstanceOf(SessionBalanceError), false),
        );
        if (!ok) break;
        made++;
        left = sent!.outputs.filter((o) => o.lock.eq(lock)).reduce((t, o) => t + o.capacity, 0n);
      }
      expect(made, `price ${price}, balance ${balance}`).toBe(chargesModel(balance, price, cellSize));
      expect(chargesLeftOf(sub, lock, balance, 0n)).toBe(made);
    }
  });
});

// ---------------------------------------------------------------------------
// 2. pickFreeCell

/**
 * "unseen": reads not live, and the node does not know the transaction that made
 * it (another node behind a load-balanced URL holds it). For one of this client's
 * own pending (cached) outputs that proves nothing; for a confirmed cell it is spent.
 * The mock answers get_transaction "pending" for every other cell: on one node, a
 * pool transaction can only spend an output whose transaction that node holds, so
 * a cell both spent and unknown to the node is not generated (a mismatch between
 * nodes cannot be shown by a unit test).
 */
type State = "free" | "spent" | "unreachable" | "unseen";

/** A client for pickFreeCell alone: the pool check by state, and CCC's cache listing `cached`. */
function poolClient(states: Map<string, State>, cached: ccc.Cell[], asked: ccc.Hex[], txAsked: ccc.Hex[] = []) {
  const byTx = new Map([...states].map(([k, s]) => [ccc.OutPoint.fromBytes(k).txHash, s]));
  return {
    cache: {
      async *findCells() {
        for (const c of cached) yield c;
      },
    },
    getCellLive: async (op: ccc.OutPointLike, _withData: boolean, includeTxPool: boolean) => {
      expect(includeTxPool).toBe(true);
      const k = ccc.hexFrom(ccc.OutPoint.from(op).toBytes());
      asked.push(k);
      const s = states.get(k);
      if (s === "unreachable") throw new Error("connection refused");
      return s === "free" ? ({} as ccc.Cell) : undefined;
    },
    getTransactionNoCache: async (hash: ccc.HexLike) => {
      const tx = ccc.hexFrom(hash);
      txAsked.push(tx);
      return byTx.get(tx) === "unseen" ? undefined : { status: "pending" };
    },
  } as unknown as ccc.Client;
}

class Busy extends Error {}

describe("pickFreeCell (property)", () => {
  const lock = ccc.Script.from({ codeHash: h("11"), hashType: "type", args: "0x" });

  /**
   * One random case: n cells, each free, spent in the pool or not answerable,
   * some cached (this client's pending outputs), some named by a rejection.
   * Returns what was picked (or "busy") and the case.
   */
  async function oneCase(rng: Rng) {
    const n = rng.pick([0, 1, 2, 3, 4, 4, 5, 6, 9, 16]);
    const cells = Array.from({ length: n }, () => cellOf(lock, 100n * CKB));
    const pSpent = rng.pick([0, 0.3, 0.7, 1]);
    const pUnreachable = rng.pick([0, 0, 0.2, 1]);
    const pUnseen = rng.pick([0, 0, 0.3, 1]); // of the cells not free
    const states = new Map<string, State>(
      cells.map((c) => [
        key(c),
        rng.bool(pUnreachable) ? "unreachable" : rng.bool(pSpent) ? (rng.bool(pUnseen) ? "unseen" : "spent") : "free",
      ]),
    );
    const avoid = new Set(cells.filter(() => rng.bool(rng.pick([0, 0.3, 1]))).map(key));
    const cached = cells.filter(() => rng.bool(rng.pick([0.25, 0.25, 1])));
    const asked: ccc.Hex[] = [];
    const txAsked: ccc.Hex[] = [];
    vi.spyOn(Math, "random").mockImplementation(() => rng.float());
    const picked = await pickFreeCell(poolClient(states, cached, asked, txAsked), lock, cells, avoid, () => new Busy()).catch(
      (e: unknown) => {
        if (e instanceof Busy) return "busy" as const;
        throw e;
      },
    );
    vi.restoreAllMocks();
    return { cells, states, avoid, cached, asked, txAsked, picked };
  }

  // Invariants, with U the cells no rejection named (not in `avoid`):
  // - no cells: undefined; U empty: busy, and the node is not asked.
  // - never a cell in `avoid`; never a cell the pool check called spent.
  // - at most MAX_POOL_CHECKS cells asked, all from U, uncached ones before cached ones.
  // - a free cell asked about wins over an unreachable one, and either over an unasked one.
  // - |U| <= MAX_POOL_CHECKS (every candidate asked): busy exactly when every
  //   candidate is taken (spent in the pool, or unseen and confirmed); otherwise
  //   never a taken cell.
  // - |U| > MAX_POOL_CHECKS: never busy. When every cell asked reads not live an
  //   unasked one is taken, which may itself be spent (documented: the send is
  //   refused and retried with that cell avoided).
  // - with nothing free, unreachable or unasked: a cached (own pending) cell the
  //   node does not know the transaction of, never a spent or confirmed one; and
  //   get_transaction is asked only then, only about cached cells asked about.
  it("never returns an avoided or pool-spent cell it checked; busy exactly when every candidate is excluded", async () => {
    const rng = new Rng(SEED + 4);
    let busy = 0;
    let picks = 0;
    let unseenPicks = 0;
    for (let i = 0; i < runs(4_000); i++) {
      const { cells, states, avoid, cached, asked, txAsked, picked } = await oneCase(rng);
      const where = `seed ${SEED + 4} run ${i}`;
      const usable = cells.filter((c) => !avoid.has(key(c)));
      if (!cells.length) {
        expect(picked, where).toBeUndefined();
        continue;
      }
      if (!usable.length) {
        expect(picked, where).toBe("busy");
        expect(asked, where).toHaveLength(0);
        busy++;
        continue;
      }
      expect(asked.length, where).toBe(Math.min(MAX_POOL_CHECKS, usable.length));
      expect(new Set(asked).size, where).toBe(asked.length);
      for (const k of asked) expect(avoid.has(k), where).toBe(false);
      const isCached = new Set(cached.map(key));
      const uncachedUsable = usable.filter((c) => !isCached.has(key(c))).length;
      // Uncached cells are asked about first.
      asked.forEach((k, j) => expect(isCached.has(k), where).toBe(j >= uncachedUsable));
      const askedStates = asked.map((k) => states.get(k)!);
      const taken = (k: ccc.Hex) => states.get(k) === "spent" || (states.get(k) === "unseen" && !isCached.has(k));
      const notLive = askedStates.every((s) => s === "spent" || s === "unseen");
      // get_transaction: only when every cell asked reads not live and none is left unasked, only about cached ones.
      const txOf = (k: string) => ccc.OutPoint.fromBytes(k).txHash;
      const askedCachedNotLive = asked.filter((k) => isCached.has(k) && states.get(k) !== "free");
      if (notLive && usable.length <= MAX_POOL_CHECKS) {
        expect(new Set(txAsked), where).toEqual(new Set(askedCachedNotLive.map(txOf)));
      } else {
        expect(txAsked, where).toHaveLength(0);
      }
      if (usable.length <= MAX_POOL_CHECKS) {
        const allTaken = usable.every((c) => taken(key(c)));
        expect(picked === "busy", where).toBe(allTaken);
        if (allTaken) {
          busy++;
          continue;
        }
      } else {
        expect(picked, where).not.toBe("busy");
      }
      picks++;
      const k = key(picked as ccc.Cell);
      expect(avoid.has(k), where).toBe(false);
      expect(cells.some((c) => key(c) === k), where).toBe(true);
      if (askedStates.includes("free")) {
        expect(states.get(k), where).toBe("free");
        expect(asked.includes(k), where).toBe(true);
      } else if (askedStates.includes("unreachable")) {
        expect(states.get(k), where).toBe("unreachable");
        expect(asked.includes(k), where).toBe(true);
      } else if (usable.length > MAX_POOL_CHECKS) {
        // Every cell asked about reads not live: an unasked one, never one asked about.
        expect(asked.includes(k), where).toBe(false);
      } else {
        // Nothing unasked: an own pending output the node does not know the transaction of.
        expect(asked.includes(k), where).toBe(true);
        expect(isCached.has(k), where).toBe(true);
        expect(states.get(k), where).toBe("unseen");
        unseenPicks++;
      }
    }
    expect(busy).toBeGreaterThan(50);
    expect(picks).toBeGreaterThan(500);
    expect(unseenPicks).toBeGreaterThan(20);
  });

  // Invariant: over many shuffles, every eligible cell (not avoided, not spent in
  // the pool) is picked at least once, so charges at the same moment spread over
  // the cells; with every candidate spent and some never asked, each unasked one.
  it("picks every eligible cell at least once over many seeds", async () => {
    const rng = new Rng(SEED + 5);
    for (let t = 0; t < runs(40); t++) {
      const n = rng.int(1, 10);
      const cells = Array.from({ length: n }, () => cellOf(lock, 100n * CKB));
      const states = new Map<string, State>(cells.map((c) => [key(c), rng.bool(0.4) ? "spent" : "free"]));
      const avoid = new Set(cells.filter(() => rng.bool(0.2)).map(key));
      const usable = cells.filter((c) => !avoid.has(key(c)));
      const free = usable.filter((c) => states.get(key(c)) === "free");
      // No cache here: with cached cells, an uncached free cell always sits ahead of them.
      const seen = new Map<string, number>();
      for (let i = 0; i < 300; i++) {
        vi.spyOn(Math, "random").mockImplementation(() => rng.float());
        const picked = await pickFreeCell(poolClient(states, [], []), lock, cells, avoid, () => new Busy()).catch((e: unknown) => {
          if (e instanceof Busy) return undefined;
          throw e;
        });
        vi.restoreAllMocks();
        if (picked) seen.set(key(picked), (seen.get(key(picked)) ?? 0) + 1);
      }
      const where = `seed ${SEED + 5} case ${t}: ${n} cells, ${usable.length} usable, ${free.length} free`;
      if (free.length) {
        for (const c of free) expect(seen.get(key(c)) ?? 0, where).toBeGreaterThan(0);
        // With every candidate asked, only free cells are ever taken; with more, the
        // cells asked can all be spent and an unasked (maybe spent) one is taken.
        if (usable.length <= MAX_POOL_CHECKS) for (const k of seen.keys()) expect(states.get(k), where).toBe("free");
      } else if (usable.length > MAX_POOL_CHECKS) {
        // Every candidate spent but some never asked: one of the unasked is taken, each of them at some point.
        for (const c of usable) expect(seen.get(key(c)) ?? 0, where).toBeGreaterThan(0);
      } else {
        expect(seen.size, where).toBe(0);
      }
    }
  });
});

// ---------------------------------------------------------------------------
// 3. chargeSubscription's retry

type Attempt =
  | "payout-busy" // the only payout cell is spent in the pool: nothing sent
  | "fee-busy" // every fee cell is spent in the pool: nothing sent
  | "dead" // sent; refused, Dead naming the fee cell; the node does not know the hash
  | "rbf" // sent; refused for a conflict in the pool; the node does not know the hash
  | "lost-unknown" // sent; the reply lost, and the status cannot be looked up: SendOutcomeUnknownError
  | "lost-landed" // sent; the reply lost, but the node has it pending: success
  | "refused-other" // sent; refused for another reason: thrown at once
  | "ok"; // sent and taken

const FEE_CELLS = 4; // at most MAX_POOL_CHECKS: with every one spent, pickFreeCell says fee-busy

/**
 * Runs chargeSubscription with each attempt's outcome scripted. An attempt is
 * one chargeOnce, counted by its tip read (one per attempt).
 */
async function scripted(script: Attempt[], attempts: number) {
  vi.spyOn(ccc.Transaction.prototype, "completeFeeChangeToOutput").mockResolvedValue([0, true] as never);
  vi.spyOn(Math, "random").mockReturnValue(0.5);
  const r = await roles(fakeClient([]));
  const payout = cellOf(r.payToLock, 200n * CKB);
  const fees = Array.from({ length: FEE_CELLS }, () => cellOf(r.chargerLock, 100n * CKB));
  const client = fakeClient([cellOf(subscriptionLock(d, r.sub), 500n * CKB), payout, ...fees]);
  const pool = new Set<string>();
  let attempt = 0;
  let now: Attempt = "ok";
  const live = client.getCellLive.bind(client);
  client.getTip = (async () => {
    now = script[attempt++] ?? "ok";
    pool.clear();
    if (now === "payout-busy") pool.add(key(payout));
    if (now === "fee-busy") fees.forEach((c) => pool.add(key(c)));
    return 1000n;
  }) as never;
  client.getCellLive = (async (op: ccc.OutPointLike, withData?: boolean, includeTxPool?: boolean) =>
    includeTxPool && pool.has(ccc.hexFrom(ccc.OutPoint.from(op).toBytes())) ? undefined : live(op, withData, includeTxPool)) as never;
  const sends: Attempt[] = [];
  client.sendTransaction = (async (tx: ccc.TransactionLike) => {
    const t = ccc.Transaction.from(tx);
    sends.push(now);
    const fee = ccc.hexFrom(t.inputs[t.inputs.length - 1].previousOutput.toBytes());
    if (now === "dead") throw new Error(`TransactionFailedToResolve: Resolve failed Dead(OutPoint(${fee}))`);
    if (now === "rbf") {
      throw new ccc.ErrorClientRBFRejected(
        { message: "PoolRejectedRBF", code: -1111, data: 'RBFRejected("current fee is 1000, expect it to >= 2000 to replace old txs")' },
        1000n,
        2000n,
      );
    }
    if (now === "lost-unknown" || now === "lost-landed") throw new Error("socket hang up");
    if (now === "refused-other") throw new Error("PoolRejectedTransactionByMinFeeRate");
    return t.hash();
  }) as never;
  client.getTransaction = (async () => {
    if (now === "lost-unknown") throw new Error("connection refused");
    if (now === "lost-landed") return { status: "pending" };
    return undefined;
  }) as never;
  const clears = vi.spyOn(client.cache, "clear");
  const result = await chargeSubscription(new ccc.SignerCkbPrivateKey(client, keys.charger), d, r.sub, {
    payTo: r.payTo,
    topUp: true,
    retry: { attempts, delayMs: 0 },
  }).then(
    (hash) => ({ hash }),
    (error: unknown) => ({ error }),
  );
  return { result, attempts: attempt, sends, clears: clears.mock.calls.length };
}

/** What chargeSubscription must do with a script: rebuildOnDeadInputs's documented rule. */
function retryModel(script: Attempt[], attempts: number) {
  const retryable = new Set<Attempt>(["payout-busy", "fee-busy", "dead", "rbf"]);
  const sent = new Set<Attempt>(["dead", "rbf", "lost-unknown", "lost-landed", "refused-other", "ok"]);
  const sends: Attempt[] = [];
  for (let i = 0; ; i++) {
    const a = script[i] ?? "ok";
    if (sent.has(a)) sends.push(a);
    if (a === "ok" || a === "lost-landed") return { attempts: i + 1, sends, outcome: "ok" as const };
    if (!retryable.has(a) || i + 1 >= attempts) return { attempts: i + 1, sends, outcome: a };
  }
}

describe("chargeSubscription retries fee-busy like payout-busy (property)", () => {
  it("fee-busy and payout-busy: the same attempts, cache clears and final reason, nothing sent", async () => {
    for (const attempts of [1, 2, 3, 4]) {
      const fee = await scripted(Array(attempts).fill("fee-busy"), attempts);
      const payout = await scripted(Array(attempts).fill("payout-busy"), attempts);
      for (const [run, reason] of [
        [fee, "fee-busy"],
        [payout, "payout-busy"],
      ] as const) {
        expect(run.attempts, `${reason}, ${attempts} attempts`).toBe(attempts);
        expect(run.clears).toBe(attempts - 1);
        expect(run.sends).toHaveLength(0);
        expect("error" in run.result && run.result.error).toBeInstanceOf(SessionBalanceError);
        expect("error" in run.result && run.result.error).toMatchObject({ reason });
      }
      expect(fee.attempts).toBe(payout.attempts);
      expect(fee.clears).toBe(payout.clears);
    }
  });

  it("once the pool frees the cell, the retry sends exactly once, for either kind", async () => {
    for (const kind of ["fee-busy", "payout-busy"] as const) {
      for (let busyFor = 1; busyFor <= 3; busyFor++) {
        const run = await scripted(Array(busyFor).fill(kind), 4);
        expect(run.attempts).toBe(busyFor + 1);
        expect(run.sends).toEqual(["ok"]);
        expect("hash" in run.result).toBe(true);
      }
    }
  });

  it("a send whose outcome is unknown is never retried, also after a fee-busy", async () => {
    for (const script of [["lost-unknown"], ["fee-busy", "lost-unknown"], ["payout-busy", "fee-busy", "lost-unknown"]] as Attempt[][]) {
      const run = await scripted(script, 6);
      expect(run.sends).toEqual(["lost-unknown"]);
      expect(run.attempts).toBe(script.length);
      expect("error" in run.result && run.result.error).toBeInstanceOf(SendOutcomeUnknownError);
    }
  });

  // Invariant: for any sequence of outcomes, chargeSubscription follows the
  // documented rule (busy, Dead and RBF are retried up to `attempts`; anything
  // else is final), and after a send that may have landed (taken, landed with a
  // lost reply, or unknown) nothing more is sent: never two charges.
  it("random outcome sequences follow the rule and never send after a send that may have landed", async () => {
    const rng = new Rng(SEED + 6);
    const all: Attempt[] = ["payout-busy", "fee-busy", "fee-busy", "dead", "rbf", "lost-unknown", "lost-landed", "refused-other", "ok"];
    const mayHaveLanded = new Set<Attempt>(["lost-unknown", "lost-landed", "ok"]);
    for (let i = 0; i < runs(60); i++) {
      const attempts = rng.int(1, FEE_CELLS); // Dead names a fee cell each time: FEE_CELLS - 1 can be avoided
      const script = Array.from({ length: attempts }, () => rng.pick(all));
      const run = await scripted(script, attempts);
      const want = retryModel(script, attempts);
      const where = `seed ${SEED + 6} run ${i}: ${script.join(",")} (${attempts} attempts)`;
      expect(run.attempts, where).toBe(want.attempts);
      expect(run.sends, where).toEqual(want.sends);
      expect(run.clears, where).toBe(want.attempts - 1);
      const landed = run.sends.findIndex((s) => mayHaveLanded.has(s));
      if (landed >= 0) expect(landed, where).toBe(run.sends.length - 1);
      if (want.outcome === "ok") expect("hash" in run.result, where).toBe(true);
      else {
        const e = "error" in run.result ? run.result.error : undefined;
        if (want.outcome === "lost-unknown") expect(e, where).toBeInstanceOf(SendOutcomeUnknownError);
        else if (want.outcome === "fee-busy" || want.outcome === "payout-busy") expect(e, where).toMatchObject({ reason: want.outcome });
        else expect(e, where).toBeInstanceOf(Error);
        if (want.outcome !== "lost-unknown") expect(e, where).not.toBeInstanceOf(SendOutcomeUnknownError);
      }
    }
  });
});
