# Changelog

This project follows [semantic versioning](https://semver.org/). The session lock is
deployed on CKB **testnet only**; there is no mainnet deployment yet.

## 2.8.1 (2026-12-19)

The session lock is unchanged since 2.8.0. One library fix (below, the first
under Fixed); the rest is demo, docs, tests and scripts.

### Added
- `npm run e2e:live-wallet`: opt-in checks that drive the session page, /read,
  /tokens, /place, /listen and /subscribe on testnet with a test wallet, deadline and
  countdown included (docs/evidence/2026-12-17-live-demo-deadline.log and
  docs/evidence/2026-12-18-live-demo-all-pages.log).
- docs/SECURITY-EVIDENCE.md covers the deadline return, the keeper and
  subscription deadlines.
- Demo: /listen offers the "return by" deadline like the other pages (off by
  default). With a deadline the page sets the 24-block rate limit
  (`DEADLINE_MIN_INTERVAL`) and 8 CKB more budget for the bigger cell, shows the
  deadline and the countdown in the session status, and the meter waits out the
  rate limit instead of sending a payment the lock would refuse. A minute plays
  in less than the interval, so the page says that with a deadline each minute
  plays and then waits for the next payment; off plays straight through as before.
  Checked live on testnet with the test wallet: the meter held minute 1 until
  the interval had passed, paid it, then waited again; the session was closed
  (docs/evidence/2026-12-19-live-demo-listen.log).

### Fixed
- `findExpiredSessions` / `findExpiredSessionsPage`: a subscription charged at
  least once is matched to its owner through its opening, the first transaction
  under the lock that spent the owner's cells. Only the lock's 4 oldest
  transactions were read, so 4 or more transactions that created cells under
  the exact args before the opening left `ownerLock` unset, and keepers could
  not return that subscription after its deadline (the owner could still
  sweep; nothing could be sent elsewhere). The scan now reads the lock's
  history oldest first, up to 64 transactions, and stops at the first that
  spent the owner's cells, so the usual case reads one. Each planted
  transaction leaves a cell that only the owner can spend. The owner lock is
  still accepted only when its hash is the one in the args. No API change.
- Demo: /subscribe found an open subscription with a deadline only in the
  browser that opened it (localStorage). It now reads the wallet's open
  subscriptions from the chain (one indexer prefix search on the
  subscription's args, every deployment), shows them with empty storage, and
  lets you pick when there are several. localStorage still holds the account
  id, which the chain cannot give. One entry per deadline: a subscription
  without one under both the current and the legacy lock is listed once.
  Checked live on testnet
  (docs/evidence/2026-12-18-live-demo-subscribe-discovery.log).
- Demo: the rate-limit countdown did not show after an open or a payment, and
  the pay button stayed enabled. A cell is listed before its transaction has a
  block, and the page kept that first empty answer; it now asks again until the
  block is known.
- Demo: a node that could not be reached during a page's own 10 s refresh gave an
  uncaught "Failed to fetch". The page keeps what it last showed and the next poll
  tries again. The session page's "refresh" button now says why it failed in the
  page log.
- Demo: /place lost a placement for good when get_transaction had no answer for
  it in a confirmed block and the next poll read a lower tip (a lagging RPC
  host): it was dropped, or shown once and then dropped, until a reload.
- Demo: right after /subscribe followed another subscription (a pick, or the
  chain's list changing), the page still held the previous one's reads until
  the refresh answered. A cancel in that window swept under the previous one's
  deployment, found nothing and deleted the account id kept in this browser,
  and the previous one's status could ask the creator to charge the new one.
  The reads are now kept with the subscription they are about, and a cancel
  that finds nothing keeps the account id (also when clicked before the indexer
  lists a fresh opening).
- Demo: /subscribe discovery counted every cell its prefix search listed
  toward its 64-cell cap, so 64 planted cells under the subscription's args
  plus junk could hide a real subscription from a browser that does not keep
  it. Only matching cells count now; at most 512 cells are read per deployment.
- `npm run evidence` failed on 2.8.0: it took returns that lost a race for
  missing transactions, and did not know the 14 Oct lock as a legacy one.
- README and the security evidence described the previous lock binary (size,
  cycles, data hash); they describe the deployed one.
- The fuzz test comparing the old and new lock compared the new one with itself
  since the 8 Dec deploy. It runs the 2.6.0 binary again; both agree.

## 2.8.0 (2026-12-17)

### Added
- `openSubscription` takes `deadline: { at: Date } | { block: bigint }`: a
  subscription that ends on its own. The deadline goes into the subscription's
  args (120 bytes, 168 with a token); after it anyone, a keeper included, with
  no signature, may return what is left to the subscriber (`revokeExpired`),
  which ends access as a cancel does. Charges and the cancel work as before
  until a return commits. The same checks as `openSession`'s `deadline`, with
  `periodBlocks` as the rate limit and no `expiresAt`: reason
  `"deadline-terms"` for a deadline in the past, invalid or out of range, a
  `periodBlocks` under `DEADLINE_MIN_INTERVAL` (24) or `"expiresAt"`; reason
  `"deadline-unsupported"` for a deployment `assertDeadlineCapable` does not
  pass. The cell occupies 8 CKB more (161 CKB; 290 with a token). The returned
  `Subscription` carries `deadline`, which every other call already used to
  find a deadline subscription's cells. Off unless asked. This settles open
  decision 5 of docs/design/deadline-revoke.md. The session lock is unchanged:
  the deployed binary (0x9007…) already reads a subscription's deadline.
- `npm run smoke:subscription-deadline`: on testnet, a subscription opened with
  a block deadline, charged once before it, a return refused by the node before
  it, and returned by the keeper's search after it
  (docs/evidence/2026-12-17-smoke-subscription-deadline.log).
- Demo: /subscribe offers the same return-by choice as the session pages (off,
  1 h, 24 h, 7 d), shows the deadline, and says when a return ended the
  subscription. The browser keeps the deadline with the opening and sends it to
  the server, since it is part of the subscription's lock.

- Demo: the session page, /read, /place and /tokens offer a "return by" choice
  (off by default; 1 h, 24 h, 7 d) that opens the session with a deadline, show
  it in the session status and the recover panel, and never offer a value
  `openSession` would refuse. With a rate limit (any deadline needs one), the pay
  button waits and counts down the blocks until the next payment is allowed,
  instead of letting the lock refuse it.

### Fixed
- `findExpiredSessions` / `findExpiredSessionsPage` without `ownerLock` now find
  the owner's lock for a session or subscription whose live cells were made by
  a key spend or a charge: after the cells' creating transactions, they look
  at the lock's oldest four transactions (the opening spent the owner's cells).
  Before, a subscription charged even once was listed without `ownerLock`, so a
  keeper that serves every owner skipped it.
- Demo, CKB Place: the board reader (`demo/app/place/chain.ts`) follows chain
  reorganisations. Blocks at least `REORG_DEPTH` (12) below the tip are kept as
  confirmed; the blocks above are listed again on every poll, so a placement
  from an orphaned block leaves the board, and one re-included at another height
  is ordered by its new (block, position in block). Before, every transaction
  read was kept for good at the position first seen, until a reload. Verdicts on
  the recent transactions are cached, so a poll fetches only new ones. The
  library is unchanged: `src/place.ts` exports no scanner, and `applyPlacements`
  orders whatever it is given.
  Confirmed only up to the lower of the node's and the indexer's tip
  (`get_indexer_tip`), so a lagging indexer never makes the reader skip a block.

## 2.7.1 (2026-12-17)

### Fixed
- `REVIEWED_OWNER_LOCK_BUILDS` lists JoyID's new testnet build, data hash
  `0x7821abbf9119f9accc9ba81c4f5d90b69afc4efeaf5886ecf31b2198b10806b7`
  (deployed 10 Dec 2026, tx `0x862537e61bfb73ce065ec7e7b3a5807d36cf2fdc9d41a215e265ddcfd51fcd8a`).
  Since that upgrade, opening a session or subscription for a JoyID owner on
  testnet raised `"owner-lock-build-unreviewed"`, which apps that stop on it
  (CrowdCell) show as sessions being unavailable. Reviewed against the build it
  replaced by strings and a disassembly diff: it adds a SPHINCS+ signature path
  over the same sighash_all message and no partial-signing mode
  (docs/evidence/2026-12-12-joyid-testnet-build.md, docs/design/owner-locks.md).
  The replaced build `0xd2c0f2f6…` stays listed. Mainnet JoyID is unchanged.
  The session lock binary is unchanged.

## 2.7.0 (2026-12-09)

A deadline revoke path, built, reviewed and deployed on testnet (8 Dec 2026):
a new session-lock binary (code hash 0x9007…, tx 0x33675bda…5360) is now
`TESTNET_DEPLOYMENT`; the previous 0xab41… moved to `TESTNET_LEGACY_DEPLOYMENTS`
and stays spendable. Sessions without a deadline behave as before. New:
`npm run smoke:deadline`, `npm run smoke:keeper`. Design:
docs/design/deadline-revoke.md; implementation notes:
docs/design/deadline-revoke-impl-notes.md.

### Added
- Session lock: return mode. Args may carry a deadline in 8 more bytes (88,
  120, 136, 168; absolute since, block number or timestamp in seconds, never
  epoch). With neither the owner nor the key present and a well-formed
  deadline, the lock accepts a transaction whose inputs are all this group's
  cells, each carrying the deadline as its since, with exactly one output under
  the owner's lock (untyped and empty, or in a token session the token with 16
  bytes and every unit), and a fee of at most 100,000 shannons. New errors 21
  (deadline not reached), 22 (foreign input), 23 (bad output), 24 (fee over the
  cap). Owner mode and session mode are unchanged; a malformed deadline disables
  return mode only. On 80/112/128/160-byte args the new binary returns the same
  codes as the deployed one (CKB-VM suite and an old/new differential fuzz).
  9,448 bytes, against 7,656.
- `openSession(..., { deadline: "expiresAt" | { at } | { block } })`, refused
  with `SessionPolicyError` reasons `"deadline-terms"` (past, out of range,
  before `expiresAt`, `minInterval` under `DEADLINE_MIN_INTERVAL` = 24) and
  `"deadline-unsupported"` (a deployment `assertDeadlineCapable` does not pass,
  such as every legacy testnet deployment).
- `revokeExpired`, `findExpiredSessions`, `findExpiredSessionsPage` (one
  indexer page and a cursor), `planReturns`, `deadlineState`,
  `MAX_RETURN_INPUTS`, `EXPIRED_PAGE_DEFAULT` / `EXPIRED_PAGE_MAX`: keeper
  tools; `examples/keeper.ts`.
- `assertDeadlineCapable`, `DEADLINE_CAPABLE_BINARIES`, type `DeadlineCapable`;
  `sessionLockArgs` / `sessionLockScript` take `params.deadline` only with one.
- `decodeSessionArgs` (all eight lengths, type `SessionArgs`),
  `deadlineWellFormed`, `deadlineOf`, `absoluteTimestampSince`,
  `absoluteBlockSince`, `MAX_DEADLINE_SECONDS`, `REVOKE_FEE_CAP`;
  `SESSION_LOCK_ERRORS` 21-24.
- `OnChainBinding.deadline` (stored by `serializeSession`),
  `Subscription.deadline`, `SubscriptionCheck.deadline`,
  `SubscriptionStatus.returned`, `RecoverResult.returned`.

### Changed
- `verifySubscription`, `subscriptionStatus` and the payment check also accept
  120/168-byte subscription cells (the usual layouts plus a deadline), only
  under a deployment whose binary parses them; under any other such a cell is
  frozen and reported `ok: false`.
- `findOwnedSessionCells` / `recoverSessions` keep deadline-length cells only
  under a deployment on `DEADLINE_CAPABLE_BINARIES`, and `recoverSessions`
  counts a session a deadline return took first as `returned`, not `failed`:
  only after a `Dead` refusal for one of its cells and with the spending
  transaction found, its one output under the owner's lock. A key spend, an
  unindexed spend or an `Unknown` refusal stays `failed`.
- `findExpiredSessions` reads every cell under the search, `limit` per
  indexer request, following the cursor (it stopped after 1000 cells, so
  planted cells could hide real sessions), and lists nothing under a binary
  without the return path.
- Tests: the whole session-lock CKB-VM suite runs on the deployed binary, on
  the new binary with legacy args, and on the new binary with malformed and
  well-formed deadlines appended.
- `openSession` refuses a `{ block }` deadline the chain could reach before
  `expiresAt` (reason `"deadline-terms"`), as it refuses an earlier `{ at }`:
  the block must be at least `ceil((expiresAt - now) / 8)` above the tip, 8 s
  (new export `DEADLINE_FASTEST_BLOCK_SECONDS`) being CKB's fastest target block
  interval (review I3).
- `assertDeadlineCapable` checks, and its `DeadlineCapable` keeps, a deep-frozen
  copy of the deployment, not the caller's object: changing that object later
  no longer changes what `sessionLockScript` compares against (review I1).
- CI: the `session-lock` job rebuilds the lock itself on every run (dependencies
  stay cached) and runs the deadline, fuzz and property CKB-VM suites against
  that build, with `HOST_LOCK_BUILD=1` so the Linux build's behaviour is tested
  without claiming its host-specific hash; the `lock-hash` job still checks the
  deployed hash (review I4).

## 2.6.0 (2026-12-07)

Library only: the session lock is unchanged (same code hash, no redeployment) and no
export changes its signature incompatibly. Minor because `pickPayoutCell` takes an
optional fifth argument (`lastResort`). The demo on Vercel builds from the repository.

### Fixed
- `pickPayoutCell` (top-ups) and `pickFreeCell` (a subscription charge's fee
  cell) no longer throw a false `"payout-busy"` / `"fee-busy"` when the only
  candidates left are this client's own pending outputs read by a node that does
  not hold the transaction that made them. `get_live_cell` with the pool answers
  "unknown" for such an output (a node behind a load-balanced or fallback URL
  other than the one that took the send), the same as for a spent cell. When
  every cell checked reads not live and none is left unchecked, an own pending
  output among them is now taken if `get_transaction` gives no transaction for
  it; a rejected send is retried as before. A confirmed cell that reads not live,
  or an own output whose transaction the node holds (pending, proposed,
  committed), is still never taken, so a cell a pool transaction spends is never
  picked on a node that can tell. The cache check before the pick
  (`withoutDeadCached`) drops such an output when its own `get_transaction`
  reaches the node that lacks the transaction (often, behind a load-balanced
  URL), which ended the payment in `"no-payout-cell"` /
  `"no-fee-cell"` (or a busy error). A payment's top-up (`spendInSession`) and a
  charge's top-up and fee pick (`chargeSubscription`) now keep that output as a
  last resort only (`pickPayoutCell`'s new optional
  `lastResort`), taken where they would otherwise refuse, after every free,
  unaskable or unchecked cell. An evicted or rejected transaction's output, the
  reason it is dropped (audit, 31 Oct), is then refused by the node with
  `Unknown(OutPoint)` and retried with that cell avoided and CCC's cache
  cleared, within `retry.attempts`. Balances, statuses, `collect` and a
  subscription's own cells still leave it out, and so does `openSubscription`,
  which is not retried (it adds a new cell for `payTo` instead).
- The demo's wallet client asks `https://testnet.ckb.dev/`, then
  `https://testnet.ckbapp.dev/`, over HTTPS only (`demo/app/nodes.ts`), with
  CCC's 30 s timeout per node. CCC's default in a browser asks
  `wss://testnet.ckb.dev/ws` first; when that handshake stalled, a page waited
  up to about 20 s for the testnet tip and Chrome logged "WebSocket connection
  to 'wss://testnet.ckb.dev/ws' failed", which failed the e2e smoke on 1 Dec
  (/read and /tokens, passed on rerun). The report-only CSP no longer lists
  `wss://testnet.ckb.dev`. The API routes' server-side clients are unchanged.

## 2.5.0 (2026-12-01)

Library only: the session lock is unchanged (same code hash, no redeployment).
No export changes its signature. Minor because `SessionBalanceReason` gains a
value (`"fee-busy"`): a `switch` over it that must be exhaustive needs a case.
From a review of the subscription and paywall code on 1 Dec.

### Added
- `SessionBalanceReason` `"fee-busy"`: a subscription charge found every fee
  cell of the charger it checked spent by another charge in the node's pool.
  Nothing was sent; `chargeSubscription` retries it like `"payout-busy"`.

### Fixed
- `chargeSubscription` picks the charger's fee cell against the node's pool
  (as `pickPayoutCell` does for payout cells) and never one a rejection named.
  It used to pick at random from the indexer, and the retry clears CCC's cache,
  the only thing that hid the client's own pending spend, so two charges in one
  block over one fee cell failed every attempt (LM1).
- `chargesLeft` (`verifySubscription`, `subscriptionStatus`) was one too few for
  a balance that is an exact multiple of a price of 153 CKB or more: the last
  charge takes the whole balance. The docs no longer say the last 153 CKB can be
  charged: the library never makes a partial charge; they come back on cancel (L1).
- `openSubscription` without `account` could build an opening with no input
  under the subscriber's own lock (CCC may fill it from the signer's
  anyone-can-pay address or an EVM wallet's PW-Lock), which `verifySubscription`
  then refused although the first price was paid. With or without `account`, one
  plain cell of the subscriber's own address is now added, or it throws
  `SessionBalanceError` `"no-owner-cell"` before signing; with `account` that
  replaces the old error without a reason (L4).
- `verifyAccess` counts only plain (untyped) cells toward a CKB price, as
  `paymentOf` has since 26 Oct and as API.md said (L6).
- `examples/paywall-server.ts`: body capped at 16 KiB, 400 only for a proof of
  the wrong shape, 503 with `retry` when the chain cannot be asked,
  `minConfirmations` passed (`MIN_CONFIRMATIONS`, checked at start: an integer
  from 0 to `MAX_MIN_CONFIRMATIONS`). `examples/node-quickstart.ts` stops waiting
  on a rejected or dropped transaction, and after a timeout. Both run `main()`
  when started directly, also through a symlink or junction (L5).
- Demo charge route: `"fee-busy"` is answered 503 with `retry`, like
  `"payout-busy"` (nothing was sent).

### Documented
- `subscriptionStatus` without a database grants by subscriber lock, not by
  account: a subscriber who cancels and opens again under another account is
  active under both proofs. Mitigations in API.md (L2).
- `cancelSubscription` returns once the node takes the sweep; wait for the
  commit and call again (`nothingFound`) to confirm (L3).
- The rate limit is at most once per period per cell; the library keeps one.

## 2.4.1 (2026-11-28)

Library only: the session lock is unchanged (same code hash, no redeployment).
No export changes its signature.

### Fixed
- `recoverSessions`: when the combined sweep was refused and the sessions were
  swept one at a time, each sweep searched for the owner's plain cell again.
  The previous sweep's change is not indexed until it commits, so where CCC's
  client cache did not know it (a sweep whose reply was lost, a cleared cache,
  a client without one) the search returned the cell that sweep had just
  spent, and every later session failed: about one session per call. Each
  sweep now spends the change of the last sweep sent, still pending, so one
  call recovers every session it can. A refused or unknown sweep leaves the
  chain where it was. If the node calls the chained change spent (`Dead`, or a
  pool conflict on a node with replace-by-fee on), that session's sweep
  searches once for another plain cell (a second signature if one is found);
  an `Unknown` answer keeps the chain. No search for a plain cell takes an
  input of a one-session sweep sent, or perhaps sent, earlier in the call.
  The chained cell goes in with its output and data, so CCC looks nothing up
  for it. Tests in `test/recover.test.ts`.

## 2.4.0 (2026-11-27)

Library only: the session lock is unchanged (same code hash, no redeployment).

### Upgrading from 2.3.0
Every 2.3.0 export keeps its signature. `recoverSessions` may now resolve, with
`error` set, where 2.3.0 threw (a fault on a later session after some sweeps
were sent, or may have been). Check `failed`, `error` and `unknown`, not just
whether it threw.

### Added
- `RecoverResult`, the type `recoverSessions` returns, with two new optional
  fields, `error` and `unknown`.

### Fixed
- `recoverSessions`: when the combined sweep was refused and the sessions were
  swept one at a time, a `SessionBalanceError` (such as `"no-owner-cell"`) or
  `SessionPolicyError` on a later session was thrown after earlier sweeps had
  been sent, so the caller lost their transaction hashes and believed nothing
  had happened. Once a sweep has been sent, the fault is now returned in
  `error`, with the sent sweeps in `txHashes`; the session it hit and the ones
  not yet tried count in `failed`. With nothing sent, it is still thrown as
  before. Tests in `test/recover.test.ts`.
- `recoverSessions`: a sweep whose outcome was unknown (`SendOutcomeUnknownError`:
  the send failed and its status could not be looked up, so it may still commit)
  was only counted in `failed`, and its transaction hash was lost; for the
  combined sweep, not even that. It is now returned in `unknown` (its
  `txHash` to look for), still never retried, and counts as possibly sent: a
  later fault no retry can fix is then returned in `error`, not thrown.

### Tests
- `test/setup-no-network.ts` (a vitest setup file) fails any unit test that
  tries to reach a host other than this machine, by `fetch`, `net`/`tls` or a
  raw TCP connect, even when the code under test swallows the error. The two
  tests that reached testnet (`test/contention.test.ts`,
  `test/owner-lock.test.ts`) no longer do.

### Docs
- README and walkthrough: the `recoverSessions` snippets read the result
  (`failed`, `error`, `unknown`).
- `docs/integration-walkthrough.md`: how an existing CCC dApp adds an opt-in
  session, step by step, with CrowdCell's pledge session (its PR #14) as the
  example.
- Accuracy pass against 2.3.0: API.md names the reason codes the 2.3.0 calls
  throw (`closeSession`, `recoverSessions`, the subscription calls) and the
  `spendInSession` change rule; README summarises 2.3.0; the browser example
  keeps a stored key when the funding's outcome is unknown
  (`SendOutcomeUnknownError`) and returns expired sessions so they can be
  closed. Under 2.3.0 below, "`ownerSweep`" (not a package export) means the
  owner sweep inside `closeSession`, `recoverSessions`, `cancelSubscription`
  and `clearPlantedCells`.

## 2.3.0 (2026-11-24)

Library only: the session lock is unchanged (same code hash, no redeployment).
From the hardening review of 24 Nov; tests in `test/review-24nov.test.ts`.

### Upgrading from 2.2.0
Every 2.2.0 export keeps its signature. Some calls that 2.2.0 accepted are now
refused, on purpose (details under Changed and Fixed):
- `openSession` on a session that is already open (`session.onchain` set, or a
  live cell under its key) throws `SessionPolicyError` with reason
  `"session-already-open"`. Call `createSession` for each opening.
- `openSession` on an expired session throws `SessionPolicyError` with reason
  `"session-expired"`.
- A session store refuses to replace a stored on-chain binding with a
  different one (`SessionStoreConflict`).
- `spendInSession` with both `amount` and `token`, or neither, throws
  `ScopeError`.

### Added
- `ScopeError.reason` (type `ScopeReason`), as on `SessionPolicyError` and
  `SessionBalanceError`: `"session-expired"`, `"amount-not-positive"`,
  `"over-max-per-tx"`, `"recipient-not-in-scope"`, `"no-token"`,
  `"top-up-not-anyone-can-pay"`, `"request-shape"`. Apps no longer have to
  match the message to tell an expired session from an amount over `maxPerTx`.
  `checkRequest`'s refusal carries the same value as `code` (its `reason`
  stays the message). `new ScopeError(message, reason?)`: the second argument
  is optional, so existing calls are unchanged.
- More `reason` codes where a UI branches on the refusal (messages unchanged):
  `SessionPolicyReason` gains `"session-expired"` (`openSession` on an expired
  session), `"wrong-signer"` (`closeSession` by a wallet that is not the
  session's owner; `chargeSubscription` by one that is not the charger;
  `cancelSubscription` and `clearPlantedCells` by one that is not the
  subscriber) and `"subscription-already-open"` (`openSubscription` with the
  terms of an open subscription). `SessionBalanceReason` gains
  `"no-owner-cell"` (an owner sweep in `closeSession`, `recoverSessions` or
  `ownerSweep` finds no plain cell under the owner's lock to prove ownership)
  and `"not-indexed-yet"` (`closeSession`'s "close again in a minute"
  refusals: the funding transaction is pending or proposed, or committed but
  not indexed yet, the session's cells are not indexed yet, or the indexer is
  behind the chain).

### Fixed
- `spendInSession` takes one more session cell rather than leave change below
  a session cell's size, as `fundInSession` already did: two 200 CKB cells now
  pay 150 CKB (one 250 CKB change cell) instead of throwing "the session would
  keep 50 CKB". It takes the largest cells first, not the indexer's order, so a
  small cell a stranger plants under the session lock (anyone can) no longer
  blocks payments. It still throws when all usable cells together would leave
  a sliver.
- The owner sweep (`closeSession`, `recoverSessions`, `ownerSweep`) takes its
  proof-of-ownership input only from the owner's lock itself, the one whose
  hash the session args hold. It used the wallet signer's `findCells`, which
  searches every address of the signer: with no plain cell at the main address
  but an anyone-can-pay cell under the same key (which anyone can create), or
  an EVM wallet's older Omnilock or PW-Lock cell, the sweep went out with that
  cell, the lock refused it (error 11) and `recoverSessions` reported the
  session as `failed`. Now that case throws the clear `SessionBalanceError`
  ("the owner needs one plain cell to prove ownership") before anything is
  signed.
- The fee of `spendInSession` and `fundInSession` comes only from cells under
  the session key's own lock. CCC's private-key signer also lists the
  anyone-can-pay addresses under the key's hash (anyone can create a cell
  there); when the key cell could not pay the fee, CCC took such a cell, and in
  a session with a recipient the lock refused the payment (error 17, key-cell
  growth) instead of the kit reporting `SessionBalanceError` `"no-fee-cell"`.
- `spendInSession` refuses a request with both `amount` and `token`, or with
  neither (`ScopeError`), before anything is built. The types already prevented
  it; from plain JavaScript, a token top-up with an `amount` took those
  shannons from the session into the key cell without the `maxPerTx` check.
- `findOwnedSessionCells` (and so `recoverSessions`) leaves out cells with
  token-session args (128 or 160 bytes) under `TESTNET_LEGACY_DEPLOYMENTS`:
  that code predates token sessions and fails on such args even in owner mode.
  A stranger could plant one (about 169 CKB, locked for good) to make every
  recovery that includes the legacy deployments fall back to one signature per
  session and report `failed >= 1`.
- `fundInSession`'s `check` hook (and so `sendWithSession`'s) gets a copy of
  the finished transaction. A `check` that changed it did so after the kit's
  outflow, change and key-cell checks, and `sendWithSession` signed the changed
  transaction; now the returned and signed transaction is the one checked.

### Changed
- `openSession` refuses a session that is already open: `session.onchain` is
  set, or a live cell is under its key. `SessionPolicyError` with the new reason
  `"session-already-open"`, before anything is signed. Opening the same session
  again with another wallet or other terms gave it a second session lock, and
  closing either sent both key cells to that one's owner. Call `createSession`
  for each opening, as the demos and examples already do. This costs one more
  indexer query per opening.
- `openSession` refuses an expired session (`SessionPolicyError`) before
  anything is signed. It used to fund it, and then every spend refused it and
  only `closeSession` got the funds back.
- `fundInSession` takes a single session cell holding exactly what the
  transaction needs, when there is one, instead of the first cells in indexer
  order plus a change cell: fewer inputs, no change cell.
- A session store (`memoryStore`, `indexedDbStore`) refuses to replace a stored
  on-chain binding with a different one (another owner lock, `minInterval`,
  recipient or token), with a `SessionStoreConflict` that says so: the stored
  binding is what finds the cells already funded under it. Adding or changing
  `openTx` alone is still allowed. `SessionStoreConflict` takes an optional
  message.

## 2.2.0 (2026-11-07)

### Added
- `minConfirmations` on `verifyAccess`, `verifySubscription` and (as a new
  fifth argument, `{ minConfirmations }`) `subscriptionStatus` (review, tracker
  #47 point 5). Default 0: committed is enough, exactly as before, with no
  extra RPC call. Confirmations are `tip - block + 1` (the payment's own block
  is the first). A payment valid in every other way but short of the depth
  gives `{ ok: false, code: "unconfirmed", reason, confirmations,
  minConfirmations }`; one whose block is no longer on the main chain (the
  node's header at that height, read without cache, has another hash) gives
  `code: "reorged"`. The tip is read once per call. In `subscriptionStatus` an
  opening short of the depth is refused that way, and a charge short of it does
  not renew yet: it shows as `status.unconfirmedThroughBlock`.
- `MAX_MIN_CONFIRMATIONS` (10000) and the `ConfirmationFault` type. A
  `minConfirmations` that is negative, fractional, not a number or bigint, or
  past the maximum throws a `RangeError` before any RPC call.
- Build pinning for type-id owner locks (review, tracker #47 point 2).
  `openSession` and `openSubscription` read the live code cell of an Omnilock,
  JoyID or Nostr owner lock referenced by type id and compare `ccc.hashCkb` of
  its data with the new `REVIEWED_OWNER_LOCK_BUILDS` (type `OwnerLockBuild`):
  mainnet Omnilock `0x768f3066…118d`, JoyID `0x4af7d832…1ebe`, Nostr lock
  `0x2effea19…9795`, and the builds deployed on testnet. A build not listed
  raises a `SessionWarning` with code `"owner-lock-build-unreviewed"` and the
  observed `dataHash`; a code cell that cannot be read raises
  `"owner-lock-build-unresolved"`. Neither refuses: throw from `onWarning` to
  stop. One indexer query per opening for these three locks; none for others.
  `checkOwnerLockBuild(lock, client, reviewed?)` runs the check alone.
  `openSubscription` takes `onWarning` too.

### Changed
- `AccessCheck`, `SubscriptionCheck` and `subscriptionStatus`'s result add the
  `ConfirmationFault` variant; the plain `{ ok: false, reason }` variant has
  `code?: undefined`, so `r.code === "unconfirmed"` narrows. Callers that only
  read `ok` and `reason` need no change.

### Docs
- `docs/design/owner-locks.md` (review, tracker #47 point 2): every unlocking
  path of each owner lock `assertSigningLock` accepts, what it signs, and
  whether it is accepted, from the deployed code (Omnilock `cd764d7`, the
  genesis secp256k1 and multisig scripts, nostr-lock `eef134e`; JoyID from its
  documentation only). No accepted path signs less than the whole transaction;
  the mainnet Omnilock has no CoBuild/open-transaction code. README, "Which
  wallets can own a session": never sign a partial transaction with a lock that
  owns sessions, and type-id upgrades of Omnilock, JoyID and the Nostr lock
  apply to open sessions.
- `docs/design/subscriptions.md`, "How a payment history is reconstructed"
  (review, tracker #47 point 4): which transactions renew a period (the proven
  opening, or a charge, and either must pay `payTo` the prices of the cells it
  creates), why cells a third party creates under the same lock add no period,
  how the scan and history budgets refuse rather than answer from a partial
  read, and what a forced refusal costs and how it is cleared, with file:line
  and test references. New test: a stranger's transaction that pays `payTo`
  and carries the account memo in its own witness is refused as an opening.
- README, "If the page is compromised" (tracker #47 point 5): the session key
  is raw hex in JavaScript memory and IndexedDB, so same-origin script can read
  it and sign within the lock's scope; what the lock still bounds on chain, what
  browser expiry does not, and what an app should do (CSP, small budgets,
  recipient and rate limit, server-side checks with `minConfirmations`, sweep
  on suspicion).

## 2.1.0 (2026-11-05)

### Added
- `fundInSession` and `sendWithSession`: fund a transaction the app built (its
  own inputs, typed outputs, cell deps and witnesses) from a session without a
  recipient, with no wallet prompt. The key cell pays the fee (default 2000
  shannons/KB, `DEFAULT_FUND_FEE_RATE`, the same on every retry). Refused
  before signing: a session with an on-chain recipient, an input under the
  owner's lock (owner mode), an outflow over `maxPerTx`. `sendWithSession`
  retries only when the node names one of the session's own cells as spent, and
  rethrows any other refusal (the app's own cell taken, an RBF refusal) for the
  app's loop. For CrowdCell pledges (CKBuilder-projects#6).
- `deadInputs` exported, `FundedTransaction`, `FundOptions`,
  `SendWithSessionOptions` types, and `SessionPolicyError` reasons
  `"session-has-recipient"`, `"owner-lock-input"`, `"app-tx-shape"`.
- CKB-VM tests of a session-funded pledge against CrowdCell's live testnet
  scripts (`scripts/fetch-crowdcell.ts` saves them; not committed), and
  `npm run smoke:fund-pledge`.
- `npm run smoke:pool-lag`: how long `get_live_cell(include_tx_pool=true)`
  still shows a just-spent input live, per answering node (mentor review,
  tracker #47, 3 Nov). On one node (testnet.ckb.dev) the node that took the
  send never showed the input live (158 polls); on testnet.ckbapp.dev (two
  backends) only the other backend did, in 13 of 20 sends, for up to about
  0.5 s. One kept-alive socket does not pin a backend there. Logs and table in
  docs/SECURITY-EVIDENCE.md.

### Documentation
- JoyID is accepted as an owner lock but reviewed from its documentation only:
  its contract is closed source. README and docs/API.md show how an app refuses
  JoyID owners itself before `openSession` (no option in the kit; no behaviour
  change).

## 2.0.0 (2026-11-03)

### Upgrading from 1.0.0
Every 1.0.0 export is still there with the same signature; new parameters are
optional. Some calls that 1.0.0 accepted are now refused, on purpose:
- `assertSigningLock`, `openSession`, `openSubscription` refuse an owner (or
  charger) lock that opens with no signature: PW-Lock (its deployed build is
  anyone-can-pay) and the Nostr lock in proof of work mode
  (`reason: "owner-lock-unsafe"`; no option lets these through). Sessions
  already open under such a lock should be closed or recovered now.
- They also refuse configurations not reviewed: Omnilock auth 0x07 or mode bits
  other than time-lock (0x04) and supply (0x08), secp256k1, multisig or Nostr
  locks with args their code would not accept, and any unknown lock
  (`reason: "owner-lock-unreviewed"`). Pass `allowUnreviewedOwnerLock: true`
  once you have checked the lock to get the 1.0.0 behaviour back, with a warning;
  for the creator's charger lock in `openSubscription`, pass
  `allowUnreviewedChargerLock: true`.
- Anyone-can-pay, PW-Lock and always-success referenced by data hash
  (`data`, `data1`, `data2`) are refused like their type-hash versions.
- A send whose outcome cannot be checked throws `SendOutcomeUnknownError`
  (with the tx hash); it is never retried, so check the hash before resending.
- `openSession` and `openSubscription` refuse `TESTNET_LEGACY_DEPLOYMENTS`,
  `hashType: "data"`, and a deployment whose cell dep does not hold its code on
  the client's network (one `getCellLive` per client and deployment).
- `closeSession` refuses a signer whose lock is not the session's owner lock.
- `openSession` with no rate limit, or `minInterval` 1, calls `console.warn`
  (or `opts.onWarning`).
- `SessionPolicyError` and `SessionBalanceError` carry a `reason`; code that
  matched error messages should match `reason` instead.

The wallet matrix's locks (secp256k1, Omnilock 0x12 / Bitcoin / Dogecoin,
Nostr signing mode, JoyID) all pass unchanged.

### Fixed (Week 6 adversarial review, 2 Nov)
- Token subscriptions: look-alike cells typed `xUDT(token.args ++ extra)`
  (xUDT accepts them, anyone can create them with 0 units, and the indexer's
  type filter matched them by prefix) counted toward `MAX_SUBSCRIPTION_CELLS`
  but were never swept. The filter now asks for the exact script length, only
  cells really of the subscription's kind count, raw reads are bounded, and
  `clearPlantedCells` and `cancelSubscription` sweep spendable look-alikes back
  to the subscriber (M1).
- A status or a charge counted every recent transaction under the lock toward
  its budget of 64, creations by anyone included, and before the age check.
  Now only spends count, an entry older than the period is never counted, and
  creation-only entries are paged past under their own budget of 1024
  (`MAX_CREATED_HISTORY`); past either budget it still refuses (M2).
- `clearPlantedCells`: sweeps at most 30 cells per transaction, so a status
  never dates the cleanup as a charge (L3); with cells left unread, sweeps the
  planted cells it read instead of refusing (L1); marks its transaction with
  `CLEAR_PLANTED_MEMO` in the subscriber's own witness, so a status does not
  take it for a cancel and a charge of the whole balance stays paid (L2).
- `signAndSend` throws `SendOutcomeUnknownError` (new export) when a send fails
  and the status lookup fails too, instead of rethrowing the send's error: a
  `Dead` answer from CCC's fallback node after a lost reply was retried and
  could pay twice (L4). It is never retried.
- Payout cells under `payTo` are listed by the indexer's filter (plain and
  empty, or exactly the token with 16 data bytes), so junk planted under an
  anyone-can-pay address no longer pushes the real cells out of reach (L5).
- `assertSigningLock` refuses anyone-can-pay, PW-Lock and always-success by the
  data hash of their deployed binaries under every data hash_type (`data`,
  `data1`, `data2`), not only by type id (L6).

### Changed (Week 6 adversarial review, 2 Nov)
- `openSubscription` checks the creator's charger lock with its own opt-in,
  `allowUnreviewedChargerLock`; `allowUnreviewedOwnerLock` now covers the
  subscriber's lock only (I1).
- `openSession` raises `no-rate-limit` for `minInterval` 1 too (I3).
- The testnet scripts keep `.env.smoke` at the repository root whatever the
  current directory (I4).
- Docs: a multisig with a since or an Omnilock time-lock also delays the
  owner's sweep (I2).

### Added (mentor review, tracker #47, 2 Nov)
- Payout cell contention. A top-up (`spendInSession` with `topUp`,
  `chargeSubscription`, `openSubscription`) picks the recipient's cell with
  `pickPayoutCell`: confirmed cells first, shuffled, and the first free one of
  up to `MAX_POOL_CHECKS` (4) cells checked with `get_live_cell` and
  `include_tx_pool`, so a cell another payment in the node's pool spends is
  skipped. At most `MAX_PAYOUT_CELLS` (64) of the recipient's cells are read.
- `spendInSession` and `chargeSubscription` take `retry: { attempts, delayMs }`
  (`RetryOptions`, `DEFAULT_RETRY`: 3 attempts, 1000 ms doubling, with jitter).
  A send the node refuses for a spent input (`Dead`, `Unknown`, or an RBF
  refusal, `poolConflict`) is built again with another payout cell; the cell a
  `Dead` refusal names is not picked again. It used to be retried once, with no
  wait, and only with a client cache. A send whose outcome is unknown is still
  never retried.
- `SessionBalanceError` reason `"payout-busy"`: every payout cell checked is
  spent in the pool and none is left. Nothing is sent; it is retried like a
  refusal. The demo's charge route answers it with 503 and retry.
- `createPayoutCells(funder, payTo, { count, capacity?, token? })` gives an
  anyone-can-pay address more cells to top up. `npm run setup:creator` uses it
  and now gives the demo's creator eight cells (was three).
- `clearPlantedCells(subscriber, deployment, subscription)`: the subscriber
  sweeps cells a third party created under the subscription's lock back to
  itself, keeping the subscription's own cells, so it no longer has to cancel
  and open again past `MAX_SUBSCRIPTION_CELLS`.

### Changed (mentor review, 2 Nov)
- `assertSigningLock` accepts only reviewed owner lock configurations:
  secp256k1, multisig (v1, v2), Omnilock with auth 0x00-0x06 or 0x12 and no
  mode other than time-lock or supply, the Nostr lock in signing mode
  (`args[0]` = 0), and JoyID. The wallet matrix's locks all still pass.
- PW-Lock is now refused. The build deployed on mainnet and testnet is
  lay2dev/pw-lock's anyone-can-pay variant: with no signature in the witness it
  unlocks by payment, whatever the args, so anyone could sweep every session.
- The Nostr lock in proof of work mode (`args[0]` not 0) is now refused: it
  unlocks with work, not the holder's key.
- Anyone-can-pay is refused by code hash on both networks (and the older
  deployments pw-core lists), whatever the client's network; always-success
  too. These refusals carry `reason: "owner-lock-unsafe"`.
- Locks and configurations not reviewed (Omnilock auth 0xFC-0xFE, other Omnilock
  auth flags or mode bits, the ckb-proxy-locks, unknown locks, args the lock's
  code would not accept, multisig v2 beta) are refused with
  `reason: "owner-lock-unreviewed"`. Omnilock auth 0x07 and unknown Omnilock mode
  bits used to pass.
- Subscription cells are listed with the indexer's type filter (no type, or the
  subscription's token), so cells under any other type script no longer count
  toward `MAX_SUBSCRIPTION_CELLS`.
- The last charge is the newest spend with an input under the charger's lock,
  not any spend: a `clearPlantedCells` does not delay the next charge. A spend
  that cannot be told apart still counts as a charge.
- Chained payments are not used; the README says why.

### Added
- `openSession` warns when a session has no rate limit (`minInterval` left out
  or 0): every spend is within `maxPerTx`, but spends can repeat every block
  until the session is empty. The warning (`SessionWarning`, code
  `"no-rate-limit"`) goes to the new `opts.onWarning` before anything is
  signed, which may throw to stop the opening, or to `console.warn` without one.
  The demos' sessions open with no rate limit, so they now warn in the console.
- 23 CKB-VM tests of aggregate outflow across inputs (mentor review, 2 Nov):
  cells with the same args share one limit per transaction (CKB and token), a
  subscription's merged cells pay one price, cells with other args are checked
  on their own, and owner mode sweeps several cells at once. No fault found; the
  lock is unchanged.
- README and SECURITY-EVIDENCE: browser expiry revokes nothing on chain (funds
  stay at risk until the owner's sweep is confirmed); a period is a block count,
  not a fixed duration; the aggregate-outflow behaviour.
- `allowUnreviewedOwnerLock` (`SigningLockOptions`) on `assertSigningLock`,
  `openSession` and `openSubscription`: lets an unreviewed owner or charger lock
  through with a `console.warn`. It never lets an "owner-lock-unsafe" lock
  through.
- `SessionPolicyReason` gains `"owner-lock-unsafe"` and `"owner-lock-unreviewed"`.
- `SessionBalanceError.reason` (`SessionBalanceReason`): `"no-fee-cell"` or
  `"no-payout-cell"` when the cells missing are the payer's or the recipient's own
  (a charger with no fee cell, a `payTo` with no cell to top up), so a server can
  tell them from the subscription's state without matching messages. The demo's
  charge route now uses it.
- `SessionPolicyError.reason` (`SessionPolicyReason`): `"payto-not-anyone-can-pay"`
  when a charge needs to top up `payTo` and `payTo` is not anyone-can-pay. The
  demo's charge route answers it with 503 (the deployment's setup, not the
  subscription's state) instead of 409.

### Fixed (audit round 2, 31 Oct)
- Demo: enforced CSP now also sets `object-src 'none'`, `base-uri 'none'` and
  `form-action 'self'`; the full policy (scripts, styles, images, testnet RPC and
  JoyID aggregator only) is sent as `Content-Security-Policy-Report-Only`.
- CI: GitHub actions pinned to commit SHAs, checkouts with
  `persist-credentials: false`.
- `openSession` and `openSubscription` refuse `TESTNET_LEGACY_DEPLOYMENTS`
  (`assertCurrentDeployment`, new). `openSession` used to accept them: a token
  session under the 13 Oct lock was stuck for good (that code refuses 128/160-byte
  args before owner mode), and new sessions under the 8 Oct one lacked errors
  16-18. Spending, closing, recovering, charging and cancelling still accept old
  deployments, so funds under them can come back.
- Before building an opening, the deployment's cell dep is read from the
  client's network (`getCellLive`; a dep group is resolved) and must hold code
  hashing to `codeHash` (data hash, or type hash for `hashType: "type"`).
  `TESTNET_DEPLOYMENT` on a mainnet client, a typo in `codeHash` or a wrong out
  point used to put funds under a lock with no code. One lookup per client and
  deployment. `hashType: "data"` is refused too: the lock faults under CKB-VM
  version 0. There is still no mainnet deployment; README and API.md say how to
  pass your own.
- `spendInSession` and `chargeSubscription`: a key or charger cell above its
  floor but short of the fee threw CCC's plain "Insufficient CKB"; it is now
  `SessionBalanceError` with reason `"no-fee-cell"`. The charger's fee cells must
  hold at least the floor plus 0.01 CKB. Found by the round-2 property suite,
  added in `test/property-library.test.ts` and `test/property-fuzz.test.ts`,
  which now fails on any plain error.
- `addTopUp` (top-ups in `spendInSession`, `chargeSubscription`,
  `openSubscription`) skips a payee token cell the payment would take past
  2^128 - 1 units, and throws `SessionBalanceError` `"no-payout-cell"` if every
  cell would, instead of a plain overflow error.
- `closeSession` refuses a signer whose lock is not `binding.ownerLock` with a
  `SessionPolicyError`, before asking it to sign. After a wallet switch, the
  new wallet was shown a sweep of the old wallet's session to itself (the lock
  refused it on-chain, so nothing was lost).
- `closeSession` can finish once the session is empty on-chain: with the
  funding committed and nothing indexed, it asks the node whether the funding's
  outputs under the session and the key are still live, and reports
  `nothingFound` when all are spent. Before, a close whose key return was taken
  but whose reply was lost (or a close from a second tab) left a key that could
  never be forgotten. The key return now goes through `signAndSend`, so a lost
  reply the node did take is reported as `keyTx`.
  It reports `nothingFound` only once the node's indexer has reached the tip
  and a second search still finds nothing, so a later spend's key cell that is
  not indexed yet never lets the key be forgotten.
- CCC's client cache lists a client's own outputs as live until cleared, so a
  tab (or a warm server instance) built every later spend on cells another tab
  had spent, and the node rejected each one. `spendInSession`, `closeSession`,
  `chargeSubscription` and `cancelSubscription` now leave out cached-only cells
  the node no longer has, and on a rejection for a spent or unknown input clear
  the cache and build the transaction once more.
- `verifyAccess`, `verifySubscription` and `subscriptionStatus` read payments
  with `getTransactionNoCache`. `getTransaction` answers from the cache when
  the node no longer knows a transaction, so a payment that was reorged out kept
  granting access on a long-lived server client.
- Demo: one "unknown" answer just after a lost send no longer makes a page
  forget the session key (about 62 CKB stranded once the funding lands) or a
  payment record. A key or record is forgotten only when the node rejected the
  transaction, or has not known it for 10 minutes (the rule the payment polls
  already used); meanwhile the page keeps polling it.
- Demo: every page's wallet lookup drops a late answer from the previous
  wallet, and the subscribe page drops a status refresh started for the
  previous wallet, asset or opening, and clears its status and notes on
  disconnect.
- Demo: the CKB Place board asks again about a placement `get_transaction`
  missed once, instead of leaving it off the board until a reload.
- Demo: the charge route builds a new CCC client per request.

### Fixed (security audit, 30 Oct)
- `recoverSessions`: when the one sweep is refused, sessions are now swept one
  session lock at a time (full lock hash), not one session key hash at a time. A
  planted cell under other args carrying the victim's public key hash (a foreign
  type script the sweep cannot consume) joined the victim's group and blocked its
  recovery on every retry. `findOwnedSessionCells` keeps a typed cell only if its
  type is a plain xUDT on the network (`assertPlainXudt`'s rules) holding exactly
  the 16-byte amount a session makes.
- `spendInSession` pays the fee from the largest key cell (ties: lowest out
  point), not the first one listed: a 61 CKB cell anyone sent to the key address,
  or the old key cell beside a top-up, blocked every spend. Still one key cell in
  and one smaller one out, as the lock requires.
- `verifyAccess` and `checkPlacement` count only memos in witnesses a signature
  covers: the first witness of each secp256k1 lock group, and any past the
  inputs. The session cell's and an anyone-can-pay cell's witnesses are signed by
  nobody, so whoever relayed a payment could add a memo there and void it for
  good (or, on a CKB Place board, choose the pixels of a payment without one).
  Several signed memos still fail. `placementMemo` takes the resolved inputs as
  an optional third argument for the exact check; without them it is a prefilter.
- Docs: with a recipient set, up to `max_per_tx` per transaction can still leave
  as the miner fee (the recipient rule covers outputs only). The README and
  `openSession` now say so and recommend a rate limit (`minInterval`) whenever a
  recipient is set. The lock is unchanged.
- `subscriptionStatus`, `chargeSubscription` and `findSubscriptionCells` read at
  most `MAX_SUBSCRIPTION_CELLS` (16, exported) cells under a subscription's lock,
  and at most 64 recent transactions of its history. Beyond that they throw
  `SessionPolicyError` with the new reason `"too-many-cells"` instead of reading
  part of the cells, which could deny a paid-up subscriber or let a cell left out
  of a charge pay a second price in the period. Planted cells (anyone can create
  them) made each status request look up every creating transaction and all its
  inputs again: 100 cells cost 3,307 RPC calls. `cancelSubscription` still reads
  and sweeps every cell, so the subscriber can clear planted ones.
- Subscription payments are checked once per transaction within a call, and a
  transaction whose outputs to `payTo` already fall short is refused before its
  inputs are looked up.
- `chargeSubscription` picks its fee cell from the first 64 cells under the
  charger's lock instead of reading all of them.
- Demo: `/api/subscription` answers `"too-many-cells"` with 409 (the page shows
  it), not 503 with retry.
- Demo: the charger address is the creator's key, so `CHARGER_KEY` on the server
  could spend the creator's income and payout cells. New `npm run setup:charger`
  creates a separate key (`.env.charger`, written once, mode 0600) and prints its
  address and next steps; the docs now require a charger key of its own holding
  only fee cells. `CHARGER` is replaced once that key is funded and set on Vercel.

### Fixed (30 Oct)
- `chargeSubscription` and `nextChargeIn` date the last charge from the
  subscription lock's indexer history, not from its change cell: a charge of the
  whole balance (the last 153 CKB with a price of 153 CKB or more) leaves no
  change, so a younger top-up could pay a second price under a period later.
- `subscriptionStatus` counts that last whole-balance charge as a paid period;
  it used to end access as soon as the last period was paid. A cancel still ends
  access at once.

### Fixed (code review, 28 Oct)
- Token overflow guard: a planted cell of 2^128-1 free tokens could push the
  subscriber's own cell out of a cancel (the guard kept cells in indexer order), and
  blocked `closeSession` and `recoverSessions` of token sessions (no guard at all).
  One guard now serves sessions, recovery and subscriptions; it keeps cells created
  by the owner or the key first.
- `recoverSessions`, `closeSession`, `cancelSubscription`: an owner sweep the node
  accepted is reported as sent even when the reply times out (it skipped the
  check `signAndSend` does). `recoverSessions` now throws when the owner holds no
  plain cell, instead of reporting every session as failed.
- `chargeSubscription` waits a full period after the last charge, not only after
  the oldest cell: a top-up cell older than the last charge's change could pay a
  second price in the same period. `nextChargeIn` counts the same way.
- Session stores: a save of the same key without the on-chain binding (from a
  stale tab) is refused with `SessionStoreConflict` instead of dropping the binding.
- Demo: the charge route answers 503 with `retry` when the creator's own cells are
  missing (no fee cell for the charger, no payout cell to top up), not 409.
- `chargeSubscription` pays its fee from a random one of the charger's cells, and a
  CKB `openSubscription` tops up a random payout cell, so concurrent charges and
  openings rarely compete for one cell.

### Changed
- `verifyAccess` resolves a payment's inputs in parallel once the memo check
  passes; subscription charges and status fetch each creating transaction once.

## 1.0.0 (2026-10-27)

First stable release. Everything below is on testnet, with a smoke script and explorer
links in the README.

### Session lock (Rust)
- Delegates to a standard owner lock; in session mode it enforces a per-payment
  outflow limit, an optional recipient, and a per-cell rate limit (`min_interval`).
- Refuses splitting (error 16), a growing key cell when a recipient is set (17), and
  type scripts in session mode (18).
- Token sessions (xUDT): a per-payment limit in token units (20); tokens always come
  back as tokens (19).
- Current testnet deployment exported as `TESTNET_DEPLOYMENT`; earlier ones stay in
  `TESTNET_LEGACY_DEPLOYMENTS` so old sessions remain sweepable.

### Library
- `openSession`, `spendInSession`, `closeSession`: one owner signature to open, none to
  pay, one to close. Keys are saved before funding (`beforeSend`).
- Browser stores (`indexedDbStore`) that refuse cross-tab overwrites.
- Device-loss recovery: `recoverSessions` / `findOwnedSessionCells` sweep every
  session back with the owner's wallet alone.
- Pay-per-read: payments top up the creator's anyone-can-pay cell; `paymentMemo`,
  `signAccess`, `verifyAccess` check paid access on-chain, in CKB or tokens, with no
  database. One payment, one claim.
- CKB Place: a pixel board rebuilt from the chain (`place` exports).
- Subscriptions on the same lock: the creator charges a fixed price once per period,
  the subscriber cancels alone; paid in CKB or in a plain xUDT token.

### Docs and demo
- `docs/API.md` (a test checks every export is documented), runnable `examples/`,
  `docs/WALKTHROUGH.md`, a "Limits" section in the README.
- Demo at ckb-session-kit.vercel.app: pay-per-read (CKB and tokens), CKB Place,
  pay-per-minute, subscriptions (CKB and tokens), recovery.
