import { ccc } from "@ckb-ccc/core";
import {
  chargeSubscription,
  SessionBalanceError,
  SessionPolicyError,
  type SessionBalanceReason,
} from "ckb-session-kit";
import { subscriptionCells } from "../../../deployments";
import { CHARGER, PAY_TO } from "../../../subscribe/config";
import { parseDeadline } from "../../../deadline";
import { isAsset, isHash, termsFor } from "../../../subscribe/terms";

/**
 * Balance errors about the creator's own cells (the charger's fee cell, the
 * payout cell to top up): a server fault, not the subscription's state (review, 28 Oct).
 */
const CREATOR_FAULTS: readonly SessionBalanceReason[] = ["no-fee-cell", "no-payout-cell"];
/**
 * Every payout cell (or every charger fee cell, 1 Dec) was being spent by other
 * transactions in the node's pool: nothing was sent, a retry may pass.
 */
const BUSY: readonly SessionBalanceReason[] = ["payout-busy", "fee-busy"];

/**
 * The creator's side: charges one price from a subscription once its period is
 * over. A real creator runs this on a schedule; here the page asks for it when
 * a renewal is due. Anyone may ask: the lock lets the charger take only what it
 * is owed (one price per period, to the creator), so a request can never charge
 * more. The charger key comes from CHARGER_KEY, set in the deployment.
 */
export async function POST(request: Request) {
  const key = process.env.CHARGER_KEY;
  if (!key) return Response.json({ error: "charging is not set up on this deployment" }, { status: 503 });
  let subscriber: unknown, asset: unknown, rawDeadline: unknown;
  try {
    ({ subscriber, asset = "ckb", deadline: rawDeadline } = await request.json());
  } catch {
    return Response.json({ error: "bad request" }, { status: 400 });
  }
  // A subscription opened with a return-by time has the deadline in its lock: it names the subscription.
  const deadline = parseDeadline(rawDeadline);
  if (!isHash(subscriber) || !isAsset(asset) || deadline === null) return Response.json({ error: "bad request" }, { status: 400 });
  const subscriberLockHash = subscriber.toLowerCase() as ccc.Hex;
  // A client per request: CCC's cache lists the cells a client itself sent as
  // live until it is cleared, and a warm instance would otherwise build the next
  // charge on fee cells another instance has spent since (audit, 31 Oct).
  const client = new ccc.ClientPublicTestnet();
  try {
    const charger = new ccc.SignerCkbPrivateKey(client, key);
    if ((await charger.getRecommendedAddress()) !== CHARGER) {
      return Response.json({ error: "CHARGER_KEY is not the key of the charger address" }, { status: 503 });
    }
    const terms = await termsFor(client, subscriberLockHash, asset, deadline);
    // Under whichever deployment holds the subscription's cells: one opened
    // before the 8 Dec redeploy is still charged under the legacy lock.
    const { deployment } = await subscriptionCells(client, terms);
    const txHash = await chargeSubscription(charger, deployment, terms, {
      payTo: PAY_TO,
      topUp: true,
    });
    return Response.json({ txHash });
  } catch (e) {
    // Not due yet, run dry, cancelled: the subscription's state, not a server fault.
    const creatorFault = e instanceof SessionBalanceError && !!e.reason && CREATOR_FAULTS.includes(e.reason);
    if (creatorFault) console.error(`charge: ${e.message}`);
    const busy = e instanceof SessionBalanceError && !!e.reason && BUSY.includes(e.reason);
    // PAY_TO not anyone-can-pay: this deployment's setup, and a retry cannot fix it.
    if (e instanceof SessionPolicyError && e.reason === "payto-not-anyone-can-pay") {
      console.error(`charge: ${e.message}`);
      return Response.json({ error: "charging is misconfigured on this deployment" }, { status: 503 });
    }
    if (!creatorFault && !busy && (e instanceof SessionBalanceError || e instanceof SessionPolicyError)) {
      return Response.json({ error: e.message }, { status: 409 });
    }
    return Response.json({ error: "could not charge right now", retry: true }, { status: 503 });
  }
}
