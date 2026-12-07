/**
 * Payout cell contention (mentor review, tracker #47, 2 Nov). Readers paying at
 * the same moment compete for the creator's anyone-can-pay cells: each top-up
 * consumes one. A payment now prefers a confirmed cell that no transaction in
 * the node's pool spends, retries a bounded number of times with backoff when
 * the node refuses it for a spent cell (picking another each time), and never
 * retries a send whose outcome is unknown. `createPayoutCells` gives a creator
 * more cells to spread payments over. Mocked chain; the CCC client is real, only
 * its *NoCache RPC calls are replaced.
 */
import { ccc } from "@ckb-ccc/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TESTNET_DEPLOYMENT as d } from "../src/lock.js";
import {
  cachedCells,
  collect,
  createPayoutCells,
  DEFAULT_RETRY,
  keyLockOf,
  MAX_PAYOUT_CELLS,
  MAX_POOL_CHECKS,
  pickPayoutCell,
  poolConflict,
  rebuildOnDeadInputs,
  SendOutcomeUnknownError,
  SessionBalanceError,
  sessionLockOf,
  spendInSession,
  withoutDeadCached,
  type OnChainBinding,
} from "../src/onchain.js";
import { createSession, SessionPolicyError } from "../src/session.js";

const CKB = 100_000_000n;
const h = (b: string) => ("0x" + b.repeat(32)) as ccc.Hex;
const key = (op: ccc.OutPointLike) => ccc.hexFrom(ccc.OutPoint.from(op).toBytes());

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

/**
 * A chain the tests edit: committed live cells (what the indexer lists), the out
 * points a transaction in the node's pool spends, and get_transaction's answers.
 * `get_live_cell` with `include_tx_pool` answers a pool-spent cell as dead, as
 * CKB's tx-pool does (PoolCell with rbf false).
 */
function fakeChain(client: ccc.ClientPublicTestnet) {
  const chain = {
    live: [] as ccc.Cell[],
    pool: new Set<string>(),
    txs: new Map<string, ccc.ClientTransactionResponseLike>(),
    poolChecks: 0,
  };
  const c = client as unknown as Record<string, unknown>;
  // The indexer's filter, as CKB applies it to a lock search: the type script by
  // prefix and by its length (33 + args bytes), and the data's length.
  c.findCellsPagedNoCache = async (k: ccc.ClientIndexerSearchKeyLike) => {
    const key = ccc.ClientIndexerSearchKey.from(k);
    const f = key.filter;
    const inRange = (n: number, r?: [ccc.Num, ccc.Num]) => !r || (BigInt(n) >= r[0] && BigInt(n) < r[1]);
    const cells = chain.live.filter((x) => {
      if (!x.cellOutput.lock.eq(key.script)) return false;
      const type = x.cellOutput.type;
      if (f?.script && !(type && type.codeHash === f.script.codeHash && type.hashType === f.script.hashType && type.args.startsWith(f.script.args))) {
        return false;
      }
      return inRange(type ? type.occupiedSize : 0, f?.scriptLenRange) && inRange(ccc.bytesFrom(x.outputData).length, f?.outputDataLenRange);
    });
    return { cells, lastCursor: "0x" };
  };
  c.getCellLiveNoCache = async (op: ccc.OutPointLike, _withData?: boolean, includeTxPool?: boolean) => {
    if (includeTxPool) {
      chain.poolChecks++;
      if (chain.pool.has(key(op))) return undefined;
    }
    return chain.live.find((x) => x.outPoint.eq(ccc.OutPoint.from(op)));
  };
  c.getTransactionNoCache = async (hash: ccc.HexLike) => {
    const r = chain.txs.get(ccc.hexFrom(hash));
    return r && ccc.ClientTransactionResponse.from(r);
  };
  return chain;
}

const cell = (txHash: ccc.Hex, index: number, lock: ccc.Script, capacity: bigint) =>
  ccc.Cell.from({ outPoint: { txHash, index }, cellOutput: { lock, capacity }, outputData: "0x" });

async function acpLock(client: ccc.Client, byte = "44") {
  const acp = await client.getKnownScript(ccc.KnownScript.AnyoneCanPay);
  return ccc.Script.from({ codeHash: acp.codeHash, hashType: acp.hashType, args: "0x" + byte.repeat(20) });
}

/** A session that pays a creator's anyone-can-pay address with `topUp`, over `payout` cells. */
async function paying(payout: number) {
  const client = new ccc.ClientPublicTestnet();
  const chain = fakeChain(client);
  const s = await client.getKnownScript(ccc.KnownScript.Secp256k1Blake160);
  const ownerLock = ccc.Script.from({ codeHash: s.codeHash, hashType: s.hashType, args: "0x" + "11".repeat(20) });
  const creator = await acpLock(client);
  const to = ccc.Address.fromScript(creator, client).toString();
  const session = createSession({ expiresAt: new Date(Date.now() + 3_600_000), scope: { maxPerTx: 100n * CKB } });
  const binding: OnChainBinding = {
    ownerLock: { codeHash: ownerLock.codeHash, hashType: ownerLock.hashType, args: ownerLock.args },
    minInterval: 0n,
  };
  const lock = await sessionLockOf(session, client, d, binding);
  const keyLock = await keyLockOf(session, client);
  const acpCells = Array.from({ length: payout }, (_, i) => cell(h("c" + (i % 10)), i, creator, 61n * CKB));
  chain.live = [cell(h("a1"), 0, lock, 400n * CKB), cell(h("a1"), 1, keyLock, 100n * CKB), ...acpCells];
  vi.spyOn(ccc.Transaction.prototype, "completeFeeChangeToOutput").mockImplementation(async function (this: ccc.Transaction) {
    const keyIn = await client.getCell(this.inputs[this.inputs.length - 1].previousOutput);
    this.outputs[this.outputs.length - 1].capacity = keyIn!.cellOutput.capacity - 1000n;
    return true;
  } as never);
  vi.spyOn(ccc.SignerCkbPrivateKey.prototype, "signTransaction").mockImplementation(async (tx) => ccc.Transaction.from(tx));
  const sent: ccc.Transaction[] = [];
  /** What the node does with each send; by default it takes it. */
  const node = { reply: (t: ccc.Transaction): ccc.Hex => t.hash() };
  (client as unknown as Record<string, unknown>).sendTransactionNoCache = async (tx: ccc.TransactionLike) => {
    const t = ccc.Transaction.from(tx);
    sent.push(t);
    return node.reply(t);
  };
  const payoutIn = (t: ccc.Transaction) => t.inputs.map((i) => i.previousOutput).find((op) => acpCells.some((c) => c.outPoint.eq(op)));
  return { client, chain, session, binding, to, acpCells, sent, node, payoutIn };
}

describe("picking the creator's payout cell", () => {
  it("tops up a cell no transaction in the node's pool spends, whatever the random pick", async () => {
    for (const r of [0, 0.34, 0.67, 0.99]) {
      vi.spyOn(Math, "random").mockReturnValue(r);
      const p = await paying(3);
      p.chain.pool.add(key(p.acpCells[0].outPoint));
      p.chain.pool.add(key(p.acpCells[2].outPoint));
      await spendInSession(p.session, p.client, d, p.binding, { to: p.to, amount: 1n * CKB, topUp: true });
      expect(p.sent).toHaveLength(1);
      expect(p.payoutIn(p.sent[0])?.eq(p.acpCells[1].outPoint)).toBe(true);
      vi.restoreAllMocks();
    }
  });

  it("prefers a confirmed cell over this client's own unconfirmed output", async () => {
    const client = new ccc.ClientPublicTestnet();
    const chain = fakeChain(client);
    const creator = await acpLock(client);
    const confirmed = cell(h("c1"), 0, creator, 61n * CKB);
    const mine = cell(h("d1"), 0, creator, 62n * CKB); // the output of this client's last payment, still pending
    chain.live = [confirmed];
    await client.cache.markUsable(mine);
    for (const r of [0, 0.99]) {
      vi.spyOn(Math, "random").mockReturnValue(r);
      const picked = await pickPayoutCell(client, creator, [mine, confirmed]);
      expect(picked!.outPoint.eq(confirmed.outPoint)).toBe(true);
    }
    // With the confirmed one spent in the pool, the unconfirmed one will do.
    chain.pool.add(key(confirmed.outPoint));
    chain.live.push(mine);
    expect((await pickPayoutCell(client, creator, [mine, confirmed]))!.outPoint.eq(mine.outPoint)).toBe(true);
  });

  it(`asks the node about at most MAX_POOL_CHECKS (${MAX_POOL_CHECKS}) cells per pick`, async () => {
    const client = new ccc.ClientPublicTestnet();
    const chain = fakeChain(client);
    const creator = await acpLock(client);
    const cells = Array.from({ length: 40 }, (_, i) => cell(h("c" + (i % 10)), i, creator, 61n * CKB));
    chain.live = cells;
    for (const c of cells) chain.pool.add(key(c.outPoint));
    // All checked ones are busy, but unchecked ones remain: one of those is tried, not refused.
    const picked = await pickPayoutCell(client, creator, cells);
    expect(cells.some((c) => c.outPoint.eq(picked!.outPoint))).toBe(true);
    expect(chain.poolChecks).toBeLessThanOrEqual(MAX_POOL_CHECKS);
  });

  it(`reads at most MAX_PAYOUT_CELLS (${MAX_PAYOUT_CELLS}) of the recipient's cells`, async () => {
    const p = await paying(3 * MAX_PAYOUT_CELLS);
    let read = 0;
    const find = p.client.findCells.bind(p.client);
    p.client.findCells = (async function* (key: ccc.ClientIndexerSearchKeyLike, ...rest: unknown[]) {
      for await (const c of (find as (...a: unknown[]) => AsyncGenerator<ccc.Cell>)(key, ...rest)) {
        if (p.acpCells.some((a) => a.outPoint.eq(c.outPoint))) read++;
        yield c;
      }
    }) as never;
    await spendInSession(p.session, p.client, d, p.binding, { to: p.to, amount: 1n * CKB, topUp: true });
    expect(p.sent).toHaveLength(1);
    expect(read).toBeLessThanOrEqual(MAX_PAYOUT_CELLS + 1);
  });

  // Review W6 L5: anyone can create cells under an anyone-can-pay payTo. Junk listed
  // first (typed, or carrying data) must not push every real payout cell out of reach.
  it("finds a payout cell behind any number of typed or data-carrying cells under payTo", async () => {
    const p = await paying(2);
    const junkType = ccc.Script.from({ codeHash: h("99"), hashType: "type", args: "0x" });
    const junk = Array.from({ length: 8 * MAX_PAYOUT_CELLS }, (_, i) =>
      ccc.Cell.from({
        outPoint: { txHash: h("e" + (i % 10)), index: 100 + i },
        cellOutput: { lock: p.acpCells[0].cellOutput.lock, capacity: 200n * CKB, ...(i % 2 ? { type: junkType } : {}) },
        outputData: i % 2 ? "0x" : "0x01",
      }),
    );
    // The real cells, re-created by earlier top-ups, are newer: listed after the junk.
    const real = p.chain.live.filter((c) => p.acpCells.includes(c));
    p.chain.live = [...p.chain.live.filter((c) => !p.acpCells.includes(c)), ...junk, ...real];
    await spendInSession(p.session, p.client, d, p.binding, { to: p.to, amount: 1n * CKB, topUp: true });
    expect(p.sent).toHaveLength(1);
    expect(p.payoutIn(p.sent[0])).toBeDefined();
  });

  it("when the node cannot be asked, still picks a cell (the send then tells)", async () => {
    const client = new ccc.ClientPublicTestnet();
    const creator = await acpLock(client);
    (client as unknown as Record<string, unknown>).getCellLiveNoCache = async () => {
      throw new Error("request timeout");
    };
    const only = cell(h("c1"), 0, creator, 61n * CKB);
    expect((await pickPayoutCell(client, creator, [only]))!.outPoint.eq(only.outPoint)).toBe(true);
  });
});

// get_live_cell with the pool reads an output of a transaction the node does not hold
// (a node behind a load-balanced or fallback URL other than the one that took the send) as
// "unknown", the same as a spent cell (research note, 7 Dec). For this client's own
// pending output that is no proof of spent: it must not end in a false payout-busy.
describe("this client's own pending output, read by a node that lacks its transaction", () => {
  /** A creator with one confirmed cell some pool transaction spends, and this client's own pending output. */
  async function ownPending() {
    const client = new ccc.ClientPublicTestnet();
    const chain = fakeChain(client);
    const creator = await acpLock(client);
    const confirmed = cell(h("c1"), 0, creator, 61n * CKB);
    const mine = cell(h("d1"), 0, creator, 62n * CKB); // not in chain.live: this node does not hold d1
    chain.live = [confirmed];
    chain.pool.add(key(confirmed.outPoint));
    await client.cache.markUsable(mine);
    return { client, chain, creator, confirmed, mine };
  }
  const txOf = (status: ccc.TransactionStatus): ccc.ClientTransactionResponseLike => ({
    transaction: ccc.Transaction.from({ outputs: [{ lock: { codeHash: h("ab"), hashType: "type", args: "0x" } }], outputsData: ["0x"] }),
    status,
  });

  it("takes it rather than throwing payout-busy, whatever the random pick", async () => {
    for (const r of [0, 0.5, 0.99]) {
      vi.spyOn(Math, "random").mockReturnValue(r);
      const { client, creator, confirmed, mine } = await ownPending();
      expect((await pickPayoutCell(client, creator, [mine, confirmed]))!.outPoint.eq(mine.outPoint)).toBe(true);
      expect((await pickPayoutCell(client, creator, [mine]))!.outPoint.eq(mine.outPoint)).toBe(true);
      vi.restoreAllMocks();
    }
  });

  // A rejected transaction comes back from CKB with no transaction, which CCC turns
  // into undefined, the same as "unknown": that case is the "takes it" one above.
  it("never takes it while the node holds its transaction and reads it not live", async () => {
    for (const status of ["pending", "proposed", "committed"] as const) {
      const { client, chain, creator, confirmed, mine } = await ownPending();
      chain.txs.set(mine.outPoint.txHash, txOf(status));
      const err = await pickPayoutCell(client, creator, [mine, confirmed]).catch((e: unknown) => e);
      expect(err, status).toMatchObject({ reason: "payout-busy" });
    }
  });

  it("never takes it when the node cannot say whether it holds the transaction", async () => {
    const { client, creator, confirmed, mine } = await ownPending();
    (client as unknown as Record<string, unknown>).getTransactionNoCache = async () => {
      throw new Error("request timeout");
    };
    const err = await pickPayoutCell(client, creator, [mine, confirmed]).catch((e: unknown) => e);
    expect(err).toMatchObject({ reason: "payout-busy" });
  });

  it("still treats a confirmed cell that reads not live as taken, and asks nothing more about it", async () => {
    const { client, creator, confirmed } = await ownPending();
    let txAsked = 0;
    (client as unknown as Record<string, unknown>).getTransactionNoCache = async () => {
      txAsked++;
      return undefined;
    };
    const err = await pickPayoutCell(client, creator, [confirmed]).catch((e: unknown) => e);
    expect(err).toMatchObject({ reason: "payout-busy" });
    expect(txAsked).toBe(0);
  });

  it("prefers a free confirmed cell, and asks get_transaction only when nothing else is left", async () => {
    const { client, chain, creator, confirmed, mine } = await ownPending();
    chain.pool.clear();
    let txAsked = 0;
    (client as unknown as Record<string, unknown>).getTransactionNoCache = async () => {
      txAsked++;
      return undefined;
    };
    for (const r of [0, 0.99]) {
      vi.spyOn(Math, "random").mockReturnValue(r);
      expect((await pickPayoutCell(client, creator, [mine, confirmed]))!.outPoint.eq(confirmed.outPoint)).toBe(true);
    }
    expect(txAsked).toBe(0);
  });

  it("a payment tops it up instead of failing payout-busy", async () => {
    const p = await paying(1);
    const creator = p.acpCells[0].cellOutput.lock;
    p.chain.pool.add(key(p.acpCells[0].outPoint)); // the confirmed cell: spent by this client's last payment
    const mine = cell(h("d1"), 0, creator, 62n * CKB); // that payment's output
    await p.client.cache.markUsable(mine);
    // A load-balanced URL: the node withoutDeadCached asks holds the last payment
    // ("pending"), the node the pool check reaches does not.
    let asked = 0;
    (p.client as unknown as Record<string, unknown>).getTransactionNoCache = async (hash: ccc.HexLike) => {
      if (ccc.hexFrom(hash) !== mine.outPoint.txHash) return undefined;
      return asked++ === 0 ? ccc.ClientTransactionResponse.from(txOf("pending")) : undefined;
    };
    await spendInSession(p.session, p.client, d, p.binding, { to: p.to, amount: 1n * CKB, topUp: true, retry: { attempts: 1 } });
    expect(p.sent).toHaveLength(1);
    expect(p.sent[0].inputs.some((i) => i.previousOutput.eq(mine.outPoint))).toBe(true);
  });
});

// Review finding 1 (7 Dec): withoutDeadCached drops a cached cell whose transaction the
// node it asks does not know (audit, 31 Oct: an evicted or rejected transaction's outputs
// never exist). Behind a load-balanced URL that node may only lack a transaction another
// node took. The pick paths keep such a cell as a last resort only.
describe("an own pending output the cache check's node does not know", () => {
  /** This client's own pending output under `creator`, its transaction unknown to every node asked. */
  async function unseenOwn(p: Awaited<ReturnType<typeof paying>>) {
    const creator = await acpLock(p.client);
    const mine = cell(h("d1"), 0, creator, 62n * CKB);
    await p.client.cache.markUsable(mine);
    return mine;
  }
  const refuseUnknown = (op: ccc.OutPoint) => {
    throw new Error(`TransactionFailedToResolve: Resolve failed Unknown(OutPoint(${ccc.hexFrom(op.toBytes())}))`);
  };

  it("with no confirmed cell, a payment tops it up instead of failing no-payout-cell", async () => {
    const p = await paying(0);
    const mine = await unseenOwn(p);
    await spendInSession(p.session, p.client, d, p.binding, { to: p.to, amount: 1n * CKB, topUp: true, retry: { attempts: 1 } });
    expect(p.sent).toHaveLength(1);
    expect(p.sent[0].inputs.some((i) => i.previousOutput.eq(mine.outPoint))).toBe(true);
  });

  it("with every confirmed cell spent in the pool, a payment tops it up instead of failing payout-busy", async () => {
    for (const r of [0, 0.5, 0.99]) {
      vi.spyOn(Math, "random").mockReturnValue(r);
      const p = await paying(2);
      for (const c of p.acpCells) p.chain.pool.add(key(c.outPoint));
      const mine = await unseenOwn(p);
      await spendInSession(p.session, p.client, d, p.binding, { to: p.to, amount: 1n * CKB, topUp: true, retry: { attempts: 1 } });
      expect(p.sent).toHaveLength(1);
      expect(p.payoutIn(p.sent[0])).toBeUndefined();
      expect(p.sent[0].inputs.some((i) => i.previousOutput.eq(mine.outPoint))).toBe(true);
      vi.restoreAllMocks();
    }
  });

  it("is taken only as a last resort: never ahead of a free, unaskable or unchecked cell", async () => {
    const client = new ccc.ClientPublicTestnet();
    const chain = fakeChain(client);
    const creator = await acpLock(client);
    const mine = cell(h("d1"), 0, creator, 62n * CKB);
    for (const r of [0, 0.5, 0.99]) {
      vi.spyOn(Math, "random").mockReturnValue(r);
      // A free confirmed cell.
      const free = cell(h("c1"), 0, creator, 61n * CKB);
      chain.live = [free];
      chain.pool.clear();
      expect((await pickPayoutCell(client, creator, [free], new Set(), [mine]))!.outPoint.eq(free.outPoint)).toBe(true);
      // Unchecked cells left after MAX_POOL_CHECKS spent ones.
      const many = Array.from({ length: MAX_POOL_CHECKS + 2 }, (_, i) => cell(h("c" + i), i, creator, 61n * CKB));
      chain.live = many;
      for (const c of many) chain.pool.add(key(c.outPoint));
      const picked = await pickPayoutCell(client, creator, many, new Set(), [mine]);
      expect(many.some((c) => c.outPoint.eq(picked!.outPoint))).toBe(true);
      // Every confirmed cell spent and none unchecked: now it is taken.
      const two = many.slice(0, 2);
      expect((await pickPayoutCell(client, creator, two, new Set(), [mine]))!.outPoint.eq(mine.outPoint)).toBe(true);
      // Out points a rejection named are never taken, not even as a last resort.
      const err = await pickPayoutCell(client, creator, two, new Set([key(mine.outPoint)]), [mine]).catch((e: unknown) => e);
      expect(err).toMatchObject({ reason: "payout-busy" });
      // With no confirmed cell either: there is no candidate at all (the caller's no-payout-cell).
      expect(await pickPayoutCell(client, creator, [], new Set([key(mine.outPoint)]), [mine])).toBeUndefined();
      vi.restoreAllMocks();
    }
    // The node cannot be asked: an unaskable confirmed cell goes first.
    const only = cell(h("c1"), 0, creator, 61n * CKB);
    (client as unknown as Record<string, unknown>).getCellLiveNoCache = async () => {
      throw new Error("request timeout");
    };
    expect((await pickPayoutCell(client, creator, [only], new Set(), [mine]))!.outPoint.eq(only.outPoint)).toBe(true);
    // Nothing at all: undefined (the caller's no-payout-cell); only the last resort: it.
    expect(await pickPayoutCell(client, creator, [], new Set(), [])).toBeUndefined();
    expect((await pickPayoutCell(client, creator, [], new Set(), [mine]))!.outPoint.eq(mine.outPoint)).toBe(true);
  });

  it("an evicted transaction's output is refused Unknown(OutPoint) once, then a clean no-payout-cell", async () => {
    const p = await paying(0);
    await unseenOwn(p);
    p.node.reply = (t) => refuseUnknown(t.inputs.map((i) => i.previousOutput).find((op) => op.txHash === h("d1") || !!p.payoutIn(t)?.eq(op))!);
    const err = await spendInSession(p.session, p.client, d, p.binding, {
      to: p.to,
      amount: 1n * CKB,
      topUp: true,
      retry: { attempts: 5, delayMs: 0 },
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SessionBalanceError);
    expect(err).toMatchObject({ reason: "no-payout-cell" });
    expect(p.sent).toHaveLength(1); // the retry clears CCC's cache, the only list of that output
  });

  it("an evicted transaction's output, refused Unknown(OutPoint), is retried with a confirmed cell freed meanwhile", async () => {
    const p = await paying(1);
    p.chain.pool.add(key(p.acpCells[0].outPoint));
    const mine = await unseenOwn(p);
    p.node.reply = (t) => (t.inputs.some((i) => i.previousOutput.eq(mine.outPoint)) ? refuseUnknown(mine.outPoint) : t.hash());
    // While the client waits, the pool transaction spending the confirmed cell is evicted too.
    vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void) => {
      p.chain.pool.clear();
      fn();
      return 0;
    }) as never);
    const hash = await spendInSession(p.session, p.client, d, p.binding, { to: p.to, amount: 1n * CKB, topUp: true });
    expect(p.sent).toHaveLength(2);
    expect(p.sent[0].inputs.some((i) => i.previousOutput.eq(mine.outPoint))).toBe(true);
    expect(p.payoutIn(p.sent[1])!.eq(p.acpCells[0].outPoint)).toBe(true);
    expect(hash).toBe(p.sent[1].hash());
  });

  it("never picks an output the node refused again, even when it is listed again", async () => {
    const p = await paying(1);
    p.chain.pool.add(key(p.acpCells[0].outPoint));
    const mine = await unseenOwn(p);
    p.node.reply = (t) => refuseUnknown(t.inputs.map((i) => i.previousOutput).find((op) => op.txHash === h("d1") || !!p.payoutIn(t)?.eq(op))!);
    // Each wait puts the output back in CCC's cache, as if another payment's send had listed it.
    vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void) => {
      void p.client.cache.markUsable(mine).then(fn);
      return 0;
    }) as never);
    const err = await spendInSession(p.session, p.client, d, p.binding, {
      to: p.to,
      amount: 1n * CKB,
      topUp: true,
      retry: { attempts: 3 },
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SessionBalanceError);
    expect(err).toMatchObject({ reason: "payout-busy" }); // the named out point is avoided after the first refusal
    expect(p.sent).toHaveLength(1);
  });

  it("collect and withoutDeadCached still drop it; cachedCells hands it back apart", async () => {
    const p = await paying(1);
    const mine = await unseenOwn(p);
    const creator = mine.cellOutput.lock;
    const all = await collect(p.client, creator);
    expect(all.some((c) => c.outPoint.eq(mine.outPoint))).toBe(false);
    expect(all.some((c) => c.outPoint.eq(p.acpCells[0].outPoint))).toBe(true);
    expect(await withoutDeadCached(p.client, creator, [mine, p.acpCells[0]])).toEqual([p.acpCells[0]]);
    const sorted = await cachedCells(p.client, creator, [mine, p.acpCells[0]]);
    expect(sorted.live).toEqual([p.acpCells[0]]);
    expect(sorted.unseen).toEqual([mine]);
    // Its transaction known to the node (pending): an ordinary candidate, as before.
    p.chain.txs.set(mine.outPoint.txHash, { transaction: ccc.Transaction.from({}), status: "pending" });
    expect((await cachedCells(p.client, creator, [mine])).live).toEqual([mine]);
    expect((await collect(p.client, creator)).some((c) => c.outPoint.eq(mine.outPoint))).toBe(true);
    // Committed and spent: in neither list.
    p.chain.txs.set(mine.outPoint.txHash, { transaction: ccc.Transaction.from({}), status: "committed" });
    expect(await cachedCells(p.client, creator, [mine])).toEqual({ live: [], unseen: [] });
  });
});

describe("every payout cell is spent by a transaction in the pool", () => {
  it("sends nothing, waits and builds again, then throws payout-busy after the last attempt", async () => {
    const p = await paying(2);
    for (const c of p.acpCells) p.chain.pool.add(key(c.outPoint));
    const err = await spendInSession(p.session, p.client, d, p.binding, {
      to: p.to,
      amount: 1n * CKB,
      topUp: true,
      retry: { attempts: 3, delayMs: 0 },
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SessionBalanceError);
    expect(err).toMatchObject({ reason: "payout-busy" });
    expect(p.sent).toHaveLength(0);
    expect(p.chain.poolChecks).toBe(3 * 2);
  });

  it("succeeds once a block commits the other payment and its new cell is listed", async () => {
    const p = await paying(1);
    p.chain.pool.add(key(p.acpCells[0].outPoint));
    const creator = p.acpCells[0].cellOutput.lock;
    // The client sleeps between attempts: meanwhile the other payment commits.
    vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void) => {
      p.chain.pool.clear();
      p.chain.live = p.chain.live.filter((c) => !c.outPoint.eq(p.acpCells[0].outPoint));
      p.chain.live.push(cell(h("e1"), 0, creator, 62n * CKB));
      fn();
      return 0;
    }) as never);
    await spendInSession(p.session, p.client, d, p.binding, { to: p.to, amount: 1n * CKB, topUp: true });
    expect(p.sent).toHaveLength(1);
    expect(p.sent[0].inputs.some((i) => i.previousOutput.txHash === h("e1"))).toBe(true);
  });
});

describe("a payment the node refuses for a spent payout cell", () => {
  it("is retried with another cell after an RBF rejection (the cell was taken between the check and the send)", async () => {
    const p = await paying(3);
    vi.spyOn(Math, "random").mockReturnValue(0);
    let first: ccc.OutPoint | undefined;
    p.node.reply = (t) => {
      if (!first) {
        first = p.payoutIn(t)!;
        // Another reader's payment of the same cell reached the pool first.
        p.chain.pool.add(key(first));
        throw new ccc.ErrorClientRBFRejected(
          { message: "PoolRejectedRBF", code: -1111, data: 'RBFRejected("Tx\'s current fee is 1000, expect it to >= 2000 to replace old txs")' },
          1000n,
          2000n,
        );
      }
      return t.hash();
    };
    const told: ccc.Hex[] = [];
    const hash = await spendInSession(p.session, p.client, d, p.binding, {
      to: p.to,
      amount: 1n * CKB,
      topUp: true,
      retry: { delayMs: 0 },
      beforeSend: async (x) => void told.push(x),
    });
    expect(p.sent).toHaveLength(2);
    expect(hash).toBe(p.sent[1].hash());
    expect(told).toEqual([p.sent[0].hash(), p.sent[1].hash()]);
    expect(p.payoutIn(p.sent[1])!.eq(first!)).toBe(false);
  });

  it("does not pick the cell a Dead rejection names again, even while the node's pool check still says it is live", async () => {
    const p = await paying(3);
    vi.spyOn(Math, "random").mockReturnValue(0);
    let dead: ccc.OutPoint | undefined;
    p.node.reply = (t) => {
      if (!dead) {
        dead = p.payoutIn(t)!;
        throw new Error(`TransactionFailedToResolve: Resolve failed Dead(OutPoint(${ccc.hexFrom(dead.toBytes())}))`);
      }
      return t.hash();
    };
    await spendInSession(p.session, p.client, d, p.binding, { to: p.to, amount: 1n * CKB, topUp: true, retry: { delayMs: 0 } });
    expect(p.sent).toHaveLength(2);
    expect(p.payoutIn(p.sent[1])!.eq(dead!)).toBe(false);
  });

  it("stops after `attempts` and throws the node's rejection", async () => {
    const p = await paying(5);
    p.node.reply = (t) => {
      throw new Error(`Resolve failed Dead(OutPoint(${ccc.hexFrom(p.payoutIn(t)!.toBytes())}))`);
    };
    await expect(
      spendInSession(p.session, p.client, d, p.binding, { to: p.to, amount: 1n * CKB, topUp: true, retry: { attempts: 2, delayMs: 0 } }),
    ).rejects.toThrow(/Dead\(OutPoint/);
    expect(p.sent).toHaveLength(2);
  });

  it("never retries a send whose outcome is unknown", async () => {
    const p = await paying(3);
    p.node.reply = () => {
      throw new Error("request timeout"); // the reply was lost; the node does not know the transaction
    };
    await expect(
      spendInSession(p.session, p.client, d, p.binding, { to: p.to, amount: 1n * CKB, topUp: true, retry: { attempts: 5, delayMs: 0 } }),
    ).rejects.toThrow(/timeout/);
    expect(p.sent).toHaveLength(1);
  });

  // Review W6 L4: a lost reply, a fallback node answering Dead (the first send
  // committed), and a status lookup that fails too: the outcome is unknown.
  it("never retries a refusal for a spent input when the status lookup fails as well", async () => {
    const p = await paying(3);
    p.node.reply = (t) => {
      throw new Error(`Resolve failed Dead(OutPoint(${ccc.hexFrom(p.payoutIn(t)!.toBytes())}))`);
    };
    (p.client as unknown as Record<string, unknown>).getTransactionNoCache = async () => {
      throw new Error("fetch failed");
    };
    const err = await spendInSession(p.session, p.client, d, p.binding, {
      to: p.to,
      amount: 1n * CKB,
      topUp: true,
      retry: { attempts: 5, delayMs: 0 },
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SendOutcomeUnknownError);
    expect(err).toMatchObject({ txHash: p.sent[0].hash() });
    expect((err as Error).message).not.toMatch(/Dead\(OutPoint/);
    expect(String((err as { cause?: unknown }).cause)).toMatch(/Dead\(OutPoint/);
    expect(p.sent).toHaveLength(1);
  });

  it("returns the hash of a send the node took although the reply was lost", async () => {
    const p = await paying(3);
    p.node.reply = (t) => {
      p.chain.txs.set(t.hash(), { transaction: t, status: "pending" });
      throw new Error("request timeout");
    };
    const hash = await spendInSession(p.session, p.client, d, p.binding, { to: p.to, amount: 1n * CKB, topUp: true });
    expect(p.sent).toHaveLength(1);
    expect(hash).toBe(p.sent[0].hash());
  });
});

describe("retry and backoff", () => {
  it(`defaults to ${DEFAULT_RETRY.attempts} attempts, ${DEFAULT_RETRY.delayMs} ms doubling, with jitter`, async () => {
    const client = new ccc.ClientPublicTestnet();
    vi.spyOn(Math, "random").mockReturnValue(0.5); // jitter factor 1
    const waits: number[] = [];
    vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void, ms: number) => {
      waits.push(ms);
      fn();
      return 0;
    }) as never);
    let runs = 0;
    await expect(
      rebuildOnDeadInputs(client, async () => {
        runs++;
        throw new Error("Resolve failed Dead(OutPoint(0x00))");
      }),
    ).rejects.toThrow(/Dead/);
    expect(runs).toBe(DEFAULT_RETRY.attempts);
    expect(waits).toEqual([DEFAULT_RETRY.delayMs, 2 * DEFAULT_RETRY.delayMs]);
  });

  it("takes attempts and delay from the caller; attempts 1 never retries", async () => {
    const client = new ccc.ClientPublicTestnet();
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    const waits: number[] = [];
    vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void, ms: number) => {
      waits.push(ms);
      fn();
      return 0;
    }) as never);
    let runs = 0;
    const dead = async () => {
      runs++;
      throw new Error("Resolve failed Dead(OutPoint(0x00))");
    };
    await expect(rebuildOnDeadInputs(client, dead, { attempts: 4, delayMs: 10 })).rejects.toThrow(/Dead/);
    expect(runs).toBe(4);
    expect(waits).toEqual([10, 20, 40]);
    runs = 0;
    await expect(rebuildOnDeadInputs(client, dead, { attempts: 1 })).rejects.toThrow(/Dead/);
    expect(runs).toBe(1);
  });

  it("tells a pool conflict from other rejections", () => {
    const rbf = new ccc.ErrorClientRBFRejected({ message: "x", data: "RBFRejected(..)" }, 1n, 2n);
    expect(poolConflict(rbf)).toBe(true);
    expect(poolConflict(new Error('PoolRejectedRBF: RBFRejected("new Tx contains unconfirmed inputs")'))).toBe(true);
    expect(poolConflict(new ccc.ErrorClientDuplicatedTransaction({ message: "x", data: "Duplicated(Byte32(0x00))" }, h("00")))).toBe(false);
    expect(poolConflict(new Error("request timeout"))).toBe(false);
  });
});

describe("createPayoutCells", () => {
  async function setup(byte = "44") {
    const client = new ccc.ClientPublicTestnet();
    const funder = new ccc.SignerCkbPrivateKey(client, h("42"));
    vi.spyOn(ccc.Transaction.prototype, "completeInputsByCapacity").mockResolvedValue(0 as never);
    vi.spyOn(ccc.Transaction.prototype, "completeFeeBy").mockResolvedValue([0, false] as never);
    vi.spyOn(funder, "signTransaction").mockImplementation(async (tx) => ccc.Transaction.from(tx));
    const send = vi.spyOn(client, "sendTransaction").mockImplementation(async (tx) => ccc.Transaction.from(tx).hash());
    // The xUDT cell dep is found by its type script (get_cells); with an empty
    // indexer it falls back to the configured out point, off the network.
    (client as unknown as Record<string, unknown>).findCellsPagedNoCache = async () => ({ cells: [], lastCursor: "0x" });
    const payTo = await acpLock(client, byte);
    return { client, funder, send, payTo, address: ccc.Address.fromScript(payTo, client).toString() };
  }

  it("adds `count` plain cells under an anyone-can-pay address, each the smallest a cell can be", async () => {
    const { funder, send, payTo, address } = await setup();
    await createPayoutCells(funder, address, { count: 5 });
    const tx = ccc.Transaction.from(send.mock.calls[0][0]);
    expect(tx.outputs).toHaveLength(5);
    expect(tx.outputs.every((o) => o.lock.eq(payTo) && !o.type && o.capacity === 61n * CKB)).toBe(true);
  });

  it("adds token cells holding 0 units with `token`", async () => {
    const { client, funder, send, payTo, address } = await setup();
    const xudt = await client.getKnownScript(ccc.KnownScript.XUdt);
    const token = ccc.Script.from({ codeHash: xudt.codeHash, hashType: xudt.hashType, args: h("ab") });
    await createPayoutCells(funder, address, { count: 2, token });
    const tx = ccc.Transaction.from(send.mock.calls[0][0]);
    expect(tx.outputs.every((o) => o.lock.eq(payTo) && o.type?.eq(token))).toBe(true);
    expect(tx.outputsData).toEqual([ccc.hexFrom(new Uint8Array(16)), ccc.hexFrom(new Uint8Array(16))]);
  });

  it("refuses an address that is not anyone-can-pay, and a count out of range", async () => {
    const { client, funder } = await setup();
    const plain = (await funder.getRecommendedAddressObj()).toString();
    await expect(createPayoutCells(funder, plain, { count: 2 })).rejects.toMatchObject({ reason: "payto-not-anyone-can-pay" });
    await expect(createPayoutCells(funder, plain, { count: 2 })).rejects.toBeInstanceOf(SessionPolicyError);
    const acp = ccc.Address.fromScript(await acpLock(client), client).toString();
    await expect(createPayoutCells(funder, acp, { count: 0 })).rejects.toThrow(RangeError);
    await expect(createPayoutCells(funder, acp, { count: MAX_PAYOUT_CELLS + 1 })).rejects.toThrow(RangeError);
  });
});
