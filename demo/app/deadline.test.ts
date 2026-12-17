import { ccc } from "@ckb-ccc/core";
import {
  createSession,
  DEADLINE_MIN_INTERVAL,
  deadlineOf,
  openSession,
  openSubscription,
  SessionPolicyError,
  type SessionLockDeployment,
} from "ckb-session-kit";
import { describe, expect, it } from "vitest";
import deploymentJson from "../../deployment/testnet.json";
import {
  openWith,
  parseDeadline,
  RETURN_BY,
  returnByMs,
  returnByProblem,
  showDeadline,
  subscribeWith,
  subscriptionReturnByProblem,
  type ReturnBy,
} from "./deadline";
import { BUDGET, CHARGER, PAY_TO, PERIOD_BLOCKS, PRICE } from "./subscribe/config";

const deployment = deploymentJson as SessionLockDeployment;
const PAST_CHECKS = "past the deadline checks";
/** A wallet that stops openSession right after its deadline checks, before anything is built or signed. */
const owner = {
  client: new ccc.ClientPublicTestnet(),
  getRecommendedAddressObj: async () => {
    throw new Error(PAST_CHECKS);
  },
} as unknown as ccc.Signer;

/** What openSession says to a choice the way the pages pass it. */
async function libraryVerdict(choice: ReturnBy, expiresInMs: number, minInterval: bigint): Promise<"accepted" | string> {
  const { expiresAt, deadline } = openWith(choice, Date.now(), expiresInMs);
  const draft = createSession({ expiresAt, scope: { maxPerTx: 100n * 100_000_000n } });
  try {
    await openSession(owner, draft, deployment, {
      budget: 400n * 100_000_000n,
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

describe("the demo's return-by choice", () => {
  it("offers off, 1 h, 24 h and 7 d, off first", () => {
    expect(RETURN_BY.map((r) => r.id)).toEqual(["off", "1h", "24h", "7d"]);
    expect(returnByMs("off")).toBeUndefined();
  });

  it("off writes no deadline, so a page opens as before", () => {
    const at = Date.now();
    expect(openWith("off", at, 60 * 60_000)).toEqual({ expiresAt: new Date(at + 60 * 60_000) });
  });

  // The form refuses exactly what openSession refuses, for each expiry and interval it can be given.
  for (const minutes of [1, 60, 61, 24 * 60, 24 * 60 + 1, 7 * 24 * 60, 7 * 24 * 60 + 1]) {
    for (const interval of [0n, 1n, DEADLINE_MIN_INTERVAL - 1n, DEADLINE_MIN_INTERVAL, 100n]) {
      for (const { id } of RETURN_BY) {
        it(`${id} with --expires ${minutes}m --interval ${interval}: the form and openSession agree`, async () => {
          const problem = returnByProblem(id, minutes * 60_000, interval);
          const verdict = await libraryVerdict(id, minutes * 60_000, interval);
          expect(verdict).toBe(problem === undefined ? "accepted" : "deadline-terms");
        });
      }
    }
  }

  it("the fixed pages (60 min expiry, DEADLINE_MIN_INTERVAL) can take every choice", async () => {
    for (const { id } of RETURN_BY) {
      const minInterval = returnByMs(id) === undefined ? 0n : DEADLINE_MIN_INTERVAL;
      expect(returnByProblem(id, 60 * 60_000, minInterval)).toBeUndefined();
      expect(await libraryVerdict(id, 60 * 60_000, minInterval)).toBe("accepted");
    }
  });

  it("shows the deadline openSession writes as the chosen time, rounded up to the second", () => {
    const base = Date.UTC(2026, 11, 17, 12, 0, 0, 250);
    const { deadline } = openWith("24h", base, 60 * 60_000);
    expect(deadline?.at.getTime()).toBe(base + 24 * 60 * 60_000);
    const since = (2n << 61n) | BigInt(Math.ceil((base + 24 * 60 * 60_000) / 1000));
    const d = deadlineOf(since);
    expect(d && "timestamp" in d && d.timestamp.getTime()).toBe(Date.UTC(2026, 11, 18, 12, 0, 1));
    const before = showDeadline(since, new Date(base));
    expect(before).toMatchObject({ kind: "time", passed: false });
    expect(showDeadline(since, new Date(base + 25 * 60 * 60_000))).toMatchObject({ kind: "time", passed: true });
    expect(showDeadline(1000n, new Date(base))).toMatchObject({ kind: "block", block: 1000n });
    expect(showDeadline(0n, new Date(base)).kind).toBe("malformed");
  });
});

/** What openSubscription says to a choice the way the subscribe page passes it. */
async function subscriptionVerdict(choice: ReturnBy, periodBlocks: bigint): Promise<"accepted" | string> {
  const { deadline } = subscribeWith(choice, Date.now());
  try {
    await openSubscription(owner, deployment, {
      charger: CHARGER,
      payTo: PAY_TO,
      price: PRICE,
      periodBlocks,
      budget: BUDGET,
      ...(deadline && { deadline }),
      onWarning: () => undefined,
    });
  } catch (e) {
    if (e instanceof Error && e.message === PAST_CHECKS) return "accepted";
    if (e instanceof SessionPolicyError) return e.reason ?? e.message;
    throw e;
  }
  throw new Error("openSubscription returned with a wallet that cannot sign");
}

describe("the subscribe page's return-by choice", () => {
  for (const period of [1n, DEADLINE_MIN_INTERVAL - 1n, DEADLINE_MIN_INTERVAL, PERIOD_BLOCKS]) {
    for (const { id } of RETURN_BY) {
      it(`${id} with a period of ${period} blocks: the page and openSubscription agree`, async () => {
        const problem = subscriptionReturnByProblem(id, period);
        expect(await subscriptionVerdict(id, period)).toBe(problem === undefined ? "accepted" : "deadline-terms");
      });
    }
  }

  it("the page's fixed period (60 blocks) takes every choice; off writes no deadline", () => {
    for (const { id } of RETURN_BY) expect(subscriptionReturnByProblem(id, PERIOD_BLOCKS)).toBeUndefined();
    expect(subscribeWith("off", Date.now())).toEqual({});
    const at = Date.now();
    expect(subscribeWith("1h", at)).toEqual({ deadline: { at: new Date(at + 60 * 60_000) } });
  });

  it("a request's deadline: absent, a well-formed since, or refused", () => {
    expect(parseDeadline(undefined)).toBeUndefined();
    expect(parseDeadline("1000")).toBe(1000n);
    const since = ((2n << 61n) | 1_800_000_000n).toString();
    expect(parseDeadline(since)).toBe(BigInt(since));
    for (const bad of ["0", "-1", "1e3", "0x10", 1000, (1n << 64n).toString(), ((1n << 63n) | 5n).toString(), ""]) {
      expect(parseDeadline(bad)).toBeNull();
    }
  });
});
