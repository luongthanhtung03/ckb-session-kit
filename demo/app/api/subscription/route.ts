import { ccc } from "@ckb-ccc/core";
import { SessionPolicyError, subscriptionStatus } from "ckb-session-kit";
import { subscriptionOpenedUnder } from "../../deployments";
import { NOTES } from "../../subscribe/notes";
import { parseDeadline } from "../../deadline";
import { isAccount, isAsset, isHash, termsFor } from "../../subscribe/terms";

const client = new ccc.ClientPublicTestnet();

/**
 * Where a subscriber's subscription stands, and the members' notes while it is
 * paid up. Nothing is stored: every request carries the subscriber's lock hash,
 * the opening's hash and the account id the opening committed to (and the
 * deadline, raw since as a decimal string, when it chose one), and the chain
 * says the rest. Bad shape 400; not a paid-up subscription 402; more cells under
 * the subscription's lock than the library reads (MAX_SUBSCRIPTION_CELLS, security
 * audit 30 Oct) 409, which the subscriber clears by cancelling; chain unreachable 503.
 *
 * What it grants is keyed by the subscription (the subscriber's lock), not the
 * account: the notes are the same for every member. That matters without a
 * database: a subscriber who cancels and opens again with the same terms can
 * present each account it ever opened with, all riding on one ongoing price
 * (docs/API.md, subscriptionStatus, "Limit"). An app that gives each account its
 * own entitlement keys it by the subscriber lock, or keeps a database where the
 * first account claimed for a lock wins.
 */
export async function POST(request: Request) {
  let subscriber: unknown, openTx: unknown, account: unknown, asset: unknown, rawDeadline: unknown;
  try {
    ({ subscriber, openTx, account, asset = "ckb", deadline: rawDeadline } = await request.json());
  } catch {
    return Response.json({ error: "bad request" }, { status: 400 });
  }
  const deadline = parseDeadline(rawDeadline);
  if (!isHash(subscriber) || !isHash(openTx) || !isAccount(account) || !isAsset(asset) || deadline === null) {
    return Response.json({ error: "bad request" }, { status: 400 });
  }
  let r: Awaited<ReturnType<typeof subscriptionStatus>>;
  try {
    const terms = await termsFor(client, subscriber.toLowerCase() as ccc.Hex, asset, deadline);
    // Under the lock the opening paid into: a subscription opened before the
    // 8 Dec redeploy stays under the legacy lock.
    const deployment = await subscriptionOpenedUnder(client, terms, openTx);
    r = await subscriptionStatus(client, deployment, terms, { openTx, account });
  } catch (e) {
    // Not a verdict on the subscription, and a retry cannot clear it.
    if (e instanceof SessionPolicyError && e.reason === "too-many-cells") {
      return Response.json({ error: e.message }, { status: 409 });
    }
    return Response.json({ error: "could not reach the chain", retry: true }, { status: 503 });
  }
  if (!r.ok) return Response.json({ error: r.reason }, { status: 402 });
  const s = r.status;
  return Response.json({
    status: {
      paidThroughBlock: s.paidThroughBlock?.toString(),
      tip: s.tip.toString(),
      active: s.active,
      balance: s.balance.toString(),
      ...(s.tokenBalance !== undefined && { tokenBalance: s.tokenBalance.toString() }),
      chargesLeft: s.chargesLeft.toString(),
      nextChargeIn: s.nextChargeIn?.toString(),
      ...(s.returned && { returned: true }),
    },
    notes: s.active ? NOTES : undefined,
  });
}
