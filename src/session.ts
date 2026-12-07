import { ccc } from "@ckb-ccc/core";

/**
 * What a session key may do. The browser checks it before anything is signed
 * (`checkRequest`); for a session opened with `openSession`, the session lock
 * enforces `maxPerTx` and a single recipient on-chain as well, so the chain
 * refuses an out-of-scope spend regardless. More than one recipient cannot be
 * enforced on-chain (`onchainRecipient` throws).
 */
export interface SessionScope {
  /** Largest amount one transaction may move, in shannons. */
  maxPerTx: bigint;
  /** Recipient addresses allowed. Omitted means any recipient. */
  recipients?: string[];
}

export interface SessionPolicy {
  expiresAt: Date;
  scope: SessionScope;
}

export interface Session {
  /** Never leaves the browser. */
  privateKey: ccc.Hex;
  publicKey: ccc.Hex;
  policy: SessionPolicy;
  /** Set once the owner has funded the session under the on-chain session lock. */
  onchain?: {
    ownerLock: { codeHash: ccc.Hex; hashType: ccc.HashType; args: ccc.Hex };
    minInterval: bigint;
    recipientLockHash?: ccc.Hex;
    /** A token session: the xUDT type its cells hold, and the most units one spend may move. */
    token?: { type: { codeHash: ccc.Hex; hashType: ccc.HashType; args: ccc.Hex }; maxPerTx: bigint };
    /** The funding transaction, so a key is not forgotten while its funds are still on the way. */
    openTx?: ccc.Hex;
    /**
     * The deadline in the session's args (raw absolute `since`), when opened with
     * one: after it anyone may return the session's cells to the owner.
     */
    deadline?: bigint;
  };
}

export interface CreateOptions {
  now?: Date;
  /** Injectable for tests; defaults to the platform CSPRNG. */
  randomBytes?: (n: number) => Uint8Array;
}

/**
 * Why a policy error is not about the request itself: "payto-not-anyone-can-pay",
 * the payer's own setup (a charge can never top such a `payTo` up); or
 * "too-many-cells", more cells under a subscription's lock than a status or a
 * charge reads (`MAX_SUBSCRIPTION_CELLS`). From `fundInSession`:
 * "session-has-recipient", the session has an on-chain recipient, so it cannot
 * fund outputs to other locks; "owner-lock-input", the app transaction spends a
 * cell under the owner's lock, which would switch the session lock to owner
 * mode; "app-tx-shape", the app transaction already holds cells only the kit
 * may add (session or key cells), or its inputs exceed its outputs. From
 * `openSession`: "session-already-open", the session was opened before (its
 * `onchain` is set, or its key holds a cell); create a new one;
 * "session-expired", the session is past `expiresAt` (create a new one).
 * "wrong-signer": the connected wallet is not the one the action needs
 * (`closeSession`: the session's owner; `chargeSubscription`: the charger;
 * `cancelSubscription`, `clearPlantedCells`: the subscriber), refused before it
 * is asked to sign; connect the right wallet. From `openSubscription`:
 * "subscription-already-open", a subscription with exactly these terms is open.
 * From `openSession` with `deadline`: "deadline-unsupported", the deployment is
 * not a binary with the return path (`assertDeadlineCapable`); "deadline-terms",
 * the deadline itself is refused (in the past, before `expiresAt`, out of
 * range, or `minInterval` under 24).
 */
export type SessionPolicyReason =
  | "payto-not-anyone-can-pay"
  | "too-many-cells"
  | "owner-lock-unsafe"
  | "owner-lock-unreviewed"
  | "session-has-recipient"
  | "owner-lock-input"
  | "app-tx-shape"
  | "session-already-open"
  | "session-expired"
  | "wrong-signer"
  | "subscription-already-open"
  | "deadline-unsupported"
  | "deadline-terms";

export class SessionPolicyError extends Error {
  readonly reason?: SessionPolicyReason;
  constructor(message: string, reason?: SessionPolicyReason) {
    super(message);
    this.name = "SessionPolicyError";
    if (reason) this.reason = reason;
  }
}

const SECP256K1_N = BigInt(
  "0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141",
);

export function createSession(policy: SessionPolicy, options: CreateOptions = {}): Session {
  const now = options.now ?? new Date();
  if (!Number.isFinite(policy.expiresAt.getTime())) {
    throw new SessionPolicyError("expiresAt is not a valid date");
  }
  if (policy.expiresAt.getTime() <= now.getTime()) {
    throw new SessionPolicyError("expiresAt must be in the future");
  }
  if (policy.scope.maxPerTx <= 0n) {
    throw new SessionPolicyError("scope.maxPerTx must be positive");
  }
  if (policy.scope.recipients?.length === 0) {
    throw new SessionPolicyError("scope.recipients must be omitted or non-empty");
  }

  const random = options.randomBytes ?? ((n) => crypto.getRandomValues(new Uint8Array(n)));
  let privateKey: ccc.Hex;
  // Rejection-sample until the key is a valid secp256k1 scalar (1..n-1).
  for (;;) {
    const candidate = ccc.hexFrom(random(32));
    const k = BigInt(candidate);
    if (k > 0n && k < SECP256K1_N) {
      privateKey = candidate;
      break;
    }
  }

  // The signer only derives the public key here; no network call is made.
  const signer = new ccc.SignerCkbPrivateKey(new ccc.ClientPublicTestnet(), privateKey);
  return { privateKey, publicKey: signer.publicKey, policy };
}

export function isActive(session: Session, now: Date = new Date()): boolean {
  return now.getTime() < session.policy.expiresAt.getTime();
}

/**
 * Why a request is outside the session's scope (`ScopeError.reason`,
 * `ScopeCheck.code`), to tell refusals apart without matching the message:
 * - `session-expired`: past `expiresAt`.
 * - `amount-not-positive`: the amount (or token units) is zero or negative.
 * - `over-max-per-tx`: over `maxPerTx` (or the token's), counting what the
 *   session pays for a new cell or, in `fundInSession`, the whole outflow.
 * - `recipient-not-in-scope`: `to` is not the session's recipient.
 * - `no-token`: a token payment from a session that holds no token.
 * - `top-up-not-anyone-can-pay`: `topUp` to an address that is not anyone-can-pay.
 * - `request-shape`: a request with both `amount` and `token`, or neither.
 */
export type ScopeReason =
  | "session-expired"
  | "amount-not-positive"
  | "over-max-per-tx"
  | "recipient-not-in-scope"
  | "no-token"
  | "top-up-not-anyone-can-pay"
  | "request-shape";

/** `reason` is the message; `code` says which rule refused (added 24 Nov). */
export type ScopeCheck = { ok: true } | { ok: false; reason: string; code: ScopeReason };

export function checkRequest(
  session: Session,
  request: { to: string; amount: bigint },
  now: Date = new Date(),
): ScopeCheck {
  if (!isActive(session, now)) return { ok: false, reason: "session expired", code: "session-expired" };
  const { scope } = session.policy;
  if (request.amount <= 0n) return { ok: false, reason: "amount must be positive", code: "amount-not-positive" };
  if (request.amount > scope.maxPerTx) {
    return {
      ok: false,
      reason: `amount exceeds maxPerTx (${ccc.fixedPointToString(scope.maxPerTx)} CKB)`,
      code: "over-max-per-tx",
    };
  }
  if (scope.recipients && !scope.recipients.includes(request.to)) {
    return { ok: false, reason: "recipient not in scope", code: "recipient-not-in-scope" };
  }
  return { ok: true };
}
