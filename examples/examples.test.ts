/**
 * The examples integrators copy (review, 1 Dec, L5): the paywall server's answers
 * (body cap, 400 for a malformed proof, 503 for a chain failure, depth) and the
 * quickstart's wait, which must end on a rejected or dropped transaction.
 * Mocked chain; nothing here reaches the network.
 */
import { ccc } from "@ckb-ccc/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { article, isAccessProof, MAX_BODY_BYTES, readBody } from "./paywall-server.js";
import { committed } from "./node-quickstart.js";
import * as kit from "ckb-session-kit";

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const creator = ccc.Script.from({ codeHash: "0x" + "cc".repeat(32), hashType: "type", args: "0x01" });
const proof = {
  txHash: "0x" + "ab".repeat(32),
  memo: kit.paymentMemo("read:hello"),
  publicKey: "0x02" + "11".repeat(32),
  signature: "0x" + "22".repeat(65),
};
const body = (p: unknown, id = "hello") => JSON.stringify({ id, proof: p });

describe("examples/paywall-server.ts", () => {
  it("stops reading a body past MAX_BODY_BYTES and answers 413", async () => {
    let pulled = 0;
    async function* stream() {
      for (let i = 0; i < 1000; i++) {
        pulled++;
        yield Buffer.alloc(1024, 0x20);
      }
    }
    const raw = await readBody(stream());
    expect(raw).toBeUndefined();
    expect(pulled).toBe(MAX_BODY_BYTES / 1024 + 1); // stopped at the first chunk past the cap
    expect((await article(new ccc.ClientPublicTestnet(), creator, raw)).status).toBe(413);
    expect(await readBody((async function* () { yield "{}"; })())).toBe("{}");
  });

  it("answers 400 for a proof of the wrong shape, without asking the chain", async () => {
    const client = new ccc.ClientPublicTestnet();
    let asked = 0;
    client.getTransactionNoCache = (async () => (asked++, undefined)) as never;
    for (const bad of [undefined, null, "x", { ...proof, txHash: "0x12" }, { ...proof, signature: 5 }, { ...proof, memo: "0x" + "00".repeat(300) }]) {
      expect(isAccessProof(bad)).toBe(false);
      expect(await article(client, creator, body(bad))).toEqual({ status: 400, body: { error: "malformed proof" } });
    }
    expect(await article(client, creator, "not json")).toMatchObject({ status: 400 });
    expect(await article(client, creator, "null")).toMatchObject({ status: 404 });
    expect(asked).toBe(0);
  });

  it("answers 503 with retry when the chain cannot be asked, never 'malformed proof'", async () => {
    const session = kit.createSession({ expiresAt: new Date(Date.now() + 60_000), scope: { maxPerTx: 100_000_000n } });
    const signed = await kit.signAccess(session, proof.txHash, proof.memo);
    const client = new ccc.ClientPublicTestnet();
    client.getTransactionNoCache = (async () => {
      throw new Error("request timed out");
    }) as never;
    const r = await article(client, creator, body(signed));
    expect(r.status).toBe(503);
    expect(r.body).toMatchObject({ retry: true });
    expect(String(r.body.error)).toMatch(/request timed out/);
  });

  it("answers 402 for a payment the chain does not back", async () => {
    const client = new ccc.ClientPublicTestnet();
    client.getTransactionNoCache = (async () => undefined) as never;
    expect(await article(client, creator, body(proof))).toMatchObject({ status: 402 });
  });

  it("passes the depth to verifyAccess", async () => {
    // A depth verifyAccess refuses (not an integer) shows it arrived: a RangeError before any RPC.
    const r = await article(new ccc.ClientPublicTestnet(), creator, body(proof), 1.5);
    expect(r.status).toBe(503);
    expect(String(r.body.error)).toMatch(/minConfirmations/);
  });
});

describe("examples/node-quickstart.ts committed()", () => {
  const answering = (statuses: (string | undefined)[]) => {
    const client = new ccc.ClientPublicTestnet();
    let i = 0;
    client.getTransactionNoCache = (async () => {
      const status = statuses[Math.min(i++, statuses.length - 1)];
      return status && { status, transaction: ccc.Transaction.default() };
    }) as never;
    // CCC's cached answer, which the old loop read: "sent" for ever.
    client.getTransaction = (async () => ({ status: "sent" })) as never;
    return client;
  };
  const hash = ("0x" + "cd".repeat(32)) as ccc.Hex;
  const fast = { intervalMs: 0, unknownMs: 50, timeoutMs: 200 };

  it("returns once the node says committed", async () => {
    await expect(committed(answering(["pending", "proposed", "committed"]), hash, fast)).resolves.toBeUndefined();
  });

  it("throws on a rejected transaction", async () => {
    await expect(committed(answering(["pending", "rejected"]), hash, fast)).rejects.toThrow(/rejected/);
  });

  it("throws on a transaction the node stopped knowing (dropped), after a grace period", async () => {
    await expect(committed(answering(["pending", undefined]), hash, fast)).rejects.toThrow(/dropped or replaced/);
  });

  it("tolerates a brief unknown just after the send", async () => {
    await expect(committed(answering([undefined, "pending", "committed"]), hash, { ...fast, unknownMs: 10_000 })).resolves.toBeUndefined();
  });

  it("gives up after the timeout", async () => {
    await expect(committed(answering(["pending"]), hash, fast)).rejects.toThrow(/not committed after/);
  });
});
