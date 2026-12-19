/**
 * /subscribe finds the wallet's open subscriptions on-chain, so one opened in
 * another browser (or with storage cleared), deadline included, still shows.
 * Mocked indexer only.
 */
import { ccc } from "@ckb-ccc/core";
import { subscriptionLock, TESTNET_LEGACY_DEPLOYMENTS, type Subscription } from "ckb-session-kit";
import { describe, expect, it, vi } from "vitest";
import { deployment } from "../deployments";
import { baseArgs, chooseSubscription, deadlineKey, discoverSubscriptions, DISCOVER_MAX_CELLS, DISCOVER_MAX_READS, matchSubscription, type FoundSubscription } from "./discover";

const CKB = 100_000_000n;
const h = (b: string) => ("0x" + b.repeat(32)) as ccc.Hex;
const legacy = TESTNET_LEGACY_DEPLOYMENTS[0];
/** A timestamp deadline (metric 10, absolute): 1 Jan 2027. */
const DEADLINE = (1n << 62n) | 1798761600n;
const OTHER_DEADLINE = (1n << 62n) | 1798848000n;

const terms: Subscription = {
  subscriberLockHash: h("11"),
  chargerLockHash: h("22"),
  payToLockHash: h("33"),
  price: 2n * CKB,
  periodBlocks: 60n,
};
const tokenTerms: Subscription = {
  ...terms,
  price: 2n,
  token: { type: { codeHash: h("44"), hashType: "type", args: h("55") } },
};

let n = 0;
const cellUnder = (lock: ccc.ScriptLike) =>
  ccc.Cell.from({ outPoint: { txHash: h("0" + ((n++ % 9) + 1)), index: n }, cellOutput: { lock, capacity: 163n * CKB }, outputData: "0x" });
const withArgs = (d: typeof deployment, args: ccc.HexLike) => ({ codeHash: d.codeHash, hashType: d.hashType, args });

/** A client whose indexer answers a prefix search from `cells`, as the node would. */
function indexer(cells: ccc.Cell[]) {
  const client = new ccc.ClientPublicTestnet();
  const asked: ccc.ClientIndexerSearchKeyLike[] = [];
  /** Cells handed out so far, every search. */
  const listed = { count: 0 };
  vi.spyOn(client, "findCells").mockImplementation(async function* (key) {
    asked.push(key);
    const want = ccc.Script.from(key.script);
    expect(key.scriptType).toBe("lock");
    expect(key.scriptSearchMode).toBe("prefix");
    for (const c of cells) {
      const l = c.cellOutput.lock;
      if (l.codeHash === want.codeHash && l.hashType === want.hashType && l.args.startsWith(want.args)) {
        listed.count++;
        yield c;
      }
    }
  });
  return { client, asked, listed };
}

describe("matchSubscription", () => {
  it("knows the subscription without a deadline and one with a well-formed deadline", () => {
    expect(matchSubscription(subscriptionLock(deployment, terms), deployment, terms)).toEqual({});
    expect(matchSubscription(subscriptionLock(deployment, { ...terms, deadline: DEADLINE }), deployment, terms)).toEqual({ deadline: DEADLINE });
    expect(matchSubscription(subscriptionLock(deployment, { ...tokenTerms, deadline: DEADLINE }), deployment, tokenTerms)).toEqual({
      deadline: DEADLINE,
    });
  });

  it("refuses other terms, other locks, odd lengths and malformed deadlines", () => {
    const base = baseArgs(deployment, terms);
    expect(matchSubscription(subscriptionLock(deployment, { ...terms, price: 3n * CKB }), deployment, terms)).toBeUndefined();
    expect(matchSubscription(subscriptionLock(deployment, tokenTerms), deployment, terms)).toBeUndefined();
    expect(matchSubscription(subscriptionLock(legacy, terms), deployment, terms)).toBeUndefined();
    expect(matchSubscription(withArgs(deployment, base + "00000000"), deployment, terms)).toBeUndefined();
    expect(matchSubscription(withArgs(deployment, base + "00".repeat(16)), deployment, terms)).toBeUndefined();
    // Relative since, and zero: the lock refuses both as deadlines.
    expect(matchSubscription(withArgs(deployment, base + ccc.hexFrom(ccc.numLeToBytes(1n << 63n, 8)).slice(2)), deployment, terms)).toBeUndefined();
    expect(matchSubscription(withArgs(deployment, base + "00".repeat(8)), deployment, terms)).toBeUndefined();
  });

  it("refuses a deadline under a binary that cannot parse one (a legacy deployment)", () => {
    const args = baseArgs(legacy, terms) + ccc.hexFrom(ccc.numLeToBytes(DEADLINE, 8)).slice(2);
    expect(matchSubscription(withArgs(legacy, args), legacy, terms)).toBeUndefined();
    expect(matchSubscription(subscriptionLock(legacy, terms), legacy, terms)).toEqual({});
  });
});

describe("discoverSubscriptions", () => {
  it("finds a deadline subscription with nothing kept in the browser, by one prefix search per deployment", async () => {
    const lock = subscriptionLock(deployment, { ...terms, deadline: DEADLINE });
    const { client, asked } = indexer([cellUnder(lock), cellUnder(lock)]);
    const found = await discoverSubscriptions(client, terms, [deployment, legacy]);
    expect(found).toEqual([{ deployment, deadline: DEADLINE, cells: 2 }]);
    expect(asked.map((k) => ccc.Script.from(k.script).args)).toEqual([baseArgs(deployment, terms), baseArgs(legacy, terms)]);
  });

  it("lists every subscription of these terms, current deployment first, and nothing else (no-deadline under both = one)", async () => {
    const { client } = indexer([
      cellUnder(subscriptionLock(legacy, terms)),
      cellUnder(subscriptionLock(deployment, terms)),
      cellUnder(subscriptionLock(deployment, { ...terms, deadline: OTHER_DEADLINE })),
      // Not this wallet's terms: another price, another subscriber, the token asset.
      cellUnder(subscriptionLock(deployment, { ...terms, price: 3n * CKB })),
      cellUnder(subscriptionLock(deployment, { ...terms, subscriberLockHash: h("99") })),
      cellUnder(subscriptionLock(deployment, tokenTerms)),
      // Planted: a prefix match with 4 bytes more, and a malformed deadline.
      cellUnder(withArgs(deployment, baseArgs(deployment, terms) + "deadbeef")),
      cellUnder(withArgs(deployment, baseArgs(deployment, terms) + "00".repeat(8))),
    ]);
    expect(await discoverSubscriptions(client, terms, [deployment, legacy])).toEqual([
      { deployment, cells: 2 },
      { deployment, deadline: OTHER_DEADLINE, cells: 1 },
    ]);
  });

  it("lists one entry per deadline: the same deadline under the current and a legacy deployment is one subscription", async () => {
    const { client } = indexer([
      cellUnder(subscriptionLock(legacy, terms)),
      cellUnder(subscriptionLock(deployment, terms)),
      cellUnder(subscriptionLock(deployment, terms)),
    ]);
    const found = await discoverSubscriptions(client, terms, [deployment, legacy]);
    expect(found).toEqual([{ deployment, cells: 3 }]);
    // Keys are unique, so the page's picker and its React keys tell entries apart.
    expect(new Set(found.map((f) => deadlineKey(f.deadline))).size).toBe(found.length);
  });

  it("finds nothing for a wallet with no subscription", async () => {
    const { client } = indexer([cellUnder(subscriptionLock(deployment, { ...terms, subscriberLockHash: h("99") }))]);
    expect(await discoverSubscriptions(client, terms, [deployment])).toEqual([]);
  });

  it(`counts at most ${DISCOVER_MAX_CELLS} cells of the subscription per deployment`, async () => {
    const lock = subscriptionLock(deployment, terms);
    const { client } = indexer(Array.from({ length: DISCOVER_MAX_CELLS + 10 }, () => cellUnder(lock)));
    expect(await discoverSubscriptions(client, terms, [deployment])).toEqual([{ deployment, cells: DISCOVER_MAX_CELLS }]);
  });

  it("finds the real subscription behind planted cells that do not match (review, 19 Dec)", async () => {
    // Anyone can plant cells under the base args plus junk; the indexer lists them first.
    const junk = withArgs(deployment, baseArgs(deployment, terms) + "deadbeef");
    const { client } = indexer([
      ...Array.from({ length: DISCOVER_MAX_CELLS + 10 }, () => cellUnder(junk)),
      cellUnder(subscriptionLock(deployment, { ...terms, deadline: DEADLINE })),
    ]);
    expect(await discoverSubscriptions(client, terms, [deployment])).toEqual([{ deployment, deadline: DEADLINE, cells: 1 }]);
  });

  it(`still stops after ${DISCOVER_MAX_READS} cells listed per deployment, matching or not`, async () => {
    const junk = withArgs(deployment, baseArgs(deployment, terms) + "deadbeef");
    const cells = [...Array.from({ length: DISCOVER_MAX_READS }, () => cellUnder(junk)), cellUnder(subscriptionLock(deployment, terms))];
    const { client, listed } = indexer(cells);
    expect(await discoverSubscriptions(client, terms, [deployment])).toEqual([]);
    expect(listed.count).toBeLessThanOrEqual(DISCOVER_MAX_READS + 1);
  });

  it("passes on an unreachable indexer", async () => {
    const client = new ccc.ClientPublicTestnet();
    vi.spyOn(client, "findCells").mockImplementation(async function* () {
      throw new Error("Failed to fetch");
    });
    await expect(discoverSubscriptions(client, terms, [deployment])).rejects.toThrow("Failed to fetch");
  });
});

describe("chooseSubscription", () => {
  const f = (deadline?: bigint): FoundSubscription => ({ deployment, cells: 1, ...(deadline !== undefined && { deadline }) });
  const keptWith = (deadline?: bigint) => ({ ...(deadline !== undefined && { deadline: deadline.toString() }) });

  it("follows the chain with nothing kept: storage cleared, or another browser", () => {
    expect(chooseSubscription([f(DEADLINE)], undefined)).toBe(DEADLINE.toString());
    expect(chooseSubscription([f()], undefined)).toBe("none");
    expect(chooseSubscription([], undefined)).toBeUndefined();
    expect(chooseSubscription(undefined, undefined)).toBeUndefined();
  });

  it("follows what this browser kept when the chain lists it, has none yet, or was not read", () => {
    expect(chooseSubscription([f(), f(DEADLINE)], keptWith(DEADLINE))).toBe(DEADLINE.toString());
    expect(chooseSubscription([], keptWith(DEADLINE))).toBe(DEADLINE.toString());
    expect(chooseSubscription(undefined, keptWith(DEADLINE))).toBe(DEADLINE.toString());
    expect(chooseSubscription(undefined, keptWith())).toBe("none");
  });

  it("follows the chain over a kept opening it does not list", () => {
    expect(chooseSubscription([f(OTHER_DEADLINE)], keptWith(DEADLINE))).toBe(OTHER_DEADLINE.toString());
  });

  it("follows a pick only while it is still listed (or kept)", () => {
    expect(chooseSubscription([f(), f(DEADLINE)], undefined, deadlineKey(DEADLINE))).toBe(DEADLINE.toString());
    expect(chooseSubscription([f()], undefined, deadlineKey(DEADLINE))).toBe("none");
    expect(chooseSubscription([f()], keptWith(DEADLINE), deadlineKey(DEADLINE))).toBe(DEADLINE.toString());
  });
});
