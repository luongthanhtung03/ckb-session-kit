# Design: subscriptions

Status: **reviewed (26 Oct 2026), library built; see the review section at the end.** The finding below is
that subscriptions need **no change to the session lock**: the deployed lock
already enforces everything a subscription needs, once the session key is held
by the creator instead of the subscriber. That claim is what the review should
attack.

## Goal

A creator charges a fixed price once per period from a cell the subscriber
controls, with no app open and no wallet online on the subscriber's side, and
the subscriber can cancel at any moment. On-chain, the network guarantees:

- at most `price` per charge,
- at most one charge per period, per subscription cell,
- every charge goes to the creator's address and nowhere else,
- the subscriber can take everything back at any time, alone.

Out of scope here: subscriptions in tokens (built later on the same lock; see
"Token subscriptions" at the end); a price that changes over
time (cancel and open a new one); calendar periods.

## The idea: the creator holds the key

Today a session is opened by an owner for a key the owner's own browser holds.
A subscription is the same cell with the roles moved:

| Session lock field | Session (today) | Subscription |
|---|---|---|
| `owner_lock_hash` | the user's wallet | the **subscriber's** wallet |
| `session_lock_hash` | a key in the user's browser | the **creator's charger key** (a server key) |
| `max_per_tx` | the most one payment may move | the **price** |
| `min_interval` | optional rate limit | the **period**, in blocks |
| `recipient_lock_hash` | optional | the **creator's payout address** (required) |

Read against the lock's rules (contracts/session-lock/src/main.rs):

1. **Outflow.** A charge moves at most `max_per_tx` out of the subscription, fee
   included. The creator pays the fee from its own key cell, so the subscriber
   pays exactly the price.
2. **Rate limit.** Every input of the group must carry a relative `since` of at
   least `min_interval` blocks. The change of a charge is a new cell, so the next
   charge must wait another full period.
3. **No splitting.** A charge returns at most one change cell, so the creator
   cannot multiply cells to charge several times per period. The number of
   subscription cells is set by the subscriber (the library opens one).
4. **Recipient.** Outputs may only go to the subscription (change), the charger
   key's own cell (not growing), the subscriber's wallet, or the payout address.
5. **No type scripts** on the subscription cell or its change, so nothing can
   freeze it.
6. **Owner mode.** Any transaction that also spends a cell of the subscriber's
   wallet may do anything: cancel = sweep everything back, at any time. The
   creator's signature is never needed.

So nothing new is enforced on-chain, and the deployed code hash
(`TESTNET_DEPLOYMENT`) serves subscriptions as it is.

## Two constraints that fall out of the lock

- **The payout address must not be the charger key's lock.** With a recipient
  set, outputs under the key's lock may not hold more than the key brought in
  (error 17, `KeyCellGrew`). A charge paid to the key's own lock would grow it,
  so it is refused. The creator uses two addresses: a charger key on the server,
  and a payout address (ideally anyone-can-pay, so any price can be added to one
  cell; without it each charge creates a new cell and must be at least 61 CKB).
  `openSubscription` refuses `payTo` equal to the charger lock before anything is
  signed. The charger key must also be a **key of its own**, not the key behind
  the payout address or any other income: it lives in the server's environment,
  and the lock bounds only what it can take from subscriptions. Give it nothing
  but a few fee cells (security audit, 30 Oct 2026, at the end).
- **One charge per transaction.** Rule 4 applies per subscription: an output
  belonging to another subscriber's cell is "anyone else" to this one. A creator
  with many subscribers sends one transaction each per period. This is a limit,
  not a hole.

## Periods are in blocks

`since` in this lock is a relative block number, so a period is a block count. A
month on mainnet is roughly 260,000 blocks at about 10 s each, but block time
varies with difficulty. The library offers `blocksForSeconds(client, seconds)`,
estimated from the node's recent headers, and states the result as an estimate.
A creator who wants "no more than monthly" should round up.

## Who learns what

The indexer can search a lock by args prefix, and the args start with the
subscriber's lock hash, so the **subscriber** finds their subscriptions directly
(`findOwnedSessionCells` already does this). The **creator** cannot search by the
charger key, which sits in the middle of the args. So the subscriber's app sends
the creator the funding transaction hash, and the creator checks it on-chain:

`verifySubscription(client, deployment, outPoint, expected)` reads the cell and
confirms code hash, charger, payout address, price, period, and a minimum
balance. Nothing is trusted from the request but the out point, the same pattern
as `verifyAccess`.

## Library surface (proposed)

As proposed before the build. The built functions differ (`chargeSubscription`
takes `payTo`, `budget` is optional with a token, `Subscription` holds no out
point): [`docs/API.md`](../API.md#subscriptions) is the reference.

```ts
openSubscription(subscriber: ccc.Signer, deployment, {
  charger: string;      // the creator's charger key address
  payTo: string;        // the creator's payout address (anyone-can-pay recommended)
  price: bigint;        // shannons per period
  periodBlocks: bigint;
  budget: bigint;       // capacity put in the subscription cell
}): Promise<{ txHash; subscription: Subscription }>

chargeSubscription(charger: ccc.Signer, deployment, subscription, { topUp?: boolean })
cancelSubscription(subscriber: ccc.Signer, deployment, subscription)
verifySubscription(client, deployment, outPoint, expected)
blocksForSeconds(client, seconds)
```

`Subscription` is plain data (subscriber lock, charger lock hash, payout lock
hash, price, period, the cell's out point), safe to store on both sides; unlike a
`Session` it holds no private key. Opening needs one subscriber signature and
creates **one** cell (no key cell: the creator already owns charger cells).
`chargeSubscription` reuses the spend path of `spendInSession` (mature cells
only, one change cell, fee from the key cell, `topUp` into an anyone-can-pay
payout cell).

Charges until the cell runs dry: a subscription cell with a recipient needs 153
CKB to exist, so a charge must either leave at least that or take the whole
cell. The lock would let a charge take a whole cell holding less than the price
(any outflow up to the price), but `chargeSubscription` never builds such a
partial take: it takes the whole balance only when that is exactly one price
(so only with a price of 153 CKB or more), and otherwise refuses a charge that
would leave under 153 CKB, which then come back on cancel. `budget` of
`153 + n * price` CKB pays n periods exactly, and with a price of 153 CKB or
more so does `n * price`; anything left is returned on cancel. `chargesLeft`
counts by the same rule (review, 1 Dec, L1: it used to report one too few for an
exact multiple of such a price).

## Threats, and which rule answers each

| Threat | Answer |
|---|---|
| Creator charges more than the price | Rule 1 (error 12) |
| Creator charges twice in one period | Rule 2 (error 14); splitting first is refused by rule 3 (error 16) |
| Creator pays the charge to a third party | Rule 4 (error 13) |
| Charger key leaks | The thief can take the price once per period per subscriber, but only to the payout address or as miner fee (outflow counts fees), and keeps that power over every subscriber who has not re-opened under a new key. Rotating = subscribers re-open; cancel stops it at once |
| Creator freezes the cell with a type script | Rule 5 (error 18) |
| Creator refuses to let the subscriber leave | Owner mode needs no creator signature |
| Subscriber cancels right after being served | Inherent to pre-paid service: the creator charges at the start of a period, not the end |
| Creator charges just before a cancel lands | Inherent; at most one price, since a period has passed |
| Anyone adds a fresh cell under the same lock | Harmless: it only adds funds; `chargeSubscription` takes mature cells only (as `spendInSession` does since 14 Oct). Over `MAX_SUBSCRIPTION_CELLS` (16) such cells of the subscription's kind, a status or a charge is refused rather than read in part (30 Oct); the subscriber sweeps them back with `clearPlantedCells` and keeps the subscription (2 Nov) |
| Subscriber's wallet is a lock that signs nothing | `assertSigningLock`, as for sessions |

## How a payment history is reconstructed

`subscriptionStatus` keeps no database: it rebuilds the paid period from the
chain on every call. Anyone can create a cell under any lock, including one
with exactly this subscription's lock script and args, so the rule is about
which transactions count, not which cells exist. Line numbers are
`src/subscription.ts` as of this change.

**What renews a period.** A cell under the lock (or, for a charge that took the
whole balance and left no cell, the charge itself) gives a period of
`periodBlocks` from its transaction's block only if both hold:

1. The transaction paid the payout address. `paymentOf` (997-1049) sums the
   prices in the args of every subscription cell the transaction creates for
   this `payTo` (at least one price) and requires `payTo`'s plain CKB (or, in
   a token subscription, its units of exactly that token) to grow by that much,
   outputs minus inputs; every input must be found, and a transaction with
   over 32 inputs is refused before they are looked up.
2. The transaction is the proven opening or a charge (`renews`, 1147-1150).
   The opening is the hash the subscriber presents, and it must also carry
   `subscriptionMemo(account)` in the witness of an input under the
   subscriber's lock (`commitsToAccount`, 1052; checked at 1126-1130). A charge
   is a transaction with an input under the charger's lock (`spends`, 350).

**Why a third party cannot extend or fake it.** A transaction that only
creates cells under the lock, even one that pays `payTo` the full price in the
same transaction, is neither: it spends no charger cell, and it cannot be the
opening, because the account memo must sit on the subscriber's own input,
under the subscriber's signature. Only the charger can sign for a charger
input and only the subscriber for a subscriber input. Such cells count toward
the balance (a gift) but add no period. Tests: "counts a cell created by
another payment to payTo for nothing; a charge renews"
(`test/subscription.test.ts:671`), "refuses a stranger's paying transaction
presented as the opening, memo and all" (`:685`), "gives no paid period for a
cell the subscriber re-created to reset its age" (`:695`). The charger itself
can create a cell that renews by paying `payTo`; that is the creator granting
its own access, which it can always do. (`verifySubscription`, the check for a
single cell, accepts a paying transaction with an input under either the
subscriber's or the charger's lock, 951-953.)

**The newest charge, from the history.** The rate limit is per cell, so the
library also waits out the newest charge, read from the lock's transaction
history over the last period (`lastCharge`, 322-347). A spend under the lock
can only be made by the charger or the subscriber; a spend it cannot classify
(transaction or input not found, over 32 inputs) counts as a charge
(`isCharge`, 269-283), which can only delay the next charge and never adds a
period (`paymentOf` refuses such a transaction). Transactions that only created
cells are paged past without being fetched. Test: "counts a spend it cannot
tell apart as a charge" (`:1580`).

**Budgets: refuse, never answer from part.** Each call reads at most
`MAX_SUBSCRIPTION_CELLS` (16) cells of the subscription's kind (126-148,
216), 64 spends and 1024 creation-only entries in the history within the
window (`MAX_HISTORY`, `MAX_CREATED_HISTORY`, 222-232). Past any of them a
status or a charge throws `SessionPolicyError` with reason `"too-many-cells"`
(241-253) instead of answering from what it read: an unread cell or entry
could be the newest charge or a mature cell, so a partial answer could deny a
paid period or let a second price into one. Refusing grants nothing and
charges nothing. Tests: "reads up to MAX_SUBSCRIPTION_CELLS (16) cells, and
refuses one more rather than read part" (`:1318`), "refuses a charge over the
cap" (`:1328`), "still refuses, never stops short, past the budgets: spends,
then created-only entries" (`:1569`), "transactions that only created cells do
not count toward the spends read" (`:1555`); the demo's status route answers
such a refusal with 409 (`demo/app/api/subscription/route.test.ts:111`).

**Cost and recovery of a forced refusal.** A refusal is a denial of service,
never a wrong answer, and the planter pays for it with CKB it cannot get back
(only the subscriber and the charger can spend cells under the lock):

- Over the cell cap: 17 cells of the subscription's kind, at least 153 CKB
  each in a CKB subscription (about 2,600 CKB). The subscriber clears them at
  with `clearPlantedCells` (764), one signature per batch of up to 30, which
  sweeps every cell not created by the opening, a charge or the subscriber to
  the subscriber and leaves the subscription's own cells and charge schedule as they were (tests
  `:1436`, `:1537`; testnet: `npm run smoke:clear-planted`,
  `docs/evidence/2026-11-02-smoke-clear-planted.log`). Cancelling also works
  past the cap (`:1347`).
- Over the history budget: more than 1024 creating transactions within one
  period, each locking at least 153 CKB (201 in a token subscription), about
  157,000 CKB (1025 x 153) per blocked period. `clearPlantedCells` sweeps those
  cells to the subscriber, but the history entries stay, so status and charges
  stay refused until the entries are older than the window, one period after
  they committed (or the subscriber cancels and opens again). Cells typed with
  a script that refuses to be spent cannot be swept. A full fix needs the lock
  to record the last charge, and the deployed lock is fixed (see
  [SECURITY-EVIDENCE](../SECURITY-EVIDENCE.md), "A subscription's history can
  still be flooded, at a price").

The indexer and RPC node the library reads are trusted: a lying indexer can
hide cells or history, which this rule does not defend against.

## Open questions for review

1. Is there any path where the charger key, combining several subscribers' cells
   in one transaction, gets past rule 4? (Expected: no, each group sees the other
   cells' change as "anyone else".)
2. Does anything in owner mode let the creator act as the subscriber? (Expected:
   no, owner mode needs an input under the subscriber's own lock.)
3. Is a block-count period acceptable for users, or is an epoch or timestamp
   `since` needed? That would be a lock change, so it gets its own threat model.

## Plan

1. Review of this document (a separate reviewer).
2. CKB-VM tests for the subscription shape on the deployed binary: a charge
   accepted after the period, refused early (14), refused over the price (12),
   refused to anyone else (13), payout = charger refused (17), cancel by the
   subscriber alone.
3. Library functions above, unit tests, API.md entries.
4. `smoke:subscription` on testnet: open, charge, early charge refused by the
   node, second charge after the period, cancel. Explorer links in the README.
5. Demo page `/subscribe`, in the same terminal style.

## Review, 26 Oct 2026 (adversarial pass) — changes adopted

Full report: kept outside the repository (drafts/subscriptions-review.md). The
claim held for the subscriber's money: at most the price per period, paid only to
the payout lock, the subscriber or fees; nobody can block a cancel; batching
subscribers fails with error 13. It did not hold for the creator's revenue. All
fixes are in the library; the lock is unchanged.

| Finding | Change |
|---|---|
| H1 The first period was free: a new cell cannot be charged for a whole period, so open, use, cancel, repeat | The opening pays the first period to `payTo` in the same transaction |
| H2 In owner mode the subscriber can re-create the cell to reset its age and put charges off forever | `verifySubscription` requires the transaction that created the cell to have paid the price to `payTo` and returns `paidThroughBlock`; access follows payments, not the live cell |
| H3 Subscription cells are public: anyone could present someone else's | `account` is committed in the opening's witness under the subscriber's signature (`subscriptionMemo`) and checked by `verifySubscription` |
| H4 Period 0 (no rate limit), 80-byte args (no recipient), price 0, period ≥ 2^56 | Refused at open; the verifier accepts 112-byte args only |
| M1 Two live cells under one lock are one group: two charges per period | `openSubscription` refuses a live subscription with the same terms. A top-up is cancel and re-open |
| M2 A charger lock that needs no signature lets anyone trigger charges | `assertSigningLock` on the charger lock too |
| M3 Key-leak row understated | Threat table corrected |
| M4 Cancel needs a plain cell in the subscriber's wallet | Documented in the API |
| M5 Old lock code lacks errors 16-18; in the token layout bytes 80..112 are the token | Open refuses legacy deployments; the verifier pins the current code hash and 112 bytes |
| L1 With a price of 153 CKB or more, the lock lets the cell's last 153 be charged too | Documented. The library only takes a whole balance of exactly one price, never a partial last charge; anything smaller comes back on cancel (1 Dec) |
| L2 The charger can write data into the change cell, hiding it from the cell collector | Subscription cells are collected with or without data |
| L3 Races: charge against cancel, the shared fee cell, the shared payout cell | Inherent; a lost race is a retry. A cancel is only final once committed: confirm it by calling `cancelSubscription` again (`nothingFound`) after the commit (1 Dec). Fee and payout cells are picked against the node's pool (2 Nov, 1 Dec) |
| L4 The price must fit the payout lock's minimum cell | Checked before signing |

## Code review, 26 Oct 2026 (implementation)

Report kept outside the repository (drafts/subscriptions-code-review.md). The
open, charge and cancel transactions were built correctly; the gaps were in how
the creator decides it was paid. Fixed:

- **High:** a payment counted per transaction, so one price could open or renew
  several subscriptions with the same payout address. The creating transaction
  must now pay the sum of the prices of every subscription cell it creates for
  that address. A creator should still give subscriptions their own payout
  address. (This said the demo could share one with pay-per-read; the review of
  27 Oct showed it could not, see below.)
- A charge merges every mature cell, so extra cells cannot pay extra prices.
- At most 32 inputs are looked up per check; an input that cannot be looked up
  fails it; typed outputs do not count as payment.
- Demo: policy refusals answer 409, hashes are normalised, nothing of one
  wallet stays on screen after switching, no charge request while cancelling,
  and an opening that never landed can be forgotten.

Not changed: a short lapse of access at each renewal until the creator's charge
lands (a grace window would let a cancelled subscriber in too), and access at zero
confirmations, as with paid reads.

## Token subscriptions (27 Oct 2026)

Status: **built on the same deployed lock; proven on testnet 27 Oct (README).** A
subscription paid in an xUDT token (a stablecoin, say) instead of CKB. The token
session layout (docs/design/token-sessions.md) already bounds token units per
spend, so this is again only a choice of args, not a lock change.

### Args (160 bytes, the token session layout with a recipient)

| Session lock field | Token subscription |
|---|---|
| `owner_lock_hash` | the subscriber's wallet |
| `session_lock_hash` | the creator's charger key |
| `max_per_tx` (CKB) | **0**: no CKB ever leaves the subscription |
| `min_interval` | the period, in blocks |
| `token_type_hash` | the token's xUDT type script (plain: no flags) |
| `max_per_tx_token` | the **price**, in token units |
| `recipient_lock_hash` | the creator's payout address |

`Subscription` gains an optional `token: { type }`. `price` is always the unit of
the subscription's asset: shannons without a token, token units with one. The
subscription cell is typed with the token and holds `amount` units plus its own
occupied capacity (282 CKB); that CKB stays in the cell until cancel.

### Rules as applied

- **The payout address must be anyone-can-pay and hold a live cell of the
  token.** A charge tops that cell up. A new token cell needs about 142 CKB, and
  `max_per_tx` 0 lets no CKB out of the subscription to pay for it (the charger
  could pay it from its own key cell, which the lock allows, but a creator paying
  142 CKB per charge is not a design). `openSubscription` refuses any other payout
  address, and a payout address with no cell of the token.
- **Opening** pays the first period in tokens into that cell, in the same
  transaction (review H1), and commits the account memo as for CKB (H3).
- **Charging** merges every mature token cell of the subscription into one
  change cell: typed with the token, exactly 16 data bytes (rule 6 refuses
  anything else), holding the tokens in minus the price, and exactly the CKB in
  (outflow 0). The charger pays the fee from its own plain cell.
- **Verification** accepts 160-byte args only when a token is expected, and
  112-byte args only when none is; the token type hash, `max_per_tx` 0 and every
  other term must match. "Paid" is token units to `payTo`: outputs minus inputs,
  counting only cells under `payTo` typed with exactly that token and with at
  least 16 data bytes, and it must cover the prices of every token subscription
  for that payout address and token that the transaction creates. The 32-input
  cap and fail-closed input lookups are unchanged.
- **Cells found** for a token subscription are those typed with the token and
  holding at least 16 data bytes; plain CKB someone sends to the same lock holds
  no tokens, cannot pay a price, and is left to `recoverSessions`, which sweeps by
  the args prefix.
- **Cancel** is the owner sweep, which already returns tokens as one token cell.

### Threats

| Threat | Answer |
|---|---|
| Charger takes more than the price in tokens | Rule 6 (error 20) |
| Charger takes CKB from the subscription (as fee or payment) | `max_per_tx` 0: one shannon of outflow fails with error 12 |
| Charger charges twice in a period, or splits first | Rules 2 and 3 (errors 14, 16), unchanged |
| Charger pays the tokens to a third party | Rule 4 (error 13) |
| Charger parks tokens in its key cell | Rule 7 (error 17) |
| Charger types the change with a script it controls, or stuffs its data | Rules 5 and 6 (errors 18, 19) |
| Charger burns up to the price instead of paying it | Accepted (xUDT allows outputs below inputs): the subscriber loses no more than a charge, and the creator is not paid, so the creator's check fails |
| A payment counted twice: one token payment for two subscriptions, or a CKB payment counted for a token one | Paid is summed per asset; the owed sum covers every subscription output for that payout address and token |
| Token issuer upgrades or mints the token | Inherent to the token (token-sessions threat 8): only plain xUDT is accepted, and the subscriber trusts the token they pay in |
| Someone plants token or CKB cells under the subscription lock | Only adds funds; charges take mature token cells only |
| Subscriber re-creates the cell to reset its age | As for CKB (H2): the creating transaction paid nothing in tokens, so it is refused |

## Review, 27 Oct 2026 (token subscriptions and the demo)

Report kept outside the repository (drafts/review-27oct.md). On-chain the
claims held: no more than the price in tokens per period, no CKB out, no key
cell growth. Fixed in the library and the demo:

- **Medium: one payment counted as a paid read and a period.** Any transaction
  that paid `payTo` and created a cell under the subscription's lock renewed it,
  and the demo used one address for reads and subscriptions. Now only the proven
  opening or a charge (a transaction spending a cell of the charger) renews in
  `subscriptionStatus`, and `verifySubscription` wants the subscriber's or the
  charger's input in the creating transaction. The demo's subscriptions pay into
  an address of their own (the creator's key, anyone-can-pay with one more args
  byte; `npm run setup:subscription-payout`).
- **Medium: a planted cell of 2^128-1 free tokens blocked charges and the
  cancel**, since xUDT refuses inputs whose amounts overflow. Charges and the
  cancel now take only cells whose sum fits; the planter's own tokens stay behind.
- Low: the cancel also sweeps untyped cells under a token subscription's lock (a
  charger can leave the last change untyped); the demo's asset switch can no longer
  let a stale lookup win.

Not changed: the status and charge routes have no rate limit (the demo runs on
testnet; a real creator would put its own limits in front).

Review, 28 Oct: the overflow guard kept cells in indexer order, so a planted cell
listed first could push out the subscriber's own and the cancel swept only the
planted one. The guard (`withinU128`, shared with sessions and `recoverSessions`)
now keeps cells created by the subscriber or the charger first, then the smallest
amounts.

30 Oct: a charge that takes the whole balance (a balance of exactly one price,
with a price of 153 CKB or more, L1) leaves no change cell. The wait after the last charge was
measured from that change cell, so a younger top-up left behind could be charged
as soon as it matured, under a period after the last charge; and
`subscriptionStatus`, which reads paid periods off live cells, ended access the
moment the last period was paid. Both now read the last spend from the indexer's
history of the subscription's lock (the newest transaction with an input under
it, looking back one period): the charge waits a period from it, and the status
counts it as paid when it spent a charger cell and paid `payTo` the price. Any
spend counts for the wait, since only the charger can spend in session mode and
an owner sweep takes every cell; a cancel is still the newest spend, so it still
ends access at once. The lock is unchanged.

## Security audit, 30 Oct 2026

**Medium: the demo's charger key was the creator's key.** `CHARGER` in the demo
carried the same blake160 as the creator's anyone-can-pay address (every paid
read and minute) and as `PAY_TO`'s key part. `CHARGER_KEY` sits in the server's
environment (Vercel), so whoever could read that environment could spend all of
the creator's income, not only take one price per period from subscriptions as
the lock allows. The charger must be a key of its own that holds only a few fee
cells: then a leak of the server's environment costs at most those fee cells
plus what the threat table above already allows (one price per period per
subscriber, to the payout address). `npm run setup:charger` makes such a key
(`.env.charger`, gitignored) without sending anything. Rotating it changes every
subscription's lock args, so subscriptions opened under the old charger are not
found under the new terms: their subscribers cancel (or `recoverSessions`) and
open again.

**Low-Med: one status request could cost thousands of RPC calls.** Anyone can
create cells under a subscription's lock. `subscriptionStatus` looked up each
cell's creating transaction and then every input of it (up to 32), with no cap
and no de-duplication: 100 cells planted by one 32-input transaction cost 3,307
RPC calls per request to an unauthenticated route. Now:
- At most `MAX_SUBSCRIPTION_CELLS` (16) cells of any kind under the lock are read
  by a status or a charge (and at most 64 recent transactions of its history).
  Beyond that the call throws `SessionPolicyError` with reason `"too-many-cells"`;
  the demo answers it with 409. It is never answered from part of the cells: the
  unread ones could hold the newest charge (a paid-up subscriber would be told
  unpaid, with a wrong balance) or a mature cell (a charge that left it out would
  let it pay a second price in the same period). Refusing grants no access and
  charges nothing, so no planted cell can grant or deny access by being read or
  skipped. Planting 17 cells to block a subscription costs over 2,600 CKB, which
  go to the subscriber: `cancelSubscription` reads every cell (no cap; the reads
  are the subscriber's own) and sweeps the planted ones back with the rest.
- Each creating transaction is fetched and checked once per call, however many
  cells it made.
- A creating transaction whose outputs to `payTo` already hold less than it owes
  is refused before any of its inputs is looked up.
- The charge picks its fee cell from the first 64 cells under the charger's lock
  (at most 16 that qualify): any one of them pays a fee.

## Mentor review, 2 Nov 2026: planted cells without cancelling

Cancelling and opening again was the only way past the cap. Now:
- **Only the subscription's kind counts.** A status, a charge and a cancel list
  cells with the indexer's type filter: no type script for a CKB subscription,
  the token's type script for a token one. A cell under any other type script is
  never listed. It could not pay a price anyway, and one whose type script
  refuses to be spent could never be swept, so it would have blocked the
  subscription for good.
- **`clearPlantedCells`.** The subscriber sweeps planted cells of the
  subscription's kind back to itself in owner mode, one signature. A cell stays
  when the transaction that made it is the opening (`openTx`) or spent a cell
  under the subscriber's or the charger's lock (`ownOrigin`, as `withinU128`
  uses). Nobody else can sign for those. The subscription's own cells are not
  touched: their age, and the payments that made them, still give access and the
  charge schedule. One call reads at most 64 cells and fetches each creating
  transaction once; `more` says to call again after it commits.
- **Only the charger's spends date the last charge.** The cleanup spends cells
  under the lock, and the old rule (any spend is a charge) would have pushed the
  next charge a full period back. Now a spend is a charge when an input is under
  the charger's lock (the last input first: a charge puts the charger's cell
  there). A spend that cannot be told (not found, over 32 inputs) still counts as
  a charge: that can only delay a charge, never allow two in a period. This costs
  one transaction look-up and usually one input look-up per status, more only
  after the subscriber's own spends.
- **A cancel still ends access at once.** A subscriber's spend after the last
  charge stops a charge that took the whole balance from counting as a paid
  period. `clearPlantedCells` refuses when none of the cells is the
  subscription's own, so it never ends a period by itself.

Trade-off: the bound on reads is unchanged (16 cells of the kind, 64 recent
transactions), so a third party can still block status and charges for a while,
at a cost of at least 153 CKB per plain cell (282 per token cell), which the
subscriber then keeps. Planted creations still count toward the 64 recent
transactions until they are a period old. The cleanup's own reads are the
subscriber's, bounded per call. (Changed by the Week 6 review below.)

## Week 6 adversarial review, 2 Nov 2026

- **M1: look-alike tokens.** The indexer matches a type filter by args prefix,
  and xUDT with a zero flags word ignores the bytes after it, so anyone could
  create zero-amount `xUDT(token.args ++ anything)` cells under a token
  subscription's lock (shown in CKB-VM). They counted toward the cap but were
  never swept. The filter now also gives the exact script length (33 bytes plus
  the args, as CCC's `completeInputsByUdt` does), only cells really of the kind
  count, the listing is read at most 8 times the cap deep, and
  `clearPlantedCells` and `cancelSubscription` sweep spendable look-alikes (no
  flags) back to the subscriber with their type.
- **M2: the history budget.** Only spends (subscriber or charger) count toward
  the 64 recent transactions; creation-only entries are paged past (128 per
  page) under their own budget of 1024 (`MAX_CREATED_HISTORY`); an entry older
  than the window is never counted. Past either budget a status or a charge is
  still refused rather than stop short. Residual: over 1024 planting
  transactions within one period block it, at about 157,000 CKB per period.
- **L1:** with cells left unread, a scan that found only planted cells sweeps
  them instead of telling the subscriber to cancel.
- **L2:** a cleanup carries `CLEAR_PLANTED_MEMO` in the witness of the
  subscriber's own input (covered by the subscriber's signature); a status does
  not take it for a cancel, so a charge of the whole balance stays paid. A
  subscriber who marks a real cancel with it keeps access only through a
  period already paid for.
- **L3:** at most 30 planted cells per cleanup transaction, so it stays within
  the 32 inputs a status reads and is never dated as a charge.

## Review, 1 Dec 2026

- **LM1: the charger's fee cell.** A charge took a random fee cell from the
  indexer, with no pool check, and the retry clears CCC's cache (the only thing
  that hid the client's own pending spend), so two charges in one block over one
  fee cell failed every attempt. The fee cell is now picked like a payout cell:
  pool-checked (`get_live_cell` with the pool), never one a rejection named; with
  every fee cell spent in the pool nothing is sent, and after the last attempt
  the charge throws `"fee-busy"`. Charges at once need one fee cell each.
- **L1: the last charge.** The lock lets a charge take a whole cell holding less
  than the price, but the library takes a whole balance only when it is exactly
  one price; a smaller remainder comes back on cancel. The docs now say so, and
  `chargesLeft` counts the whole-balance charge (it reported one too few for an
  exact multiple of a price of 153 CKB or more).
- **L2: a stateless status grants by lock, not by account.** A subscriber who
  cancels and re-opens with the same terms can present every account they ever
  opened with, since the status counts every paying cell under the lock with no
  link to the presented opening. Not fixed in code: a lineage walk costs one
  lookup per charge since the opening (unbounded for long subscriptions) and
  would not separate two cells opened side by side outside the library, which a
  charge merges. Documented in API.md (`subscriptionStatus`, "Limit") with the
  mitigations: key entitlements by the subscriber lock (or derive the account
  from it), or keep a database (first claim wins per lock).
- **L3: a cancel is final only once committed.** `cancelSubscription` returns on
  pool acceptance; a charge can still replace it (RBF) or be mined first.
  Documented: wait for the commit, call again, `nothingFound` confirms.
- **L4: an opening always spends a cell under the subscriber's own lock.**
  Without `account`, CCC could fill an opening from the signer's other
  addresses and `verifySubscription` then refused the paid opening. One plain
  cell of the subscriber's own address is now added, or the opening refuses with
  `"no-owner-cell"` before signing.
- **Wording:** "at most once per period" is per cell; the library keeps one.
