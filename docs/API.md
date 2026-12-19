# API reference

Everything `ckb-session-kit` exports, grouped by what you are doing. Amounts are
in shannons (`bigint`; 1 CKB = 100,000,000). A test fails if an export is missing
from this page. Runnable examples: [`examples/`](../examples).

## A session key

### `createSession(policy, options?) → Session`
Generates a session key in memory (Web Crypto, rejection-sampled into a valid
secp256k1 scalar). `policy.expiresAt` must be a valid future date;
`policy.scope.maxPerTx` must be positive; `policy.scope.recipients`, if given,
non-empty. Throws `SessionPolicyError`. `options.now` and `options.randomBytes`
exist for tests.

### `isActive(session, now?) → boolean`
Whether `now` is before `expiresAt`. Expiry is enforced off-chain only: a CKB
script can prove time has passed, never that it has not.

### `checkRequest(session, { to, amount }, now?) → ScopeCheck`
The browser-side scope check: active, `amount` positive and at most `maxPerTx`,
`to` in `recipients` if set. `{ ok: true }` or `{ ok: false, reason, code }`
(`reason` the message, `code` a `ScopeReason`). Runs
before any network call; the session lock checks again on-chain.

### Types: `Session`, `SessionPolicy`, `SessionScope`, `CreateOptions`, `ScopeCheck`
`Session` is `{ privateKey, publicKey, policy, onchain? }`. `onchain` is the
`OnChainBinding` set once the session is opened.

### `SessionPolicyError`
Thrown by `createSession` for a policy it refuses, and by `onchainRecipient` for
a scope the lock cannot enforce. `reason` (type `SessionPolicyReason`) is
`"payto-not-anyone-can-pay"` when a charge must top up `payTo` and `payTo` is not
anyone-can-pay: the creator's setup, not the request; `"too-many-cells"` when
more cells sit under a subscription's lock than a status or a charge reads
(`MAX_SUBSCRIPTION_CELLS`); `"owner-lock-unsafe"` when an owner (or charger)
lock can be unlocked without its holder's signature; `"owner-lock-unreviewed"`
when it is a lock or configuration this kit has not reviewed (see
`assertSigningLock`). From `fundInSession`: `"session-has-recipient"` when the
session has an on-chain recipient (it cannot fund outputs to other locks);
`"owner-lock-input"` when the app's transaction spends a cell under the owner's
lock (the lock would switch to owner mode and need the wallet);
`"app-tx-shape"` when the app's transaction already holds session or key cells,
or its inputs exceed its outputs. From `openSession`: `"session-already-open"`
when the session was opened before; `"session-expired"` when it is past
`expiresAt`. `"wrong-signer"` when the connected wallet is not the one the call
needs (`closeSession`: the session's owner; `chargeSubscription`: the charger;
`cancelSubscription`, `clearPlantedCells`: the subscriber), refused before
anything is signed. From `openSubscription`: `"subscription-already-open"` when
a subscription with exactly these terms is open. From `openSession` or
`openSubscription` with `opts.deadline`: `"deadline-unsupported"` when the deployment is not a binary
with the return path (`assertDeadlineCapable`), `"deadline-terms"` when the
deadline itself is refused. Other policy errors leave it undefined.

## On-chain sessions

### `openSession(owner, session, deployment, opts) → { txHash, binding }`
The owner's wallet funds a session cell (`opts.budget`) and a key cell
(`opts.feeBudget`) in one transaction: one signature. The key cell must be able
to go back to the owner at the end, so by default it is a cell under the owner's
lock plus 1 CKB (62 CKB for a secp256k1 owner, 64 for JoyID or Omnilock, whose
cells need 63), and a smaller `feeBudget` is refused. `opts.minInterval` sets
the on-chain rate limit in blocks. Set it whenever the scope has a recipient:
the recipient rule covers outputs, not the fee, so without a rate limit a leaked
key can still give up to `maxPerTx` to the miner in every block.
Without a rate limit (`minInterval` left out or 0), each spend is still held to
`maxPerTx`, but spends can repeat in every block until the session is empty.
`minInterval` 1 is almost the same (a spend one block after another).
`openSession` then raises a `SessionWarning` (`"no-rate-limit"`) for 0 or 1 before
anything is signed: to `opts.onWarning(warning)` if given (throw there to stop
the opening), otherwise to `console.warn`.
`opts.beforeSend(binding)` runs after the
transaction is signed and before it is sent: save the session there, so funds
never sit under a key that exists nowhere. The binding carries `openTx`, the
funding transaction's hash. Set `session.onchain = binding` afterwards. If the
send throws but the node did take the transaction, `openSession` returns
normally. A session cell occupies
121 CKB (153 with a recipient), which stays locked as the cell itself.

Before building anything, `openSession` calls `assertCurrentDeployment`: a
legacy deployment, `hashType: "data"`, or a deployment whose code cell is not
live on the owner's network (or does not hash to `codeHash`) is refused with
`SessionPolicyError`.

The owner's lock must pass `assertSigningLock`. `opts.allowUnreviewedOwnerLock`
lets an unreviewed one through with a warning. Then `checkOwnerLockBuild` compares
the build of a type-id owner lock (Omnilock, JoyID, Nostr lock) with
`REVIEWED_OWNER_LOCK_BUILDS`, and a build not listed is a `SessionWarning`, not
a refusal. A recipient equal to the session
key's own lock is refused too.

A session opens once. One already open (`session.onchain` set, or a live cell
under its key) is refused with `SessionPolicyError`, reason
`"session-already-open"`, before anything is signed: opened again with another
wallet or other terms, it would get a second session lock, and closing either
would send both key cells to that one's owner. Call `createSession` for each
opening. An expired session is refused (`SessionPolicyError`, reason
`"session-expired"`) as well: the kit's spend calls would refuse it (the lock
itself has no expiry), and only `closeSession` would get the funds back.

`opts.token: { type, amount, maxPerTx }` opens a token session: the session
cell also holds `amount` units of the xUDT `type` (taken from the owner's
cells, any surplus returned), and one spend may move at most `maxPerTx` units,
enforced by the lock. Only plain xUDT is accepted (`assertPlainXudt`). A token
session cell occupies 250 CKB (282 with a recipient).

`opts.deadline: "expiresAt" | { at: Date } | { block: bigint }` writes a
deadline into the session's args (8 more bytes: 88, 120, 136 or 168). After it,
anyone may send the session's cells back to the owner with no signature
(`revokeExpired`); see [Deadline revoke](#deadline-revoke). `"expiresAt"` uses
`session.policy.expiresAt` as a timestamp deadline in seconds; `{ at }` another
time, not before `expiresAt`; `{ block }` a block number above the tip that
the chain cannot reach before `expiresAt`: at least `ceil((expiresAt - now) /
8)` blocks above it, 8 s (`DEADLINE_FASTEST_BLOCK_SECONDS`) being CKB's fastest
target block interval. Off unless asked. Refused with `SessionPolicyError`
before anything is signed: reason `"deadline-terms"` for a deadline in the past
or out of range, a timestamp before `expiresAt` or a block that could come
before it, or a `minInterval` under `DEADLINE_MIN_INTERVAL` (24); reason
`"deadline-unsupported"` for any deployment `assertDeadlineCapable` does not
pass (every legacy deployment; `TESTNET_DEPLOYMENT` passes since 8 Dec 2026).
The `DeadlineCapable` it returns keeps a frozen copy of the deployment it
checked. The binding then carries `deadline` (the raw
since), and every later call finds the cells by it. Each such cell occupies 8
CKB more (129 CKB, 161 with a recipient; a token session 258, 290).

`DEADLINE_MIN_INTERVAL` is that floor, 24 blocks.

### `spendInSession(session, client, deployment, binding, { to, amount | token, topUp?, memo?, beforeSend?, retry? }) → txHash`
The session key pays, no wallet involved. Checks the scope first (`ScopeError`),
then the network checks it again in the lock. A plain payment creates a cell, so
it is at least 61 CKB; `topUp: true` pays any amount into an existing
anyone-can-pay cell of `to`. `memo` goes into the key cell's witness, which the
key signs: see `verifyAccess`. The fee comes from the largest key cell, so a
small cell someone sent to the key address does not get in the way. A request
with both `amount` and `token`, or neither, is a `ScopeError`
(`"request-shape"`) before anything is built.

Session cells are taken largest first, until they cover the payment and the
change is none or a whole session cell (121 CKB, 153 with a recipient; 169
and 201 in a token session, and change that keeps tokens needs a token cell's
size): one more
cell rather than a sliver, so two 200 CKB cells pay 150 CKB with one 250 CKB
change cell. Under a rate limit only mature cells count (`matureCells`).
Throws `SessionBalanceError` when the balance is too low, when even every
usable cell together would leave change below a session cell, or when the key
cell would fall below what it needs to go back to the owner.

`beforeSend(txHash)` runs with the final hash before the payment is sent:
record the payment there, so it is never sent unrecorded.

Cells that only the CCC client's cache still lists (outputs of this client's
own earlier sends) are used only while the node still has them: once another
tab or device has spent them, they are left out. One whose transaction the node
does not know at all (evicted or rejected, or held by another node behind a
load-balanced or fallback URL) can still be the recipient's cell of a top-up,
or a charge's fee cell, as a last resort only, where the payment would
otherwise fail `"payout-busy"`, `"no-payout-cell"`, `"fee-busy"` or
`"no-fee-cell"` (see `pickPayoutCell`); never for the session's own cells or
balances, and never in `openSubscription`, which is not retried.

With `topUp`, the recipient's cell is picked by `pickPayoutCell`: a confirmed
cell that no transaction in the node's pool spends, at random. Readers paying
at the same moment compete for these cells.

If the node rejects the payment for a spent or unknown input (`Dead`,
`Unknown`, or an RBF refusal: see `poolConflict`), the client's cache is
cleared and the payment is built again from the live cells, with another
payout cell, after a wait. `retry` (`RetryOptions`) sets how many attempts in
all (default 3) and the first wait (default 1000 ms, doubling, with jitter).
`beforeSend` runs again with each new hash (a refused payment never commits).
A send whose outcome is unknown (a timeout, a lost reply the node did not take)
is never retried, so a payment is never sent twice. If the send fails and the
status lookup fails too, it throws `SendOutcomeUnknownError` (never retried),
even when the send's error was a refusal for a spent input: CCC sends again on
a fallback node, which answers `Dead` once the first send has committed.

In a token session, `{ to, token }` pays `token` units instead of shannons:
with `topUp: true` into the recipient's anyone-can-pay token cell (no CKB
leaves the session), otherwise in a new token cell whose capacity (about 142
CKB) must fit in `maxPerTx`. Tokens always stay in the change; a CKB payment
never burns them.

### `fundInSession(session, client, deployment, binding, tx, { feeRate?, check?, now?, avoid? }) → FundedTransaction`
Funds a transaction the app built itself (its own inputs, typed outputs, cell
deps and witnesses) from the session, and signs nothing. It adds session cells
as inputs after the app's, at most one plain change cell under the session lock,
and the key cell, which comes back as the last output and pays the fee at
`feeRate` (default `DEFAULT_FUND_FEE_RATE`). The app's inputs, witnesses (a
`0x` witness at index 0 stays) and cell deps are kept where they are; `tx`
itself is not changed. Checks, in the order the session lock makes them, all
before anything is signed:

1. the session is active (`ScopeError`), and has no on-chain recipient
   (`SessionPolicyError`, reason `"session-has-recipient"`): a recipient-scoped
   session can only pay its recipient and the owner, in plain cells, so it
   cannot fund an output to another lock (lock error 13) or a typed one (18);
2. no input of the app's is under the owner's lock (`"owner-lock-input"`): the
   lock would run in owner mode and the wallet would have to sign. No input or
   output is a session or key cell (`"app-tx-shape"`): the kit adds those;
3. the session must cover the outputs' capacity less the app inputs'; over
   `maxPerTx` it is a `ScopeError`. Plain session cells only (in a token
   session the tokens stay put), mature ones under a rate limit, with `since`
   set on them and not on the app's inputs. A single session cell holding
   exactly the need is taken alone, with no change cell. Otherwise change is
   none or a whole session cell (121 CKB for a plain session without a
   recipient, 169 for a token session):
   it takes one more cell rather than leave less, and throws
   `SessionBalanceError` when it cannot;
4. the largest key cell pays the fee, so the fee never counts as outflow
   (`SessionBalanceError` `"no-fee-cell"` when it cannot);
5. `outflow` (session inputs less change, what the lock holds to `maxPerTx`) is
   checked again, then the change rules (one plain cell), then `check(tx)`:
   the app's own policy on the finished transaction. Throw there to refuse it.
   It guards against app bugs; a leaked key is bounded only by the lock. It is
   given a copy: a change it makes is not in the returned (or signed)
   transaction.

`avoid` lists out points (`ccc.hexFrom(outPoint.toBytes())`) of session or key
cells not to take. Returns `{ tx, outflow, sessionInputs }`, `sessionInputs`
being the out points the kit added.

### `sendWithSession(session, client, deployment, binding, build, { feeRate?, check?, now?, beforeSend?, retry? }) → txHash`
`build()` → `fundInSession` → signed by the session key alone → sent. The key
signs only its own cell; the session lock checks no signature, and an app input
under a lock that needs none (a CrowdCell campaign cell) keeps its witness.

It retries only when the node refuses the transaction naming one of the
session's own cells (`Dead` or `Unknown` for a session or key cell this attempt
added: another tab spent it). Then the client's cache is cleared, that cell is
left out, and `build` runs again, with the backoff of `retry` (`RetryOptions`).
Any other refusal is thrown unchanged, for the app's own loop: a dead input of
the app's (another user took the cell it built on; `deadInputs(e)` is true) or
an RBF refusal (`poolConflict(e)`), which names no cell. A send whose outcome is
unknown is never retried. `beforeSend` runs with each attempt's hash.

The fee rate is the same on every attempt: a retry at a higher rate could
replace (RBF) another user's pending transaction on the same app cell.

### `DEFAULT_FUND_FEE_RATE`
2000 shannons per 1000 bytes: what `fundInSession` and `sendWithSession` use
without `feeRate`. An app whose own path uses another rate should pass it, so
both paths compete for its cells at the same rate.

### Types: `FundedTransaction`, `FundOptions`, `SendWithSessionOptions`
`FundedTransaction` is `{ tx, outflow, sessionInputs }`. `FundOptions` and
`SendWithSessionOptions` are the options above.

### `deadInputs(error) → boolean`
Whether a send was refused because an input is spent or unknown to the node
(`Dead` or `Unknown` in the error). For `sendWithSession`, true on a refusal it
rethrows means the app's own input was taken: wait for it to move and rebuild.

### `closeSession(owner, session, deployment, binding) → { sweepTx?, keyTx?, keyError?, nothingFound? }`
The owner sweeps the session cells (one signature), then the session key returns
the key cell to the owner. If the key cell cannot be returned, `keyError` says
why and the key should be kept for a retry. `nothingFound` means no cell is
left under the session or the key, and the key can be forgotten. While the
funding transaction (`binding.openTx`) is still pending, or committed with an
output under the session or the key that the node still holds live (not indexed
yet), or while the indexer is behind the chain, it throws `SessionBalanceError`
with reason `"not-indexed-yet"` instead (close again in a minute): forget a key
only after `keyTx` or `nothingFound`. Once the funding is committed and every one of those outputs
is spent (a close whose reply was lost, or a close from another tab), it reports
`nothingFound`. A key return the node took but whose reply was lost counts as
`keyTx`. `owner` must be the wallet whose lock is `binding.ownerLock`: any other
is refused with `SessionPolicyError`, reason `"wrong-signer"`, before it is
asked to sign. The sweep needs one plain cell under the owner's lock to prove
ownership; without one it throws `SessionBalanceError` `"no-owner-cell"` before
anything is signed.

### `recoverSessions(owner, deployments) → RecoverResult`
`RecoverResult` is `{ txHashes, recovered, cells, failed, error?, unknown? }`.
Device-loss recovery, with the wallet alone: finds every session cell this owner
opened and sweeps them, in one transaction if it can, else one per session lock
(so a planted cell spent ahead of the sweep fails alone, even one carrying the
victim's session key hash). A sweep the node accepted
counts as recovered even if its reply times out. Throws `SessionBalanceError`
with reason `"no-owner-cell"` when the owner holds no plain cell to prove
ownership, rather than reporting every session as failed. That cell must be
under the owner's lock itself (the wallet's recommended address, whose hash the
session args hold): cells at the wallet's other addresses (anyone-can-pay under
the same key, an EVM wallet's older Omnilock or PW-Lock) do not count, since the
lock would not see an owner.

The one-session-at-a-time sweeps run in turn, and each spends a plain owner
cell and makes its change a new one. The first takes the first plain cell the
client finds; each next one spends the change of the last sweep sent, while it
is still pending, so one call recovers every session it can without waiting
for the indexer, with or without CCC's client cache (a send whose reply was
lost, a cleared cache, a client without one). A refused or unknown sweep does
not move this on: the next sweep tries the same owner cell, so if an unknown
sweep did land, the sessions after it may fail; run the call again once it
commits. If the node calls that change spent (`Dead`: spent by a committed
transaction, or by a pending one on a node with replace-by-fee off; or, with
replace-by-fee on, a conflict with a pending spend: another tab spent it), the
sweep searches once for another plain cell and asks for a second signature if
it finds one. After `Dead`, finding none is `"no-owner-cell"`. After a
conflict, which may have been on one of the session's own cells instead,
finding none, or finding one whose sweep is refused too, fails the session and
keeps the chain; a retry whose outcome is unknown is listed in `unknown`. An
`Unknown` answer (a fallback node that has not seen the previous sweep yet)
fails the session and keeps the chain. No search for a plain cell takes an
input of a one-session sweep sent, or perhaps sent, earlier in the call, so
none double-spends an earlier sweep; after an unknown sweep that did not land,
that can mean `"no-owner-cell"` for the rest. If that fault (or another
`SessionBalanceError` or `SessionPolicyError`) comes after one or more sweeps
were sent, or may have been (`unknown`), it is returned instead of thrown, so
their hashes are not lost: `error` holds it, `txHashes`, `recovered` and `cells`
cover the sweeps sent, and the session it hit and every session not yet tried
count in `failed`; call `recoverSessions` again later for those. With nothing
sent yet it is thrown, as above. `error` is absent otherwise.

A sweep whose outcome is unknown (the send failed and the status lookup failed
too, the case `SendOutcomeUnknownError` covers elsewhere) is never retried and
not thrown: its `SendOutcomeUnknownError`, with the `txHash` to look for, is in
`unknown`. A one-session sweep there counts its session in `failed`; if it was
the combined sweep, the sessions are still swept one at a time, and each fails
if the combined sweep did commit. `unknown` is absent when there is none.
Key cells cannot be recovered without their key.

With deadline sessions, `RecoverResult.returned` counts the sessions whose
sweep was refused because a deadline return had already sent every one of
their cells to the owner; they are not in `failed`. A session a return took in
part is swept for what is left. `findOwnedSessionCells` keeps deadline lengths
(88, 120, 136, 168) only under a deployment on `DEADLINE_CAPABLE_BINARIES`:
every other binary refuses them even in owner mode.

### `findSessionCells(session, client, deployment, binding) → SessionCells`
The live session cells and key cells of one session, with their totals
(`balance`, `feeBalance`, and `tokenBalance` in a token session). Session cells
whose tokens would overflow a u128 together (a planted cell of 2^128-1 free
tokens) are left out, keeping the owner's and the key's own cells first.

### `findOwnedSessionCells(owner, deployments) → Cell[]`
Every live, well-formed session cell whose args start with the owner's lock
hash, found without any session key. Typed cells are kept only in token
sessions, and only when they hold that session's token, a plain xUDT
(`assertPlainXudt`'s rules), in exactly 16 bytes of data:
anything else could make the sweep fail; so could cells whose tokens overflow a
u128 together, which are left out as in `findSessionCells`. Under a legacy
deployment (`TESTNET_LEGACY_DEPLOYMENTS`), whose code cannot parse token-session
args, only 80- or 112-byte args are kept. Sweeps return tokens to the owner. `deployments` is one
deployment or a list.

### `assertSigningLock(lock, client, opts?)`
The session lock trusts that an input under the owner's lock means the owner
signed, so the owner's lock must not open without that signature.
`openSession` and `openSubscription` call it. It throws `SessionPolicyError`
unless the lock is a configuration this kit has reviewed:

- secp256k1-blake160; secp256k1 multisig (v1, v2), with or without a since;
- Omnilock with auth flag 0x00-0x06 or 0x12 (CKB, Ethereum, EOS, Tron, Bitcoin,
  Dogecoin, multisig, Ethereum with the message displayed), and no mode other
  than time-lock or supply;
- Nostr lock in signing mode (`args[0]` is 0);
- JoyID: reviewed from its documentation only. Its contract is closed source,
  so it could not be reviewed from source; revisit if the source becomes available.

Refused always, reason `"owner-lock-unsafe"`: anyone-can-pay (both networks'
deployments and the older ones pw-core lists), PW-Lock (its deployed build is
anyone-can-pay), always-success, Omnilock in anyone-can-pay or administrator
mode, and Nostr lock in proof of work mode (`args[0]` not 0). Anyone-can-pay,
PW-Lock and always-success are recognised by their type id and by the data hash
of their deployed binaries under any data hash_type (`data`, `data1`, `data2`);
another build of them (a different binary) is only refused as unreviewed.

A multisig with a since, or an Omnilock time-lock, delays the owner as much as
a thief: owner mode needs an input under that lock, so revoking or sweeping a
session waits for the since while the session key can still spend.

Anything else is refused with reason `"owner-lock-unreviewed"`: Omnilock auth
0xFC-0xFE (they hand the check to another lock or code), other Omnilock auth
flags or modes, the ckb-proxy-locks, unknown locks, and args the lock's own code
would not accept. `opts.allowUnreviewedOwnerLock: true` (type
`SigningLockOptions`) lets these through with a `console.warn`. Set it only once
you have checked that the lock cannot open without its holder's signature.

There is no option to exclude JoyID. To refuse JoyID owners, compare the
owner's lock with `client.getKnownScript(ccc.KnownScript.JoyId)` before calling
`openSession` or `openSubscription`, and call `assertSigningLock` for the rest:

```ts
import { ccc } from "@ckb-ccc/core";
import { assertSigningLock, openSession } from "ckb-session-kit";

const ownerLock = (await owner.getRecommendedAddressObj()).script;
const joyId = await owner.client.getKnownScript(ccc.KnownScript.JoyId);
if (ownerLock.codeHash === joyId.codeHash && ownerLock.hashType === joyId.hashType) {
  throw new Error("JoyID owners are not accepted by this app");
}
await assertSigningLock(ownerLock, owner.client); // the kit's own check; openSession runs it again
await openSession(owner, session, deployment, { budget });
```

### `checkOwnerLockBuild(lock, client, reviewed?) → SessionWarning | undefined`
Omnilock, JoyID and the Nostr lock are deployed under type ids, which their
deployers can upgrade: an owner lock references the type id, not the binary.
For an owner lock that is one of these three under hash_type `type`, this reads
the live code cell (by its type id, with `client.findSingletonCellByType`) and
compares `ccc.hashCkb` of its data with `REVIEWED_OWNER_LOCK_BUILDS` (or the
`reviewed` list passed). A build not in the list gives a `SessionWarning` with
code `"owner-lock-build-unreviewed"` and the observed `dataHash`. A code cell
that cannot be read (an RPC error, or no live cell) gives
`"owner-lock-build-unresolved"`; it never throws. Every other lock gives
`undefined` with no RPC call: secp256k1 and multisig, and any lock referenced by
a data hash, which already names the binary.

`openSession` and `openSubscription` call it after `assertSigningLock`, for the
owner's (subscriber's) lock, and pass the warning to `opts.onWarning`, or
`console.warn` without one. They do not refuse: throw from `onWarning` to stop.
`assertSigningLock` itself does not read the code cell. The check covers new
sessions only; a session already open follows the type id to whatever code it
holds later.

### `REVIEWED_OWNER_LOCK_BUILDS`, type `OwnerLockBuild`
The reviewed builds, frozen: `{ lock, network, codeHash, dataHash, review }`
per entry, where `codeHash` is the type id and `dataHash` the hash of the code
cell's data, read from the live cells on 7 Nov 2026 (the second JoyID testnet
build on 12 Dec 2026; the build it replaced stays listed):

| Lock | Network | Data hash | Review |
|---|---|---|---|
| Omnilock | mainnet | `0x768f306681da232ceb0b94f436c5f813377179762a831c5ad8797bd4fd2d118d` | source, nervosnetwork/omnilock `cd764d7` |
| JoyID | mainnet | `0x4af7d832e7c328aa4ad6f2deb669743446aea7b9a2f0c25646897501ac4f1ebe` | documentation only (closed source) |
| Nostr lock | mainnet | `0x2effea19ff3024b5b0fb4c0c59c379e7610110e7e3fe7ae003247b1115e59795` | source, cryptape/nostr-binding `eef134e` |
| Omnilock | testnet | `0x6b29b6f10346b43c540e53806ba88ba0fe3a0c3a29d7448ef555840c8f8318fa` | the deployed build; source not identified |
| JoyID | testnet | `0xd2c0f2f621a337007e046f0ed65f8fe29112c32a00ea1e43c2f8059fd42ca6d7` | the deployed build; documentation only |
| JoyID | testnet | `0x7821abbf9119f9accc9ba81c4f5d90b69afc4efeaf5886ecf31b2198b10806b7` | deployed 10 Dec 2026; compared with `0xd2c0f2f6…` by strings and disassembly: adds a SPHINCS+ path over the same sighash_all message ([evidence](evidence/2026-12-12-joyid-testnet-build.md)) |
| Nostr lock | testnet | `0x2effea19ff3024b5b0fb4c0c59c379e7610110e7e3fe7ae003247b1115e59795` | the same binary as mainnet |

### `assertPlainXudt(type, client)`
Throws `SessionPolicyError` unless `type` is this network's xUDT with every
args flag clear: no extension scripts, no other owner (minting) modes. `openSession` calls it for `opts.token`.

### `matureCells(client, cells, blocks) → Cell[]`
The cells created at least `blocks` blocks before the tip. `spendInSession`
uses it in a rate-limited session, so a fresh cell (its own last change, or one
a stranger planted under the session lock) is never picked into a spend the
lock would refuse.

### `tokenAmount(data) → bigint`
The xUDT amount in a cell's data: u128 little-endian in the first 16 bytes.

### `onchainRecipient(session) → string | undefined`
The recipient the lock will enforce: `scope.recipients[0]`. More than one
recipient cannot be enforced on-chain and throws `SessionPolicyError`.

### `keyLockOf(session, client)`, `sessionLockOf(session, client, deployment, binding)`
The lock scripts of the key cell and of the session cells.

### Types: `OnChainBinding`, `SessionCells`
`OnChainBinding` is `{ ownerLock, minInterval, recipientLockHash?, token?, openTx? }`,
where `token` is `{ type, maxPerTx }` and `openTx` is the funding transaction's
hash (set by `openSession`; `closeSession` reads it).

### `pickPayoutCell(client, lock, cells, avoid?, lastResort?) → Cell | undefined`
How a top-up picks the recipient's anyone-can-pay cell. Confirmed cells (listed
by the indexer) come first, then this client's own pending outputs (only CCC's
cache lists them), each group shuffled; out points in `avoid` are left out. The
first `MAX_POOL_CHECKS` (4) are checked at once with `get_live_cell` and
`include_tx_pool`, which answers a cell a pool transaction spends as "unknown",
not "live"; the first free one is taken. If the node cannot be asked, an
unchecked cell is taken. If all checked cells read not live and none is left
unchecked, one of this client's own pending outputs among them is taken when
`get_transaction` gives no transaction for it ("unknown" or "rejected"; a node
behind a load-balanced or fallback URL other than the one that took the send
answers "unknown" for such an output whether or not it is spent; a rejected send
is retried with that cell avoided). A confirmed cell that reads not live, or an
own output whose transaction the node holds (pending, proposed, committed), is
never taken.

`lastResort` (default none): this client's own pending outputs left out of
`cells` because the node asked about them did not know the transaction that
made them. That transaction may have been evicted or rejected, so the output
may never exist: one is taken only where the pick would otherwise refuse (after
free, unaskable and unchecked cells), at random together with the own pending
outputs above. A send built on one that does not exist is refused
(`Unknown(OutPoint)`) and retried with that cell avoided. `spendInSession` and
`chargeSubscription`, which retry such a refusal, pass them themselves;
`openSubscription`, which does not retry, does not (it adds a new cell
instead). Other callers normally leave it empty. With none left, it throws `SessionBalanceError` `"payout-busy"` and
nothing is sent; undefined when `cells` and `lastResort` are both empty.

### `MAX_PAYOUT_CELLS`, `MAX_POOL_CHECKS`
64: the most cells of a recipient a top-up reads (from the first 256 listed),
and the most cells one pick asks the node about (4). Both keep the RPC work of
a payment bounded, however many cells sit under the recipient's lock.

### `createPayoutCells(funder, payTo, { count, capacity?, token?, beforeSend? }) → txHash`
Gives an anyone-can-pay address `count` (1 to `MAX_PAYOUT_CELLS`) more cells to
be topped up, in one transaction the funder pays. Each cell is as small as it
can be (61 CKB) unless `capacity` is set; with `token`, each is a cell of that
token holding 0 units. With more cells, payers at the same moment rarely pick
the same one. Throws `SessionPolicyError` `"payto-not-anyone-can-pay"` for any
other address, `RangeError` for a count out of range.

### `RetryOptions`, `DEFAULT_RETRY`
`{ attempts?, delayMs? }` for `spendInSession`, `sendWithSession` and `chargeSubscription`.
`DEFAULT_RETRY` is `{ attempts: 3, delayMs: 1000 }`. The wait before attempt
n + 1 is `delayMs × 2^(n-1)`, times a random 0.5 to 1.5. `attempts: 1` never
retries.

### `poolConflict(error) → boolean`
Whether a send was refused because an input is already spent by a transaction
in the node's pool, on a node with replace-by-fee on (CCC's
`ErrorClientRBFRejected`, code -1111). Such a send is retried with another cell.

### `SessionBalanceError`
Not enough in the session, its change, or its key cell, or a budget below what a
cell occupies. `reason` (type `SessionBalanceReason`) is set when the cells missing
are the paying side's own rather than the session's or subscription's state:
`"no-fee-cell"` (no key cell, or no charger cell, that can pay the fee, including
CCC's "Insufficient CKB" when the cell holds its floor but not the fee) or
`"no-payout-cell"` (the recipient or `payTo` has no cell to top up, or none of its
token cells can take the payment without passing 2^128 - 1 units) or
`"payout-busy"` (every payout cell is being spent by another payment in the
node's pool: nothing was sent; try again after a block) or `"fee-busy"` (a
subscription charge found every fee cell of the charger it checked spent by
another charge in the node's pool: nothing was sent; try again after a block, or
give the charger more plain cells) or `"no-owner-cell"` (an
owner sweep, in `closeSession`, `recoverSessions`, `cancelSubscription` or
`clearPlantedCells`, needs a plain cell under the owner's lock to prove
ownership, and there is none, or `openSubscription` needs one as the input the
creator's check looks for; nothing was signed for that sweep, though in
`recoverSessions`' one-session-at-a-time fallback earlier sweeps may already
have been sent) or
`"not-indexed-yet"` (`closeSession` found no cell under the session or the key
but cannot yet tell that none is left: the funding transaction is pending or
proposed, or committed with outputs not indexed yet, or the indexer is behind
the chain; nothing was sent, keep the key and close again in a minute). Match on it,
not on the message, which may change. Other balance errors leave it undefined.

### `SendOutcomeUnknownError`
Thrown by a send (`spendInSession`, `chargeSubscription`, and every other call
that signs and sends) when the node refused or did not answer and could not
then be asked whether it has the transaction. It may still commit: look for
`txHash` before paying again. `cause` is the send's own error. Never retried.

### `SessionWarning`
`{ code, message, dataHash? }`, passed to `openSession`'s (and `openSubscription`'s)
`opts.onWarning` before anything is signed. Codes: `"no-rate-limit"`, for
`minInterval` 0 or 1 (sessions only; `openSubscription` refuses a period of 0):
the lock will enforce such a session as written, and the warning says what that
allows. `"owner-lock-build-unreviewed"` (with `dataHash`) and
`"owner-lock-build-unresolved"`, from `checkOwnerLockBuild`. Match on `code`, not
on the message.

## The session lock

### `TESTNET_DEPLOYMENT`
Where the lock lives on testnet (`codeHash`, `hashType: "data2"`, `cellDep`).
Equal to [`deployment/testnet.json`](../deployment/testnet.json).

### `TESTNET_LEGACY_DEPLOYMENTS`
Earlier deployments, newest first. Deployed code is immutable, so sessions opened
under an earlier version keep its rules until swept; recover with
`recoverSessions(wallet, [TESTNET_DEPLOYMENT, ...TESTNET_LEGACY_DEPLOYMENTS])`.
`openSession` and `openSubscription` refuse them (the 13 Oct code cannot spend
a token session's args at all; the 8 Oct one lacks errors 16-18). Spending,
closing, recovering, charging and cancelling still accept them.

### `assertCurrentDeployment(client, deployment)`
Throws `SessionPolicyError` unless new cells may go under `deployment` on
`client`'s network: not a legacy deployment; `hashType` not `data` (the lock
faults under CKB-VM version 0; use `data1`, `data2` or `type`); and the cell
dep is live and holds the code: its data hashes to `codeHash` (`hashCkb`), or
for `hashType: "type"` its type script does. A `depGroup` cell dep is resolved
and any member may match. One `getCellLive` lookup per client and deployment:
a pass is cached for the process, a failure is not. `openSession` and
`openSubscription` call it.

There is no mainnet deployment and no `MAINNET_DEPLOYMENT`. A mainnet caller
deploys the binary (byte-identical to the testnet one, `npm run check:lock-hash`)
and passes its own `SessionLockDeployment`:
`{ codeHash, hashType: "data2", cellDep: { outPoint: { txHash, index }, depType: "code" } }`.

### `sessionLockScript(deployment, params)`, `sessionLockArgs(params)`, `sessionLockCellDep(deployment)`
Build the lock script, its 80- or 112-byte args
(`owner_lock_hash | session_lock_hash | max_per_tx | min_interval | recipient?`),
and its cell dep. With `params.token: { typeHash, maxPerTx }`, the args are 128
or 160 bytes: `token_type_hash | max_per_tx_token (u128)` before the recipient.

With `params.deadline: { since, capable }` (see `DeadlineCapable`), 8 bytes
more at the end: 88, 120, 136 or 168.

### `relativeBlocksSince(blocks)`
The relative block-number `since` the rate limit requires (RFC 0017).

### `SESSION_LOCK_ERRORS`, `sessionLockErrorFrom(message, sessionInputs?)`
The lock's error codes (10 bad args … 18 type script in session mode, 19
malformed token data, 20 token outflow over its limit; with the deadline
return path also 21 deadline not reached, 22 a return with a foreign input, 23
a bad return output, 24 a return fee over `REVOKE_FEE_CAP`) and a
parser that pulls the code out of a node's rejection message. A code from a
type script is not the session lock's and gives undefined; with
`sessionInputs` (the indexes of the session cells) so does one from another
input's lock.

### `DEADLINE_CAPABLE_BINARIES`
Data hashes of the session-lock binaries that have the deadline return path.
The library writes deadline-length args only under one of them. It lists the
build of the current source, deployed on testnet on 8 Dec 2026 as
`TESTNET_DEPLOYMENT` (not on mainnet).

### `assertDeadlineCapable(client, deployment) → DeadlineCapable`
Throws `SessionPolicyError` (reason `"deadline-unsupported"`) unless
`deployment` has `hashType` `data1` or `data2`, its `codeHash` is on
`DEADLINE_CAPABLE_BINARIES`, and its cell dep is live and holds that code
(checked on every call, not cached). `hashType: "type"` is refused: the code
behind a type id can be upgraded to a binary without the return path, and every
such binary refuses deadline lengths with error 10, owner mode included, which
would freeze the cell. Returns the `DeadlineCapable` that `sessionLockArgs` and
`sessionLockScript` require with `params.deadline`. `openSession` calls it.

### Type: `DeadlineCapable`
An opaque value made only by `assertDeadlineCapable`. `params.deadline:
{ since, capable }` without one, or with any other object, makes the args
builders throw; `sessionLockScript` also throws when it was checked for another
deployment.

### `decodeSessionArgs(args) → SessionArgs | undefined`
Decodes session-lock args of any of the eight lengths the lock knows (80, 88,
112, 120, 128, 136, 160, 168); undefined for any other. The length alone picks
the layout, as in the lock. Type `SessionArgs`: `ownerLockHash`,
`sessionLockHash`, `maxPerTx`, `minInterval`, `token?`, `recipientLockHash?`,
`deadline?: { since, wellFormed }`.

### `deadlineWellFormed(since) → boolean`, `deadlineOf(since)`, `MAX_DEADLINE_SECONDS`
Whether the lock would use `since` as a deadline: absolute, block-number or
timestamp metric (never epoch), reserved bits zero, value non-zero, a timestamp
at most `MAX_DEADLINE_SECONDS` (2^35). Mirrors the lock; a deadline that is not
well formed disables the return path and nothing else. `deadlineOf` gives
`{ block }` or `{ timestamp, seconds }`, or undefined.

### `absoluteTimestampSince(at) → bigint`, `absoluteBlockSince(block) → bigint`
Absolute `since` values for a deadline: a timestamp in seconds (rounded up,
refused above 2^35 s or at the epoch), or a block number from 1 to 2^56 - 1.

### `REVOKE_FEE_CAP`
100,000 shannons (0.001 CKB): the most fee a return may take, per transaction,
enforced by the lock. In practice every return pays about this much: whoever
builds it chooses the fee.

### Types: `SessionLockDeployment`, `SessionLockParams`

## Deadline revoke

A session opened with `opts.deadline` can be ended by anyone once its deadline
has passed: a return spends only that session's cells, each with the deadline
as its `since`, into one output under the owner's lock, less a fee of at most
`REVOKE_FEE_CAP`, and in a token session with every token unit. The lock checks
the deadline proof (rules R1-R5 in
[docs/design/deadline-revoke.md](design/deadline-revoke.md)). The owner's sweep
works as before, before and after the deadline. The key also keeps working
until a return commits; see the README for the exposure. No binary with this
path is deployed yet (`DEADLINE_CAPABLE_BINARIES`).

### `revokeExpired(client, deployment, { lock, ownerLock }, { feeRate?, keeperDelay?, beforeSend? }?) → RevokeResult`
Sends the cells under `lock` back to `ownerLock` (the full owner lock, whose
hash the args hold). No signer. Checks the deadline against the chain first:
the next block's number, or the median time of the last 37 blocks
(`get_blockchain_info`), which trails real time by about 18 blocks. Before it,
`{ notYet: DeadlineState }` and nothing is sent. With nothing left,
`{ nothingFound: true }`. Otherwise the cells are split as `planReturns` does
and the returns sent in that order; the result has `txHash` (the first),
`txHashes`, `returned` (shannons that reached the owner), `returnedTokens?`,
`fee`, `cells`, and `failed?` (returns refused or impossible, with why: run it
again on the next block). Cells typed with anything but the session's token are
left for the owner. Refused with `SessionPolicyError`: a lock not under
`deployment`, args with no deadline or a malformed one, an `ownerLock` that
does not hash to the args' owner, a fee above the cap at `feeRate`, an owner
cell that does not fit in what the cells hold. If no return could be sent, the
first failure is thrown.

### `findExpiredSessions(client, deployment, { ownerLock?, limit? }?) → ExpiredSession[]`
Session locks under `deployment` whose deadline has passed and that still hold
cells: `{ lock, ownerLock?, cells, deadline }`. With `ownerLock`, one owner's
(a prefix search on its lock hash); without, every session under the
deployment. Every cell under the search is read, `limit` cells per indexer
request (default `EXPIRED_PAGE_DEFAULT`, 1000; at most `EXPIRED_PAGE_MAX`,
10 000; a `RangeError` otherwise), following the indexer's cursor to the end.
Only well-formed deadline args (88, 120, 136, 168 bytes) are kept, before any
other lookup, and only under a deployment whose binary parses them (not hash
type `type`, code hash on `DEADLINE_CAPABLE_BINARIES`): under any other the
result is empty. Subscriptions with a deadline are listed like sessions (the
subscriber is the owner). The owner's full lock is looked for, when not given,
among the inputs of the transactions that created the cells, then of the lock's
oldest four transactions (the opening spent the owner's cells; a cell left by a
key spend or a charge was not); without it only the owner can sweep.

Limitation (planted cells): anyone can create cells under the deployment, of
any length, with an owner hash they choose, and cells whose args sort first are
read first. Without `ownerLock` they cost the keeper time (one indexer request
per `limit` cells) but cannot hide the sessions after them. A planted session
that looks expired is listed too; its return only sends the planter's own cells
back to the planter. A keeper that serves known owners should pass `ownerLock`.

### `findExpiredSessionsPage(client, deployment, { ownerLock?, limit?, cursor? }?) → { sessions, cursor? }`
One page of the same search: the expired sessions among the next `limit` cells
under the search after `cursor` (omit it for the first page). Pass the returned
`cursor` back for the next page; it is undefined once the indexer has no more
cells. For a keeper that spreads a large scan over several blocks. A session
whose cells span pages is listed in each page with that page's cells;
`revokeExpired` finds all of a session's cells itself.

### `planReturns(cells, minInterval, tip, keeperDelay?) → Cell[][]`, `MAX_RETURN_INPUTS`
How `revokeExpired` splits a session's cells (`AgedCell`: `{ cell, height? }`).
A leaked key can still spend a cell once it is `minInterval` blocks old, and
kills a pending return by spending any one of its inputs. So cells that stay
young for the key until a return can commit (`height + minInterval > tip +
keeperDelay + 11`) go first, together, in returns of up to `MAX_RETURN_INPUTS`
(16); every other cell gets a return of its own. Pure.

### `deadlineState(client, lock) → DeadlineState | undefined`
Where a lock's deadline stands: `{ since, deadline, reached, now }`, `now` in
the deadline's metric (the next block number, or the median time in seconds).
Undefined without a well-formed deadline.

### Types: `RevokeResult`, `ExpiredSession`, `ExpiredSessionsPage`, `DeadlineState`, `AgedCell`

## Paid access

### `paymentMemo(label) → Hex`
A memo for `spendInSession`, e.g. `paymentMemo("read:article-1")`.

### `signAccess(session, txHash, memo) → AccessProof`
The payer proves that the key which paid `txHash` is asking.

### `verifyAccess(client, proof, { to, minAmount, memo, token?, minConfirmations? }) → AccessCheck`
The server's check, with no database: the request is signed by the key that
paid; the payment is committed, carries exactly this memo and no other, and the
recipient gained at least `minAmount`. One payment buys one claim. Only memos in
witnesses a signature covers count (the first witness of each secp256k1 lock
group, and any past the inputs): the session cell's and an anyone-can-pay
cell's witnesses are signed by nobody, so a memo a relay adds there is ignored
and cannot void the payment. With
`token` (an xUDT type script) the price is in that token's units: only cells of
exactly that type under `to` count, and CKB counts for nothing (nor tokens
toward a CKB price: without `token`, only plain cells under `to`, with no type,
count, so a typed cell's CKB never pays a CKB price). The payment is read with `getTransactionNoCache`: a payment
the node no longer knows (reorged out, replaced) is "payment not found", never
an answer from the CCC client's cache. `minConfirmations` (default 0) asks for
depth: see below.

### Types: `AccessProof`, `AccessCheck`
`AccessCheck` is `{ ok: true, paid }`, `{ ok: false, reason }`, or a
`ConfirmationFault`.

### Confirmation depth: `minConfirmations`, `MAX_MIN_CONFIRMATIONS`, `ConfirmationFault`
`verifyAccess`, `verifySubscription` and `subscriptionStatus` (the checks that
take a payment as proof of access) accept `minConfirmations`: a non-negative
integer (number or bigint) up to `MAX_MIN_CONFIRMATIONS` (10000, about a day of
blocks). Anything else (negative, fractional, NaN, a string, past the maximum)
throws a `RangeError` before any RPC call.

- **Counting.** A transaction in block `b`, with the tip at block `t`, has
  `t - b + 1` confirmations: its own block is the first, so a payment in the tip
  block has 1. A tip read behind the payment's block (a lagging node) counts as 0.
- **0 (the default)** is the check as it was before the option: committed is
  enough, and nothing more is fetched. 1 is the same depth, plus the main-chain
  check.
- **Not deep enough.** A payment that passes every other check but is short of
  the depth gives `{ ok: false, code: "unconfirmed", reason, confirmations,
  minConfirmations }`, e.g. reason `"payment has 2 of 6 confirmations"`: ask again
  later, do not treat it as unpaid. Depth is checked last, so an invalid payment
  keeps its own reason (and `code` is undefined).
- **Off the main chain.** With enough depth, the node's header at the payment's
  block number (`getHeaderByNumberNoCache`) must be the block the node said holds
  it; otherwise `{ ok: false, code: "reorged", reason }`: not counted.
- **One tip per call**, read with `getTip()` after the other checks pass.

In `subscriptionStatus` (the fifth argument, `{ minConfirmations }`) the opening
must have the depth (else the fault above, its reason naming "the opening"); a
charge short of it does not extend `paidThroughBlock` yet, and the block it will
pay through appears as `status.unconfirmedThroughBlock` when that is later. A
charge whose block left the main chain counts for nothing. Choose a depth well
under `periodBlocks`.

## Subscriptions

The same session lock with the roles moved (docs/design/subscriptions.md): the
subscriber is the owner, the creator's charger key is the session key, the price
is `max_per_tx`, the period is `min_interval`, the payout address is the
recipient. The network lets the charger take at most the price, at most once per
period per cell (the library keeps one cell per subscription: an opening refuses
a duplicate, and a charge merges every mature cell), only to the payout address; the subscriber can take everything back
alone at any time. No change to the deployed lock.

A **token subscription** is paid in a plain xUDT token instead (`token` set on the
`Subscription`): the 160-byte token layout with `max_per_tx` 0, so no CKB ever
leaves the cell, and the price as `max_per_tx_token`. `price` is always in the
subscription's asset: shannons, or token units. The payout address must be
anyone-can-pay and hold a cell of the token; charges top it up.

### `openSubscription(subscriber, deployment, { charger, payTo, price, periodBlocks, budget?, token?, deadline?, account?, beforeSend?, onWarning? }) → { txHash, subscription }`
One transaction, one subscriber signature: the first period's price goes to
`payTo` at once (a new cell cannot be charged for a whole period), and one cell of
`budget` goes under the session lock; no key cell. The opening always spends a
cell under the subscriber's own lock (`verifySubscription` requires it): when
CCC filled it from the signer's other addresses only (an anyone-can-pay address
under the same key, an EVM wallet's PW-Lock), one plain cell of the subscriber's
own address is added, and with none there it throws `SessionBalanceError`
`"no-owner-cell"` before anything is signed. With `account`,
`subscriptionMemo(account)` is committed in the witness of that input. Refuses terms the lock would not enforce as meant: a price or period of 0,
`payTo` equal to the charger (every charge would fail with error 17), the
subscriber as charger or payout, a charger lock that needs no signature, an old
deployment of the lock or one whose code is not on the client's network
(`assertCurrentDeployment`), a live subscription with exactly the same terms
(reason `"subscription-already-open"`), and a
price below a new payout cell's size unless `payTo` is anyone-can-pay. A budget
of 153 CKB plus n prices pays n more periods (with a price of 153 CKB or more,
so does exactly n prices: the last charge takes the whole balance; a charge is
never a partial price, so a remainder under 153 CKB comes back on cancel).
Keep a plain cell in the wallet:
cancelling needs one. `budget` is required without `token`. The subscriber's and
the charger's locks must both pass `assertSigningLock`;
`allowUnreviewedOwnerLock: true` lets an unreviewed subscriber lock through with
a warning, and `allowUnreviewedChargerLock: true` an unreviewed charger lock:
opting in for one's own wallet does not waive review of the creator's lock.
The subscriber's lock also goes through `checkOwnerLockBuild`; its warning goes
to `opts.onWarning`, or `console.warn` without one.

With `token: { type, amount }` (a plain xUDT; flags refused), the cell is typed
with the token and holds `amount` units plus its own size (282 CKB; `budget` may
add more, which comes back on cancel), and the first price, in units, tops up
`payTo`'s cell of the token. Refuses a `payTo` that is not anyone-can-pay or holds
no cell of the token: a charge may move no CKB, so it cannot make a new token cell.

`deadline: { at: Date } | { block: bigint }` gives a subscription that ends on
its own: the deadline goes into its args (120 bytes, 168 with a token), and
after it anyone, a keeper included, with no signature, may send the
subscription's cells back to the subscriber (`revokeExpired`; see
[Deadline revoke](#deadline-revoke)), which ends access as a cancel does
(`SubscriptionStatus.returned`). Until a return commits, charges and the cancel
work as without one. `{ at }` is a timestamp deadline in seconds, `{ block }` a
block number. The same checks as `openSession`'s `deadline`, with `periodBlocks`
as the rate limit and no `expiresAt` (a subscription has none, so `"expiresAt"`
is refused, and a block deadline need only be above the tip). Refused with
`SessionPolicyError` before anything is signed: reason `"deadline-terms"` for a
deadline in the past, invalid or out of range (a timestamp above 2^35 s), or a
`periodBlocks` under `DEADLINE_MIN_INTERVAL` (24); reason
`"deadline-unsupported"` for any deployment `assertDeadlineCapable` does not
pass. The cell occupies 8 CKB more: 161 CKB (a token subscription 290), so a
budget of 161 CKB plus n prices pays n more periods. The returned
`subscription` carries `deadline` (the raw since); pass it as it is to every
later call, which finds the cell by it (`subscriptionLock`). A deadline before
the periods the budget pays for are used ends the subscription early, with the
rest returned. Off unless asked.

### `subscriptionMemo(account) → Hex`
The memo an opening commits to, binding the subscription to one account at the creator: a 32-byte hash, so the account id never appears on-chain.

### `chargeSubscription(charger, deployment, subscription, { payTo, topUp?, beforeSend?, retry? }) → txHash`
The charger key takes one price, with the period as the inputs' relative `since`,
and pays it to `payTo` (topping up its anyone-can-pay cell with `topUp`). A
`charger` that is not the subscription's charger is refused with
`SessionPolicyError` `"wrong-signer"` before anything is signed. The fee
comes from one of the charger's own plain cells holding at least its floor plus
0.01 CKB; with none, or when CCC finds the cell short of the fee, it throws
`SessionBalanceError` with reason `"no-fee-cell"`. Throws `SessionBalanceError`
before a full period (saying how many blocks are left), counted from the last
charge as well as from each cell, so a top-up cannot pay a second price in the
same period (the last charge is read from the lock's indexer history, so a
charge that took the whole balance counts too; only spends with an input under
the charger's lock are charges, and one that cannot be told counts as one), and once what is left
cannot cover a price plus a cell. In a token subscription the price is in units
and always tops up `payTo`'s token cell; every mature token cell is merged into
one change that keeps all the CKB and exactly 16 data bytes. Like
`spendInSession`, it leaves out cells only the client's cache still lists once
the node has them spent, picks `payTo`'s cell with `pickPayoutCell`, and is
built again (up to `retry.attempts`) if the node rejects it for a spent cell.
The charger's fee cell is picked the same way: at random among those no
transaction in the node's pool spends and no rejection named, so charges sent
at the same moment (by one server or several, with a fresh client each) do not
keep picking a fee cell another pending charge spends; the charger's own
pending change whose transaction the node does not know is taken only as a last
resort, as in `pickPayoutCell`. When every fee cell
checked is spent in the pool, nothing is sent and, after the last attempt, it
throws `SessionBalanceError` `"fee-busy"`. Charges at once need one fee cell
each, so a charger that charges many subscriptions in one block should hold as
many plain cells.

### `cancelSubscription(subscriber, deployment, subscription) → { txHash?, refunded, refundedTokens?, nothingFound? }`
Owner-mode sweep of everything left; no creator involved, no wait. Tokens come
back as one token cell (`refundedTokens`, token subscriptions only). Look-alikes
of the token planted under the lock (see `clearPlantedCells`) go back too, in
their own token cells.
`recoverSessions` also finds and sweeps subscriptions.

It returns once the node takes the sweep into its pool, not once it commits. A
charge spending the same cell can still win: one sent with a higher fee replaces
the cancel on a node with replace-by-fee, or a miner includes the charge first.
Its change then stays under the lock and the charger can go on charging. To tell
the subscriber "cancelled" with certainty, wait for the commit (for example
`await client.waitTransaction(txHash, 0, 120_000)`; it throws on a timeout,
which is also what a replaced cancel looks like) and call `cancelSubscription`
again: `nothingFound` confirms nothing is left; a new `txHash` means a charge won
the race, and that new sweep takes what it left (wait and check once more). A
signer that is not the
subscriber is refused (`SessionPolicyError` `"wrong-signer"`), and like every
owner sweep it needs one plain cell under the subscriber's lock
(`SessionBalanceError` `"no-owner-cell"`); both are thrown before anything is
signed. The same holds for `clearPlantedCells`.

### `clearPlantedCells(subscriber, deployment, subscription) → { txHash?, swept, refunded, refundedTokens?, more, nothingFound? }`
For cells a third party created under the subscription's lock, past
`MAX_SUBSCRIPTION_CELLS`, without cancelling. A cell is the subscription's own
when the transaction that made it is the opening (`subscription.openTx`) or
spent a cell under the subscriber's or the charger's lock (an opening, a
charge, the subscriber's top-up). Every other cell of the subscription's kind
goes back to the subscriber in one owner-mode transaction (one signature). The
subscription's own cells are not touched, so access and the charge schedule go
on as before. In a token subscription, look-alikes of the token are planted too:
cells typed with the token's code and longer args that start with the token's
(xUDT ignores what follows a zero flags word, and anyone can create them with 0
units; the indexer's type filter matches by prefix). Those an owner sweep can
spend (no flags) go back to the subscriber with their type; they never count
toward `MAX_SUBSCRIPTION_CELLS`.

One call keeps at most 64 cells of the kind, reads at most twice as many listed
cells per scan, looks up each creating transaction once, and sweeps at most 30
cells in one transaction, so with the subscriber's own input it stays within
32 inputs (a status reads it, and never takes it for a charge). `more` means
cells were left: call again once the sweep commits. When every cell was read
and none is the subscription's own, it is refused (cancel instead); with cells
left unread, the planted ones read are swept anyway. The transaction carries
`CLEAR_PLANTED_MEMO` (defined in `src/subscription.ts`, not exported from the
package) in the witness of the subscriber's own input, so a status does not
take it for a cancel.
`nothingFound` when nothing is planted. Pass `openTx` when you have it: an
opening with over 32 inputs cannot be told apart otherwise.

### `verifySubscription(client, deployment, outPoint, { charger, payTo, price, periodBlocks, minBalance?, account?, token?, minConfirmations? }) → SubscriptionCheck`
The creator's check, from the chain alone: the cell is live, under this
deployment (never an older one), untyped and without data, 112-byte args with
exactly these terms, at least `minBalance`; and the transaction that created it
paid `payTo` at least one price (the opening, or a charge), so a cell the
subscriber re-created to reset its age is refused. Returns `paidThroughBlock`
(that transaction's block plus one period) and `chargesLeft`. With `account`,
the creating transaction must carry `subscriptionMemo(account)` under the
subscriber's signature: check it once, at registration, on the opening's cell.
With `token`, the cell must be typed with exactly that token, with 160-byte args
(`max_per_tx` 0, the token's hash, the price in units); `minBalance` is in units,
and paid means token units into `payTo`'s cells of the token, covering every token
subscription the transaction creates for that address. Without `token`, a
160-byte cell is refused, and the reverse. `tokenBalance` is returned for tokens.
The creating transaction (here and in `subscriptionStatus`) is read with
`getTransactionNoCache`, never from the CCC client's cache. With
`minConfirmations`, the creating transaction must be that deep, or the result is
a `ConfirmationFault` (see "Confirmation depth").

A cell with 120-byte args (or 168 for a token subscription: the usual layout
plus a deadline) is accepted as a subscription too, but only under a deployment
whose binary parses those lengths (not hash type `type`, and the code hash on
`DEADLINE_CAPABLE_BINARIES`). Under any other (today's `TESTNET_DEPLOYMENT`, the
legacy ones) the binary refuses them in every mode, so the cell is frozen and
the check is `ok: false`; `subscriptionStatus` with a `subscription.deadline`
answers the same, and the payment check does not count such a cell. The check then carries
`deadline: { since, endsAt?, disabled? }`: after `endsAt` anyone may return
the cells to the subscriber, which ends access whatever was paid; `disabled`
when the deadline is malformed (no return path). `subscription.deadline` holds
the raw since, so `subscriptionLock` and the charge and cancel calls find the
cell. The payment check counts such cells as it counts 112/160-byte ones.
`openSubscription` writes one when given `deadline`.

### `subscriptionStatus(client, deployment, subscription, { openTx, account }, { minConfirmations? }?) → { ok, status: SubscriptionStatus }`
For a creator's server with no database: the subscriber sends its lock hash, the
opening's hash and its account id with every request. The opening must have paid
the first price into a cell under exactly this subscription's lock and committed
to `account`; then the live cells give `paidThroughBlock` (only cells created by a
payment count, plus a last charge that took the whole balance and left no cell),
`active` (tip within the paid period), `chargesLeft` and `nextChargeIn`.
Cancelling ends access at once. A token subscription counts its
payments in the token and adds `tokenBalance`; `chargesLeft` is then units / price.
Throws `SessionPolicyError` (`"too-many-cells"`) past `MAX_SUBSCRIPTION_CELLS`;
answer it as a conflict (the demo uses 409), not as unpaid. The subscriber clears
it with `clearPlantedCells`. A subscriber's spend after the last charge (a
cancel) ends the period of a charge that took the whole balance; a
`clearPlantedCells` cleanup, marked with `CLEAR_PLANTED_MEMO`, does not.

**Limit: one subscriber lock is one entitlement, whatever the account.** After
checking the opening, the status counts every paying cell under the
subscription's lock, with no link back to that opening. A subscriber who opens
with account A, cancels (the budget comes back; the cost is one price) and opens
again with the same terms under account B gets `active` for both proofs once B
is charged; repeated, n accounts ride on one ongoing price. Tying each charge to
the presented opening would mean walking every charge back to it (one lookup
per period since the opening, unbounded for a long subscription), and would
still not separate two cells opened side by side outside the library, which a
charge merges and so pays for both. So, without a database:

- grant by the subscription, not by the account: key what you give (the paid
  content, a seat, a quota) by `subscription.subscriberLockHash` and treat the
  account as a label; or derive the account from the lock (for example require
  `account` to be the subscriber's address), so each lock has one account;
- if accounts must be separate entitlements, keep a database: check the account
  once with `verifySubscription` at registration, store subscriber lock hash to
  account (first claim wins), refuse a second account for the same lock, and
  then use `subscriptionStatus` for the paid period only.

### `findSubscriptionCells(client, deployment, subscription) → { lock, cells, balance, tokenBalance, nextChargeIn }`
`nextChargeIn` is the number of blocks until a cell is a full period old and the
last charge (the newest spend of a cell under the lock by the charger) is too (0 = it can be charged now).
In a token subscription, only cells typed with the token count; `tokenBalance` is
their units (0 for CKB), `balance` their shannons.

### `MAX_SUBSCRIPTION_CELLS`
16: the most cells of the subscription's kind (plain CKB, or exactly its token)
under one subscription's lock that `subscriptionStatus`, `chargeSubscription`
and `findSubscriptionCells` read. The indexer lists only that kind (a token by
its type script and exact length, so look-alikes with longer args are left
out), and only cells really of that kind count. In the lock's history within
the last period, at most 64 transactions that spent a cell under the lock (only
the subscriber and the charger can) and at most 1024 that only created one
(skipped without a fetch) are read; older ones are never counted. Anyone can create cells under a lock and each costs RPC
calls, so past it they throw `SessionPolicyError` with reason `"too-many-cells"`
rather than answer from part of the cells (which could deny a paid-up
subscriber or leave a mature cell out of a charge). The subscriber sweeps the
planted ones back with `clearPlantedCells` and keeps the subscription;
`cancelSubscription` also reads every cell.

### `subscriptionLock(deployment, subscription)`
The session-lock script of a subscription: 112-byte args, or 160 with a token;
8 bytes more (120, 168) with `subscription.deadline`.

### `blocksForSeconds(client, seconds, sample?) → bigint`
About how many blocks `seconds` is, from the average block time of the last
`sample` (1000) blocks. An estimate; round up.

### Types: `Subscription`, `SubscriptionCheck`, `SubscriptionStatus`
`SubscriptionStatus.returned` is `true` when a deadline return sent the cells
back to the subscriber after the last charge; it ends access as a cancel does.
`Subscription` holds the five terms as lock hashes and numbers, and no private key;
a token subscription adds `token: { type }`, the plain script (JSON-safe as it is).

## A shared pixel board (CKB Place)

A board is an anyone-can-pay address. Each placement is a session payment that
tops it up with `price × pixels` and lists the pixels in its memo:
`spendInSession(…, { to: board, amount: placementPrice(n), topUp: true, memo: encodePlacement(pixels) })`.
The board is rebuilt from the chain with no database: find the transactions on
the board's lock, keep those `checkPlacement` accepts, `applyPlacements`. These
functions do no network I/O; the demo's `demo/app/place/chain.ts` does the reading.
A reader should allow for reorganisations: the demo's keeps blocks at least 12
below the lower of the node's and the indexer's tip as confirmed and lists the
blocks above again on every poll, so a placement from an orphaned block leaves
the board and one included again at another height is ordered by its new
position. `applyPlacements` orders whatever it is given.

Memo format, version 1: the bytes `"px1"` (`0x70 0x78 0x31`), then one
`x u8 | y u8 | colour u8` triple per pixel, 1 to `maxPixels` of them. One bad
triple makes the whole memo invalid.

### `PLACE_BOARD`
The demo's board: `{ width: 32, height: 32, colours: 16, price: 0.1 CKB, maxPixels: 32 }`.
Every function takes a `PlaceBoard` as its last argument and defaults to this one.

### `encodePlacement(pixels, board?) → Hex`
The memo for a placement. Throws `PlaceMemoError` for no pixels, more than
`maxPixels`, or a pixel off the board or outside the palette.

### `decodePlacement(memo, board?) → Pixel[] | undefined`
The pixels in a memo, in order; `undefined` for anything that is not a valid
version-1 memo for this board. Never throws: memos come from anyone. The length
is checked before anything is read, so a memo is at most `3 + 3 × maxPixels` bytes.

### `placementPrice(pixels, board?) → bigint`
`price × pixels`, in shannons.

### `placementMemo(tx, board?, inputs?) → { index, pixels } | undefined`
With `inputs` (the spent cells, resolved, in order): exactly one memo among the
witnesses a signature covers (the first witness of a secp256k1 lock group, or
one past the inputs), at an input's index, and it decodes. A memo in a witness
nobody signs (the session cell's, the board's) is ignored. Without `inputs`, the
cheap check before resolving any input: `undefined` means the transaction is
certainly no placement; otherwise the first witness at an input's index holding
a valid placement, which `checkPlacement` settles.

### `checkPlacement(tx, inputs, boardLock, board?) → PlacementCheck`
Whether a transaction is a valid placement, given its input cells resolved in
order: one valid memo among the signed witnesses (`placementMemo` with
`inputs`), in the first witness of a secp256k1 lock group that is not the
board's (the witness the payer's lock signs: `spendInSession` puts it on the
key cell), and the board's lock gained at least `price × pixels`, outputs minus
inputs. `{ ok: true, pixels, paid }` or `{ ok: false, reason }`.

### `applyPlacements(placements, board?) → BoardState`
The board after the placements, in chain order (block number, then position in
the block) whatever order they come in; last write wins. A row-major array of
`{ colour, txHash, blockNumber }`, `undefined` where nothing was placed.

### Types: `PlaceBoard`, `Pixel`, `Placement`, `PlacedPixel`, `BoardState`, `PlacementCheck`
`Placement` is `{ txHash, blockNumber, txIndex, pixels }`: a checked placement
and where it sits in the chain.

### `PlaceMemoError`
A placement that cannot be encoded, or a board that does not fit the format
(sides and palette 1–256, positive price).

## Keeping a session between page loads

### `indexedDbStore(idb?, key?) → SessionStore`
One session per `key` in IndexedDB. `save` refuses to replace a different
stored session (`SessionStoreConflict`: another tab got there first), and to
replace the same session's on-chain binding with none (a stale tab that never saw
the funding) or with a different one (another owner lock, `minInterval`,
recipient or token: the stored one finds the cells already funded); adding or
changing `openTx` alone is allowed. `clear(session)` forgets it only if it is still the stored one.

### `memoryStore() → SessionStore`
The same contract in memory, for tests and servers.

### `serializeSession(session)`, `deserializeSession(json)`
JSON with bigints and dates preserved; a newer storage version is refused.

### Types: `SessionStore`

### `SessionStoreConflict`
A different session is already stored under this key, or the stored copy of
this session has an on-chain binding the one being saved lacks or differs from
(its message then says so). `new SessionStoreConflict(message?)`.

## Off-chain transfers (v0.1)

### `sendInScope(session, client, { to, amount }, now?)`, `sessionAddress(session, client)`, `sessionSigner(session, client)`
The session key as a plain secp256k1 key, with the scope checked only in the
browser. Kept for the v0.1 flow; on-chain sessions use `spendInSession`.

### `ScopeError`
A request outside the session's scope. `reason` (type `ScopeReason`) says which
rule refused it, as on the other error types: `"session-expired"`,
`"amount-not-positive"`, `"over-max-per-tx"` (also a new token cell or a
`fundInSession` outflow over it), `"recipient-not-in-scope"`, `"no-token"` (a
token payment from a session without one), `"top-up-not-anyone-can-pay"`, or
`"request-shape"` (`amount` and `token` together, or neither). Match on
`reason`, not the message. `new ScopeError(message, reason?)`.
