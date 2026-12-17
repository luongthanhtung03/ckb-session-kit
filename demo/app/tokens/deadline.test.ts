import { ccc } from "@ckb-ccc/core";
import {
  absoluteTimestampSince,
  createSession,
  DEADLINE_MIN_INTERVAL,
  decodeSessionArgs,
  openSession,
  SessionPolicyError,
  sessionLockScript,
  type SessionLockDeployment,
} from "ckb-session-kit";
import { describe, expect, it } from "vitest";
import deploymentJson from "../../../deployment/testnet.json";
import { DEADLINE_CELL_EXTRA, openWith, RETURN_BY, returnByMs, returnByProblem, type ReturnBy } from "../deadline";
import { TOKEN_BUDGET, TOKEN_CELL } from "./config";

const deployment = deploymentJson as SessionLockDeployment;
const client = new ccc.ClientPublicTestnet();
const PAST_CHECKS = "past the deadline checks";
/** A wallet that stops openSession right after its deadline checks, before anything is built or signed. */
const owner = {
  client,
  getRecommendedAddressObj: async () => {
    throw new Error(PAST_CHECKS);
  },
} as unknown as ccc.Signer;

/** Any xUDT: openSession only checks it is a plain one (32-byte args, no flags). */
async function someXudt(): Promise<ccc.Script> {
  const xudt = await client.getKnownScript(ccc.KnownScript.XUdt);
  return ccc.Script.from({ codeHash: xudt.codeHash, hashType: xudt.hashType, args: ccc.hexFrom(new Uint8Array(32).fill(7)) });
}

/** What openSession says to a choice for a token session, the way /tokens passes it. */
async function tokenVerdict(choice: ReturnBy, expiresInMs: number, minInterval: bigint): Promise<"accepted" | string> {
  const { expiresAt, deadline } = openWith(choice, Date.now(), expiresInMs);
  const draft = createSession({ expiresAt, scope: { maxPerTx: 100_000_000n } });
  try {
    await openSession(owner, draft, deployment, {
      budget: TOKEN_BUDGET,
      token: { type: await someXudt(), amount: 20n, maxPerTx: 5n },
      minInterval,
      ...(deadline && { deadline }),
      onWarning: () => undefined,
    });
  } catch (e) {
    if (e instanceof Error && e.message === PAST_CHECKS) return "accepted";
    if (e instanceof SessionPolicyError) return e.reason ?? e.message;
    throw e;
  }
  throw new Error("openSession returned with a wallet that cannot sign");
}

describe("/tokens' return-by choice", () => {
  // A token session goes through the same deadline checks: the form refuses exactly what openSession refuses.
  for (const minutes of [60, 61, 24 * 60 + 1]) {
    for (const interval of [0n, DEADLINE_MIN_INTERVAL - 1n, DEADLINE_MIN_INTERVAL]) {
      for (const { id } of RETURN_BY) {
        it(`${id} with --expires ${minutes}m --interval ${interval}: the form and openSession agree`, async () => {
          const problem = returnByProblem(id, minutes * 60_000, interval);
          expect(await tokenVerdict(id, minutes * 60_000, interval)).toBe(problem === undefined ? "accepted" : "deadline-terms");
        });
      }
    }
  }

  it("the page's fixed terms (60 min expiry, DEADLINE_MIN_INTERVAL) can take every choice", async () => {
    for (const { id } of RETURN_BY) {
      const minInterval = returnByMs(id) === undefined ? 0n : DEADLINE_MIN_INTERVAL;
      expect(returnByProblem(id, 60 * 60_000, minInterval)).toBeUndefined();
      expect(await tokenVerdict(id, 60 * 60_000, minInterval)).toBe("accepted");
    }
  });

  it("the token session cell needs 282 CKB, 290 with a deadline, both within the page's budget", async () => {
    const token = await someXudt();
    const hash = (n: number) => ccc.hexFrom(new Uint8Array(32).fill(n));
    // The page's session: a recipient (the creator) and a token, so 160-byte args.
    const lock = sessionLockScript(deployment, {
      ownerLockHash: hash(1),
      sessionLockHash: hash(2),
      maxPerTx: 100_000_000n,
      minInterval: DEADLINE_MIN_INTERVAL,
      token: { typeHash: token.hash(), maxPerTx: 5n },
      recipientLockHash: hash(3),
    });
    expect(ccc.bytesFrom(lock.args).length).toBe(160);
    const since = absoluteTimestampSince(new Date(Date.UTC(2026, 11, 18, 12)));
    const withDeadline = ccc.Script.from({
      ...lock,
      args: ccc.hexFrom(ccc.bytesConcat(lock.args, ccc.numLeToBytes(since, 8))),
    });
    // The lock reads 168 bytes as token + recipient + deadline.
    expect(decodeSessionArgs(withDeadline.args)).toMatchObject({ recipientLockHash: hash(3), deadline: { since, wellFormed: true } });
    const amount = ccc.numLeToBytes(20n, 16);
    const size = (l: ccc.Script) => ccc.CellOutput.from({ lock: l, type: token }, amount).capacity;
    expect(size(lock)).toBe(TOKEN_CELL);
    expect(size(withDeadline)).toBe(TOKEN_CELL + DEADLINE_CELL_EXTRA);
    expect(TOKEN_CELL + DEADLINE_CELL_EXTRA).toBe(290n * 100_000_000n);
    expect(TOKEN_CELL + DEADLINE_CELL_EXTRA <= TOKEN_BUDGET).toBe(true);
  });
});
