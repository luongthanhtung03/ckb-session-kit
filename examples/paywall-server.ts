/**
 * A paywall with no database: the chain is the record of who paid for what.
 *
 *   CREATOR=ckt1… npx tsx --tsconfig examples/tsconfig.json examples/paywall-server.ts
 *   POST http://localhost:8787/article  { "id": "hello", "proof": AccessProof }
 *
 * The reader pays with
 *   spendInSession(session, client, deployment, binding,
 *                  { to: CREATOR, amount: PRICE, topUp: true, memo: paymentMemo("read:hello") })
 * and, once that is committed, asks with
 *   signAccess(session, txHash, paymentMemo("read:hello")).
 * The server releases the text only to the key that paid, for that article,
 * and one payment buys one article.
 *
 * Answers: 400 for a request or proof of the wrong shape (the client's fault),
 * 402 for a proof the chain does not back (or not deep enough yet: `code`
 * "unconfirmed", ask again later), 413 for a body over 16 KiB, and 503 with
 * `retry` when the chain could not be asked: a reader who paid must not be told
 * their proof is malformed because the RPC node timed out.
 */
import { ccc } from "@ckb-ccc/core";
import { createServer, type IncomingMessage } from "node:http";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { MAX_MIN_CONFIRMATIONS, paymentMemo, verifyAccess, type AccessProof } from "ckb-session-kit";

const CKB = 100_000_000n;
const PRICE = 1n * CKB;
const ARTICLES = new Map([["hello", "Paid for with a session key, released after an on-chain check."]]);

/**
 * MIN_CONFIRMATIONS: blocks a payment must be under before it counts (its own block
 * is 1). 0 (committed is enough) is fine on testnet; on mainnet, choose a depth: a
 * payment whose block is reorged out never happened (docs/API.md, "Confirmation
 * depth"). Read once, at start: anything but an integer from 0 to
 * MAX_MIN_CONFIRMATIONS stops the server with a clear message, rather than
 * answering every reader 503.
 */
export function minConfirmationsFrom(value: string | undefined): number {
  if (value === undefined || value.trim() === "") return 0;
  const n = Number(value);
  if (!/^\s*\d+\s*$/.test(value) || !Number.isSafeInteger(n) || n > MAX_MIN_CONFIRMATIONS) {
    throw new Error(`MIN_CONFIRMATIONS must be an integer from 0 to ${MAX_MIN_CONFIRMATIONS}, got ${JSON.stringify(value)}`);
  }
  return n;
}

/** The largest request body read: a proof is well under 1 KiB. */
export const MAX_BODY_BYTES = 16 * 1024;

/** A memo is a short label; anything longer is not one of ours. */
const MAX_MEMO_BYTES = 256;

const hexOf = (v: unknown, bytes: number) => typeof v === "string" && v.length === 2 + 2 * bytes && /^0x[0-9a-f]*$/i.test(v);

/** Shape only: a 32-byte tx hash, a memo, a 33-byte public key and a 65-byte signature, all hex. */
export function isAccessProof(p: unknown): p is AccessProof {
  if (typeof p !== "object" || p === null) return false;
  const { txHash, memo, publicKey, signature } = p as Record<string, unknown>;
  return (
    hexOf(txHash, 32) &&
    typeof memo === "string" &&
    memo.length <= 2 + 2 * MAX_MEMO_BYTES &&
    /^0x([0-9a-f]{2})*$/i.test(memo) &&
    hexOf(publicKey, 33) &&
    hexOf(signature, 65)
  );
}

export type Reply = { status: number; body: Record<string, unknown> };

/** The request body, or undefined once it passes `MAX_BODY_BYTES` (reading stops there). */
export async function readBody(req: AsyncIterable<Buffer | string>): Promise<string | undefined> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
    size += buf.length;
    if (size > MAX_BODY_BYTES) return undefined;
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** The answer to one request for an article, given its body (undefined: too large). */
export async function article(
  client: ccc.Client,
  creator: ccc.Script,
  raw: string | undefined,
  minConfirmations = 0,
): Promise<Reply> {
  if (raw === undefined) return { status: 413, body: { error: "request too large" } };
  let id: unknown, proof: unknown;
  try {
    ({ id, proof } = JSON.parse(raw) ?? {});
  } catch {
    return { status: 400, body: { error: "bad request" } };
  }
  const text = typeof id === "string" ? ARTICLES.get(id) : undefined;
  if (!text) return { status: 404, body: { error: "no such article" } };
  if (!isAccessProof(proof)) return { status: 400, body: { error: "malformed proof" } };

  try {
    const check = await verifyAccess(client, proof, {
      to: creator,
      minAmount: PRICE,
      memo: paymentMemo(`read:${id}`),
      minConfirmations,
    });
    if (!check.ok) return { status: 402, body: { error: check.reason, ...(check.code && { code: check.code }) } };
  } catch (e) {
    // The proof had the right shape, so this is the chain (or this server) failing: passing, not the reader's fault.
    const why = e instanceof Error ? e.message : String(e);
    return { status: 503, body: { error: `could not check the payment on-chain: ${why.slice(0, 160)}`, retry: true } };
  }
  return { status: 200, body: { text } };
}

async function main(): Promise<void> {
  const minConfirmations = minConfirmationsFrom(process.env.MIN_CONFIRMATIONS);
  const client = new ccc.ClientPublicTestnet();
  // Resolved once, at start: a missing or wrong CREATOR is a setup error, never a reader's.
  const { script: creator } = await ccc.Address.fromString(process.env.CREATOR ?? "", client);
  createServer(async (req: IncomingMessage, res) => {
    const reply = ({ status, body }: Reply) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (req.method !== "POST" || req.url !== "/article") return reply({ status: 404, body: { error: "not found" } });
    let raw: string | undefined;
    try {
      raw = await readBody(req);
    } catch {
      return reply({ status: 400, body: { error: "bad request" } });
    }
    reply(await article(client, creator, raw, minConfirmations));
    if (raw === undefined) req.destroy(); // stop reading the rest
  }).listen(8787, () => console.log("paywall on http://localhost:8787/article"));
}


/**
 * Whether this file is the script node was started with. Both paths go through
 * `realpathSync`, so it still holds when run through a symlink or a junction.
 */
export function isMain(metaUrl: string, argv1: string | undefined = process.argv[1]): boolean {
  if (!argv1) return false;
  try {
    return realpathSync(fileURLToPath(metaUrl)) === realpathSync(argv1);
  } catch {
    return false;
  }
}

if (isMain(import.meta.url)) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
