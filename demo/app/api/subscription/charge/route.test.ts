import { ccc } from "@ckb-ccc/core";
import { SessionBalanceError, SessionPolicyError, TESTNET_LEGACY_DEPLOYMENTS, type SessionLockDeployment } from "ckb-session-kit";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CHARGER } from "../../../subscribe/config";
import { deployment } from "../../../deployments";

const charge = vi.hoisted(() => ({
  error: undefined as unknown,
  /** The code hash whose deployment holds the subscription's cells (none: no cells anywhere). */
  cellsUnder: undefined as string | undefined,
  /** The deployment the route charged under. */
  chargedUnder: undefined as { codeHash: unknown } | undefined,
}));
vi.mock("ckb-session-kit", async (original) => ({
  ...(await original<typeof import("ckb-session-kit")>()),
  findSubscriptionCells: async (_: unknown, d: { codeHash: unknown }) => ({
    cells: d.codeHash === charge.cellsUnder ? [{}] : [],
    balance: 0n,
    tokenBalance: 0n,
    nextChargeIn: undefined,
  }),
  chargeSubscription: async (_: unknown, d: { codeHash: unknown }) => {
    charge.chargedUnder = d;
    if (charge.error) throw charge.error;
    return "0x" + "cd".repeat(32);
  },
}));
const { POST } = await import("./route");

const post = () =>
  POST(new Request("http://demo/api/subscription/charge", { method: "POST", body: JSON.stringify({ subscriber: "0x" + "ab".repeat(32) }) }));

afterEach(() => {
  vi.restoreAllMocks();
  charge.cellsUnder = charge.chargedUnder = undefined;
});

describe("POST /api/subscription/charge", () => {
  process.env.CHARGER_KEY = "0x" + "42".repeat(32);

  async function status(error: unknown) {
    vi.spyOn(ccc.SignerCkbPrivateKey.prototype, "getRecommendedAddress").mockResolvedValue(CHARGER);
    charge.error = error;
    const res = await post();
    return { status: res.status, body: await res.json() };
  }

  it("answers 409 for the subscription's own state: not due, run dry", async () => {
    expect(await status(new SessionBalanceError("not a full period yet: next charge in 3 blocks"))).toMatchObject({ status: 409 });
  });

  // Review, 28 Oct: the creator's own missing cells are a server fault, worth a retry.
  // Told apart by the error's reason, not its message (30 Oct).
  it.each([
    ["no fee cell", "no-fee-cell"],
    ["no payout cell", "no-payout-cell"],
  ] as const)("answers 503 with retry when the creator has %s", async (_, reason) => {
    expect(await status(new SessionBalanceError("any wording", reason))).toEqual({
      status: 503,
      body: { error: "could not charge right now", retry: true },
    });
  });

  // Mentor review, 2 Nov: every payout cell taken by payments in the pool; nothing was sent.
  // Review, 1 Dec (RR-M1): every charger fee cell taken by other charges in the pool is the same: nothing was sent.
  it.each(["payout-busy", "fee-busy"] as const)("answers 503 with retry when %s (cells spent in the pool)", async (reason) => {
    expect(await status(new SessionBalanceError("any wording", reason))).toEqual({
      status: 503,
      body: { error: "could not charge right now", retry: true },
    });
  });

  // 30 Oct: a PAY_TO that is not anyone-can-pay is the deployment's setup, not the subscription's.
  it("answers 503 without retry when PAY_TO is not anyone-can-pay", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await status(new SessionPolicyError("topUp needs an anyone-can-pay payTo", "payto-not-anyone-can-pay"))).toEqual({
      status: 503,
      body: { error: "charging is misconfigured on this deployment" },
    });
  });

  it("answers 409 for other policy errors: a subscription made for another charger", async () => {
    expect(await status(new SessionPolicyError("this signer is not the subscription's charger"))).toMatchObject({ status: 409 });
  });

  it("answers 409 for a message that merely reads like a creator fault, without the reason", async () => {
    expect(await status(new SessionBalanceError("payTo has no anyone-can-pay cell to top up"))).toMatchObject({ status: 409 });
  });

  // 8 Dec redeploy: a subscription opened under the previous lock is charged under it.
  it("charges under the legacy deployment that holds the subscription's cells", async () => {
    const legacy = TESTNET_LEGACY_DEPLOYMENTS[0] as SessionLockDeployment;
    charge.cellsUnder = legacy.codeHash as string;
    expect(await status(undefined)).toEqual({ status: 200, body: { txHash: "0x" + "cd".repeat(32) } });
    expect(charge.chargedUnder).toBe(legacy);
  });

  it("charges under the current deployment when no deployment holds cells", async () => {
    await status(new SessionBalanceError("nothing to charge"));
    expect(charge.chargedUnder).toBe(deployment);
  });
});
