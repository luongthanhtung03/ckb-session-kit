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
import {
  budgetFor,
  CELL_RESERVE,
  cellReserve,
  CREATOR,
  listenTerms,
  MAX_PER_TX,
  PRICE_PER_MINUTE,
  SESSION_MS,
  TRACK_MINUTES,
} from "./config";

const deployment = deploymentJson as SessionLockDeployment;
const PAST_CHECKS = "past the deadline checks";
/** A wallet that stops openSession right after its deadline checks, before anything is built or signed. */
const owner = {
  client: new ccc.ClientPublicTestnet(),
  getRecommendedAddressObj: async () => {
    throw new Error(PAST_CHECKS);
  },
} as unknown as ccc.Signer;

/** What openSession says to these options for a listening session (the page's scope: 1 CKB a payment, the creator only). */
async function verdict(expiresAt: Date, opts: Omit<Parameters<typeof openSession>[3], "onWarning">): Promise<"accepted" | string> {
  const draft = createSession({ expiresAt, scope: { maxPerTx: MAX_PER_TX, recipients: [CREATOR] } });
  try {
    await openSession(owner, draft, deployment, { ...opts, onWarning: () => undefined });
  } catch (e) {
    if (e instanceof Error && e.message === PAST_CHECKS) return "accepted";
    if (e instanceof SessionPolicyError) return e.reason ?? e.message;
    throw e;
  }
  throw new Error("openSession returned with a wallet that cannot sign");
}

describe("/listen's return-by choice", () => {
  // A listening session goes through the same deadline checks: the form refuses exactly what openSession refuses.
  for (const minutes of [60, 61, 24 * 60 + 1]) {
    for (const interval of [0n, 1n, DEADLINE_MIN_INTERVAL - 1n, DEADLINE_MIN_INTERVAL]) {
      for (const { id } of RETURN_BY) {
        it(`${id} with --expires ${minutes}m --interval ${interval}: the form and openSession agree`, async () => {
          const problem = returnByProblem(id, minutes * 60_000, interval);
          const { expiresAt, deadline } = openWith(id, Date.now(), minutes * 60_000);
          const v = await verdict(expiresAt, { budget: budgetFor(deadline !== undefined), minInterval: interval, ...(deadline && { deadline }) });
          expect(v).toBe(problem === undefined ? "accepted" : "deadline-terms");
        });
      }
    }
  }

  it("the page's own terms (60 min expiry, DEADLINE_MIN_INTERVAL with a deadline) take every choice", async () => {
    for (const { id } of RETURN_BY) {
      const { expiresAt, scope, ...terms } = listenTerms(id, Date.now());
      expect(scope).toEqual({ maxPerTx: MAX_PER_TX, recipients: [CREATOR] });
      expect(returnByProblem(id, SESSION_MS, terms.minInterval ?? 0n)).toBeUndefined();
      expect(await verdict(expiresAt, terms)).toBe("accepted");
    }
  });

  it("off opens exactly as before the choice existed: no deadline, no rate limit, 168 CKB", () => {
    const at = Date.now();
    expect(listenTerms("off", at)).toEqual({
      expiresAt: new Date(at + SESSION_MS),
      scope: { maxPerTx: MAX_PER_TX, recipients: [CREATOR] },
      budget: 168n * 100_000_000n,
    });
  });

  it("a deadline brings the 24-block rate limit and 8 CKB more budget, so a full track is still paid for", () => {
    const at = Date.now();
    for (const id of ["1h", "24h", "7d"] as ReturnBy[]) {
      expect(listenTerms(id, at)).toEqual({
        expiresAt: new Date(at + SESSION_MS),
        scope: { maxPerTx: MAX_PER_TX, recipients: [CREATOR] },
        budget: 176n * 100_000_000n,
        deadline: { at: new Date(at + returnByMs(id)!) },
        minInterval: DEADLINE_MIN_INTERVAL,
      });
    }
  });

  it("the session cell needs 153 CKB, 161 with a deadline: what is left after the last minute, either way", () => {
    const hash = (n: number) => ccc.hexFrom(new Uint8Array(32).fill(n));
    // The page's session: a recipient (the creator), CKB only.
    const lock = sessionLockScript(deployment, {
      ownerLockHash: hash(1),
      sessionLockHash: hash(2),
      maxPerTx: MAX_PER_TX,
      minInterval: DEADLINE_MIN_INTERVAL,
      recipientLockHash: hash(3),
    });
    const since = absoluteTimestampSince(new Date(Date.UTC(2026, 11, 19, 12)));
    const withDeadline = ccc.Script.from({ ...lock, args: ccc.hexFrom(ccc.bytesConcat(lock.args, ccc.numLeToBytes(since, 8))) });
    expect(decodeSessionArgs(withDeadline.args)).toMatchObject({ recipientLockHash: hash(3), deadline: { since, wellFormed: true } });
    const size = (l: ccc.Script) => ccc.CellOutput.from({ lock: l }, "0x").capacity;
    expect(size(lock)).toBe(CELL_RESERVE);
    expect(size(withDeadline)).toBe(CELL_RESERVE + DEADLINE_CELL_EXTRA);
    for (const d of [false, true]) {
      expect(cellReserve(d)).toBe(size(d ? withDeadline : lock));
      expect(budgetFor(d) - BigInt(TRACK_MINUTES) * PRICE_PER_MINUTE).toBe(cellReserve(d));
    }
  });
});
