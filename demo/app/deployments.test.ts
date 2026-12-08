/**
 * 8 Dec redeploy: sessions and subscriptions opened under the previous lock stay
 * under it, so the demo must find, spend, close, charge and cancel them there.
 * Mocked chain only.
 */
import { ccc } from "@ckb-ccc/core";
import { sessionLockOf, subscriptionLock, TESTNET_LEGACY_DEPLOYMENTS, type Subscription } from "ckb-session-kit";
import { describe, expect, it, vi } from "vitest";
import { createSession } from "../../src/session.js";
import { deployment, sessionDeployment, subscriptionOpenedUnder } from "./deployments";

const CKB = 100_000_000n;
const h = (b: string) => ("0x" + b.repeat(32)) as ccc.Hex;
const legacy = TESTNET_LEGACY_DEPLOYMENTS[0];

function fundedSession(openTx?: ccc.Hex) {
  const session = createSession({ expiresAt: new Date(Date.now() + 3_600_000), scope: { maxPerTx: 5n * CKB } });
  session.onchain = {
    ownerLock: { codeHash: h("aa"), hashType: "type", args: ("0x" + "bb".repeat(20)) as ccc.Hex },
    minInterval: 0n,
    ...(openTx && { openTx }),
  };
  return session;
}

/** A committed transaction with one output under `lock`. */
const txWith = (lock: ccc.Script) =>
  ({
    transaction: ccc.Transaction.from({ outputs: [{ lock, capacity: 200n * CKB }], outputsData: ["0x"] }),
    status: "committed",
  }) as never;

describe("sessionDeployment", () => {
  it("is the legacy deployment for a session whose opening funded the legacy lock", async () => {
    const client = new ccc.ClientPublicTestnet();
    const session = fundedSession(h("0f"));
    const lock = await sessionLockOf(session, client, legacy, session.onchain!);
    vi.spyOn(client, "getTransactionNoCache").mockResolvedValue(txWith(lock));
    expect(await sessionDeployment(session, client)).toBe(legacy);
  });

  it("is the current deployment for a session opened under it", async () => {
    const client = new ccc.ClientPublicTestnet();
    const session = fundedSession(h("0e"));
    const lock = await sessionLockOf(session, client, deployment, session.onchain!);
    vi.spyOn(client, "getTransactionNoCache").mockResolvedValue(txWith(lock));
    expect(await sessionDeployment(session, client)).toBe(deployment);
  });

  it("finds a session without an opening hash by its cells, and asks again while none tells", async () => {
    const client = new ccc.ClientPublicTestnet();
    const session = fundedSession();
    const legacyLock = await sessionLockOf(session, client, legacy, session.onchain!);
    let cellsUnderLegacy = false;
    vi.spyOn(client, "findCellsByLock").mockImplementation(async function* (lockLike) {
      const lock = ccc.Script.from(lockLike);
      if (cellsUnderLegacy && lock.eq(legacyLock)) {
        yield ccc.Cell.from({ outPoint: { txHash: h("01"), index: 0 }, cellOutput: { lock, capacity: 200n * CKB }, outputData: "0x" });
      }
    });
    expect(await sessionDeployment(session, client)).toBe(deployment); // nothing anywhere: not remembered
    cellsUnderLegacy = true;
    expect(await sessionDeployment(session, client)).toBe(legacy);
  });
});

describe("subscriptionOpenedUnder", () => {
  const sub: Subscription = {
    subscriberLockHash: h("11"),
    chargerLockHash: h("22"),
    payToLockHash: h("33"),
    price: 10n * CKB,
    periodBlocks: 100n,
  };

  it("is the deployment whose subscription lock the opening paid into", async () => {
    const client = new ccc.ClientPublicTestnet();
    vi.spyOn(client, "getTransactionNoCache").mockResolvedValue(txWith(subscriptionLock(legacy, sub)));
    expect(await subscriptionOpenedUnder(client, sub, h("0d"))).toBe(legacy);
  });

  it("is the current deployment when the opening cannot be found", async () => {
    const client = new ccc.ClientPublicTestnet();
    vi.spyOn(client, "getTransactionNoCache").mockResolvedValue(undefined);
    expect(await subscriptionOpenedUnder(client, sub, h("0c"))).toBe(deployment);
  });
});
