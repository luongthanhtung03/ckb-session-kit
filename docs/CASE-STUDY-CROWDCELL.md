# Case study: CrowdCell's opt-in pledge session

[CrowdCell](https://github.com/alesfer001/CrowdCell) is a crowdfunding dApp on
CKB. Its frontend builds its own transactions with CCC, and backers use JoyID.
This page records how it took on ckb-session-kit for opt-in pledge sessions:
what the problem was, what the integration does, which kit calls it uses, what
each review round found, and what other integrators can take from it. For the
same integration as a step-by-step guide with code, see
[integration-walkthrough.md](integration-walkthrough.md).

Testnet only: the session lock is deployed on testnet, not mainnet.

## Status (1 Dec 2026)

| Piece | State |
|---|---|
| [PR #14](https://github.com/alesfer001/CrowdCell/pull/14), opt-in pledge session, kit 2.2.0 | Merged 30 Nov 2026, merge commit [`29657ec`](https://github.com/alesfer001/CrowdCell/commit/29657ec71a62546b788dc256b7e596791b1bc0ad). The maintainer [approved it on 19 Nov](https://github.com/alesfer001/CrowdCell/pull/14#pullrequestreview-5978466616) after testing it on testnet in the browser with JoyID ("Works nicely"). |
| [PR #15](https://github.com/alesfer001/CrowdCell/pull/15), wait for a pending rival pledge | [Approved 30 Nov](https://github.com/alesfer001/CrowdCell/pull/15#pullrequestreview-6112535894) ("Tests pass here (7/7) and tsc is clean"), then rebased onto main after #14's merge, with the two small changes the review asked for ([`1d13604`](https://github.com/alesfer001/CrowdCell/commit/1d13604d66e198336c0706feed3681fa6ecbe6d9)). The maintainer merges after a testnet pledge of his own. |
| Follow-ups, kit 2.4.1 | Branch [`followups-v2`](https://github.com/luongthanhtung03/CrowdCell/tree/followups-v2) on the contributor's fork, head [`b9485bc`](https://github.com/luongthanhtung03/CrowdCell/commit/b9485bc7e33587985a8e6b08c485932c8ac346d1), 26 commits stacked on #15. It answers the seven follow-up points from #14's review plus two later review rounds. Its pull request is to be opened once #15 is merged. |

PR #14 is the first integration of the kit into a project its author does not
maintain. CrowdCell's contracts, indexer and wallet flow did not change: with no
session open, a pledge takes exactly the path it took before.

## The problem

Every CrowdCell pledge spends the campaign cell (input 0, under the campaign
lock) and recreates it with a higher `total_pledged`. When two backers pledge at
the same moment, the node refuses the one that lost the cell. CrowdCell's page
already handled this: it waited for the campaign cell to move, rebuilt the
pledge on the new cell and sent it again, up to 3 attempts. Each rebuild was a
new transaction, so the wallet asked the backer to approve again: one JoyID
prompt per lost race, at the moment a backer is most likely to give up.

## What the integration adds

All of it is in the frontend (`off-chain/frontend`), and only on testnet.

- **Open and fund.** Under the pledge form, a collapsed panel lets the backer
  open a pledge session: a cap per pledge, a number of pledges, one hour. The
  wallet signs once. That funds a session cell (the budget) under the kit's
  session lock and a key cell for fees (about 64 CKB for JoyID). The session
  key is saved to IndexedDB in `beforeSend`, after signing and before the
  funding is sent.
- **Pledge from the session, within the cap.** With a session open, the page
  builds the pledge as before (campaign cell in, campaign, pledge and receipt
  cells out), then hands it to the kit. The kit adds the session's cells, puts
  change back under the session lock, takes the fee from the key cell, checks
  the outflow against the cap, and signs with the session key. No wallet
  prompt, also for a rebuild after a lost race. `backer_lock_hash` and the
  receipt stay the wallet's, so refunds, receipt reclaims and the indexer are
  unchanged. Before anything is signed, a shape check confirms the funded
  transaction still has the page's input and three outputs as built, plus only
  the session's change and key cells.
- **Fall back to the wallet.** If the session can't pay a pledge (expired,
  over the cap, not enough left, another wallet connected), the page says why
  and pledges from the wallet as it always did.
- **Close and sweep.** Close is one wallet signature: the remaining budget is
  swept back to the wallet and the key returns its fee cell.
- **Recovery** (follow-ups). If this browser has no key for the connected
  wallet's sessions (site data cleared, another browser), the panel finds that
  wallet's session cells, which needs no key, and offers to sweep them back
  with `recoverSessions`. It says first that this ends every session the wallet
  still has open, and that the fee cell needs the lost key.

The session has no recipient: a pledge pays campaign, pledge and receipt cells
whose locks differ per campaign and per backer, so no single recipient fits. On
chain, a leaked key is bounded by the per-pledge cap per transaction and the
session's balance, until Close. The panel says so, and the budget is kept
small.

## Kit APIs used, and how much code

PR #14 (two commits, [`1a92a01`](https://github.com/alesfer001/CrowdCell/commit/1a92a016b21dc53eae3a2d2540e05a736cd7b031)
and [`69e2911`](https://github.com/alesfer001/CrowdCell/commit/69e2911a423b1a7120a7d246d9f05d471d990ba4))
changed 5 files, +480 / -5:

| File | Lines | What |
|---|---|---|
| `src/lib/pledgeSession.ts` (new) | 212 | open, load, balance, per-pledge check, fund and send, close |
| `src/components/PledgeSessionPanel.tsx` (new) | 217 | the panel: open form, session state, Close |
| `src/app/campaigns/[id]/page.tsx` | +34 / -5 | the session pays inside the existing retry loop when one is open |
| `package.json`, `package-lock.json` | +17 | `ckb-session-kit` pinned to `2.2.0`; the kit uses the app's own `@ckb-ccc/core`, one copy |

Kit exports `pledgeSession.ts` imports in PR #14, each called once:
`createSession`, `openSession` (with `beforeSend` and `onWarning`),
`indexedDbStore`, `findSessionCells`, `isActive`, `sessionLockOf`,
`keyLockOf`, `sendWithSession` (with `feeRate` and a `check` hook),
`closeSession`, `TESTNET_DEPLOYMENT`, and the types `Session` and
`SessionWarning`. The pledge path in `page.tsx` changed in two places: pick
the session or the wallet before the loop, and inside it call
`sendPledgeWithSession` instead of `completeInputsByCapacity` /
`completeFeeBy` / `sendTransaction`.

The follow-ups move to kit 2.4.1 and add `recoverSessions`,
`findOwnedSessionCells` and the error classes `ScopeError`,
`SessionBalanceError`, `SessionPolicyError`, `SessionStoreConflict` and
`SendOutcomeUnknownError`, read by their `reason` codes. Against #15 they
change 8 files, +608 / -57, including a new `pledgeSessionErrors.ts`
(101 lines) and its unit tests (69 lines). The frontend's `npm test` runs
14 tests (7 from #15, 7 for the session error rules), all passing.

The kit grew for this integration: `fundInSession` and `sendWithSession`
(2.1.0) fund a transaction the app built, with its own inputs, typed outputs
and cell deps, and were added for CrowdCell's pledges
([CHANGELOG](../CHANGELOG.md)). `test/fund-pledge-vm.test.ts` runs a
session-funded pledge through CrowdCell's five live testnet scripts and the
session lock in the CKB-VM, and `npm run smoke:fund-pledge` runs it on testnet
([README](../README.md#funding-an-app-built-transaction)).

## Testnet runs

On 7 Nov 2026 a script ran the draft of `pledgeSession.ts` unchanged on public
testnet against CrowdCell's live contracts, with a secp256k1 key standing in
for the wallet, on a test campaign of its own. Run 2 passed every step:

- [session opened](https://testnet.explorer.nervos.org/transaction/0x07a0a862efcc10d329d87a3b2b5c73ae93fb35eec1e59187d9b68e7fa968a544),
  one wallet signature, budget 1,425 CKB;
- [100 CKB pledged from the session](https://testnet.explorer.nervos.org/transaction/0xaa2551bc2e240446b8cd1c0a7e998ae307b67ea945a093cc68d9aaa6ec83c73d),
  no wallet signature, receipt under the wallet's lock;
- forced race: a [rival wallet pledge](https://testnet.explorer.nervos.org/transaction/0x119c31a0ec17ce35ac1c636a83fe554c12d3d8b8eebebc455e8d90728d2bb4a6)
  took the campaign cell; the session pledge was refused,
  [rebuilt on the rival's output and sent](https://testnet.explorer.nervos.org/transaction/0x4659b9b2bde18f2038b2b9b4930402f283c1cff3db55ef730b6a2f64b317ca28)
  with no wallet signature and the same fee rate;
- a 101 CKB pledge forced through the session was refused by the kit before
  signing (653 CKB over the 652 CKB cap);
- closed with one wallet signature:
  [sweep](https://testnet.explorer.nervos.org/transaction/0xfeac937d58b632f22027180fd573bee6bb9c30a64fadc6cf987d8001030b5ca7)
  and [key cell back](https://testnet.explorer.nervos.org/transaction/0xddcac7b1877a88386d566654be6617ac5f1e395ad0bbbb1b5cded21a3aa0fe64);
- after the deadline the campaign was
  [finalized as Failed](https://testnet.explorer.nervos.org/transaction/0x4be6c79ea5fc9e623acf8fff673a676ba07c2ae43a3b2c1dcb1fd64121598942)
  and the pledges refunded to the wallet, for example
  [the rebuilt session pledge](https://testnet.explorer.nervos.org/transaction/0xacb3e9da4cfcff63eb8d927aedf7f0439dcd4e0b5af6ca1d81fd5b51e825c1c5).

In runs 1 and 3 the race step gave up after 3 attempts. In run 3 the rival
pledge
([`0x999d104c...`](https://testnet.explorer.nervos.org/transaction/0x999d104c126f9f1aafd69af387bd87344adeca2cadb210dcdae1e37c5f95bb5b))
stayed in the pool for minutes, and every rebuild on the same campaign cell was
refused with `PoolRejectedRBF`, because the page's loop waited at most 30 s for
the cell to move. The session asked for no wallet signature and did not raise
its fee to outbid the rival. That is CrowdCell's existing loop, which PR #15
changes: after an RBF refusal it waits up to 90 s. In three runs with the patch,
each with the rival still pending, the pledge waited 47 to 68 s, then rebuilt
once on the rival's output and landed:

| Run | Rival pledge | Rebuilt session pledge |
|---|---|---|
| 1 | [`0x87747419...`](https://testnet.explorer.nervos.org/transaction/0x8774741904827a78db28498be839b286e005dd8d34e8f11ef0c520d92eec6f81) | [`0xa4dbfe7a...`](https://testnet.explorer.nervos.org/transaction/0xa4dbfe7a23d8c2ab4e50e7e3060d277b65bc5faab1a2a1c94e39fb71b209dcb6) |
| 2 | [`0xd20cc8f9...`](https://testnet.explorer.nervos.org/transaction/0xd20cc8f9cce0d4b98ecc9b7912991c9265997e967eec9bd1a64457698c471c75) | [`0x9f8aa865...`](https://testnet.explorer.nervos.org/transaction/0x9f8aa865cb552592c15599f04e2ec467fd28190523de082a1772b0e9229afca8) |
| 3 | [`0x8d87cc51...`](https://testnet.explorer.nervos.org/transaction/0x8d87cc5114701a2f52665bcd8f56a628cad0869866a76dfd709beaf3ebd57f48) | [`0x1e372eb4...`](https://testnet.explorer.nervos.org/transaction/0x1e372eb4ebf9206b39a7e705b864a16a4fc1fcc15e84e5889daf41631d24172d) |

Every hash on this page was checked with `get_transaction` on
`https://testnet.ckbapp.dev/` on 1 Dec 2026: all committed.

On 19 Nov the maintainer ran the merged code's flow by hand with JoyID: opened
a session (100 CKB cap, 2 pledges), pledged 100 CKB with no prompt, pledged
150 CKB and got the toast and the wallet fallback, closed it (sweep and key cell
both came back), and after the deadline reclaimed both receipts, the
session-funded one included.

## Review rounds and what they changed

### Round 1: the maintainer's review of #14 (19 Nov)

Two changes before merge, both in
[`69e2911`](https://github.com/alesfer001/CrowdCell/commit/69e2911a423b1a7120a7d246d9f05d471d990ba4):
the open form warns against private windows and clearing site data (that drops
the key, and with it the fee cell), and the kit is pinned to exactly `2.2.0`.

Seven follow-ups, each a commit on `followups-v2`:

1. A lost key needs a script to sweep back: the panel now offers
   `recoverSessions`
   ([`66b6369`](https://github.com/luongthanhtung03/CrowdCell/commit/66b6369cf2bc6b8204e2341d56c4cc4c0bfb263e)).
2. The per-pledge check ignored the kit's change rule (a session keeps nothing
   or at least a whole session cell, 121 CKB), so cap 1,000 with pledges of 100
   then 400 got the kit's error instead of the wallet fallback. It applies the
   rule now
   ([`5adb2d9`](https://github.com/luongthanhtung03/CrowdCell/commit/5adb2d9d9b42bc6f6913bf4b5593b41e853c4654)).
3. An RPC error while reading the balance failed the pledge: it falls back to
   the wallet
   ([`fb35342`](https://github.com/luongthanhtung03/CrowdCell/commit/fb3534274013fab382616c08ec53c8f9f0a58e18)).
4. Another wallet saw the session: it shows only to the wallet that opened it
   ([`33d7804`](https://github.com/luongthanhtung03/CrowdCell/commit/33d780450eea1734feccd8ba27b3976e6e8e0835)).
5. If the funding failed after the save, the next Open hit the store conflict:
   a refused funding clears the saved session
   ([`de18912`](https://github.com/luongthanhtung03/CrowdCell/commit/de18912d2293a01784442f7c57d20a7b9b878f13);
   refined in round 3).
6. `owner-lock-build-unresolved` only logged: it stops the open
   ([`b1c2e9c`](https://github.com/luongthanhtung03/CrowdCell/commit/b1c2e9c5c3100ddf278d6c69e0442b447a29a6a9)).
7. `keyError` was tested for truthiness: `!== undefined`
   ([`4526559`](https://github.com/luongthanhtung03/CrowdCell/commit/4526559f1b31a42ef1f93c6f7b52778d211b99c9)).

### Round 2: own review, and kit 2.3.0 (24 Nov)

A refused sweep keeps the offer, and the panel checks for the plain wallet cell
a sweep needs before any wallet prompt
([`92b76b1`](https://github.com/luongthanhtung03/CrowdCell/commit/92b76b1572c51c1eb2775884f6a3887b50754a7a)).
A session that refuses a pledge during a retry (it expired or ran low while
the page waited for the campaign cell) hands the pledge to the wallet instead
of failing it
([`2bff6b5`](https://github.com/luongthanhtung03/CrowdCell/commit/2bff6b5e0c297ab09bde4b731729adbb9403222d)).
A wallet switch no longer shows the previous wallet's session for a moment,
and the page forgets its session when the panel unmounts.

Kit 2.3.0 added `reason` codes to its refusals, and the frontend moved from
matching message text to branching on them: `no-owner-cell`,
`session-expired`, `wrong-signer`, `session-already-open`
([`36b9d68`](https://github.com/luongthanhtung03/CrowdCell/commit/36b9d68e53f4f026e694fd981f5b1ea36eae0929),
[`847f801`](https://github.com/luongthanhtung03/CrowdCell/commit/847f801889b2fd52950d8438c8237fd74f6820ab)).
Kit 2.4.0 and 2.4.1 changed `recoverSessions` to report what it sent instead
of throwing part way, and to recover every session in one call; the frontend
took 2.4.1 in
[`30954ac`](https://github.com/luongthanhtung03/CrowdCell/commit/30954ac6db56b29f5f8a9d0c4dac6f0af64a5d4d).

### Round 3: review of the follow-ups on 2.4.1 (30 Nov)

The review found no high-severity bug: in every path traced, no key is
forgotten while the session cell holds funds, and no retry can send twice or
loop forever. Two medium findings and six low ones; all eight were fixed the
same day.

- **Key loss on an Open timeout (medium).** After round 2 the Open path
  forgot the key on a recognised refusal, or after two `getTransaction`
  lookups 2.5 s apart that did not find the funding. The testnet RPC is
  load-balanced: one backend can take the funding while the reply times out,
  and another, still behind, answers "unknown" for those 5 s. The key would
  then be forgotten and the funding commit anyway. The session cells could
  still be swept by the wallet, but the key cell (about 64 CKB) is under the
  key's own lock and would be lost. Keeping a key costs one Close, since
  `closeSession` returns `nothingFound` when the node does not know the
  funding. Fix: the key is forgotten only on a recognised refusal (CCC's
  refusal classes or the node's refusal codes); a timeout or any other error
  keeps it, and Close settles it
  ([`e0a2c9e`](https://github.com/luongthanhtung03/CrowdCell/commit/e0a2c9e86e47e576ef14029d89b678975c5d0e0f)).
- **Partial-sweep advice (medium).** When `recoverSessions` stops on
  `no-owner-cell` after some sweeps went out, the wallet's plain cell is held
  by those sweeps, and their change becomes the next one once they commit. The
  panel told the backer there was no plain cell, to send CKB to the main
  address, and that nothing was signed. Fix: it now says to wait a minute or
  two for the sweeps to commit and sweep again; the "send CKB" note shows only
  when nothing was sent, with a concrete minimum (63 CKB for JoyID or
  Omnilock, 61 for a standard address) instead of "a small amount"
  ([`586b2a3`](https://github.com/luongthanhtung03/CrowdCell/commit/586b2a38c61638218578afa76d2b6380d5a5ab8e)).
  The same commit drops "their funds are still there" when a sweep's outcome
  is unknown, and reloads what is left instead of subtracting from a stale
  snapshot.
- **Reason-code branching (low).** The wallet fallback caught every
  `SessionPolicyError`, so a pledge the kit rejected as malformed
  (`app-tx-shape`, `owner-lock-input`), which is a bug in the page, would have
  gone quietly to the wallet. The fallback now covers `ScopeError`,
  `SessionBalanceError` and `SessionPolicyError` with reason
  `session-expired` only; the rest show as errors
  ([`3eb9527`](https://github.com/luongthanhtung03/CrowdCell/commit/3eb9527a7e5c5b948ebbb9b8b648b9dfb0b1c3df)).
- **Close follows the kit's rule (low).** Close forgot the key whenever
  `keyError` was unset; the kit documents "forget a key only after `keyTx` or
  `nothingFound`", and now the app does the same
  ([`dd6ac41`](https://github.com/luongthanhtung03/CrowdCell/commit/dd6ac41f9ee191f0c8096090f4786bb2c3ecd336)).
  Close messages fit each outcome, including "funding still confirming, close
  again in a minute" for `not-indexed-yet`
  ([`d5d37a6`](https://github.com/luongthanhtung03/CrowdCell/commit/d5d37a6c81296935b85b7a40038257cbc0765bdb)).
- A session opened while the panel unmounted (the user switched network
  during the wallet prompt) is no longer handed to the page
  ([`b9485bc`](https://github.com/luongthanhtung03/CrowdCell/commit/b9485bc7e33587985a8e6b08c485932c8ac346d1)).

The error rules moved to a module with no app imports
([`4789b78`](https://github.com/luongthanhtung03/CrowdCell/commit/4789b780057f9d25f0da4e5ddad120ec69604a71)),
so `node --test` covers both sides of each: a plain timeout and a
`SendOutcomeUnknownError` keep the key, a recognised refusal clears it, and
`sweepTx` alone or `keyError` keeps a closed session's key.

## Lessons for other integrators

- **Forget a session key only on a positive refusal.** The key saved in
  `beforeSend` is the only way to spend the key cell. Clear it after a failed
  open only when the error is a refusal you recognise (the node will never
  take that transaction). A timeout, an unknown error or a lookup that does
  not find the transaction is not a refusal: keep the key and let Close settle
  it (`nothingFound` when the node never took the funding). On Close, forget
  the key only after `keyTx` or `nothingFound`.
- **Never retry a `SendOutcomeUnknownError`.** It means the send failed and
  its status could not be checked, so the transaction may still commit. Show
  its `txHash`, keep the key, and do not count it as a refusal: neither for
  forgetting a key nor for falling back to the wallet, which could pay twice.
  The kit never retries it either ([API.md](API.md#sendoutcomeunknownerror)).
- **Expect pool lag, of two kinds.** Behind a load-balanced RPC URL, the
  backend that did not take a send can lag the one that did: up to about
  0.5 s for the pool view in the kit's measurements
  ([SECURITY-EVIDENCE.md](SECURITY-EVIDENCE.md#payout-contention-the-pool-view-after-a-send-testnet)),
  and long enough to answer "unknown" for a funding another backend just
  took. And a pending rival on testnet can take over a minute to commit, while
  a cell lookup sees only committed cells. Wait for the contended cell to move
  before rebuilding (CrowdCell waits up to 90 s after an RBF refusal), and
  never raise the fee rate on a retry: that could replace another user's
  pending transaction.
- **Branch on `reason`, and fall back narrowly.** Fall back to the wallet only
  on the refusals that mean "this session can't pay this one" (scope, balance,
  expiry). A refusal of the transaction's shape is a bug in the app; surface
  it.
- **A partial sweep is not a failure.** Read `recoverSessions`' `txHashes`,
  `failed`, `error` and `unknown`, not just whether it threw. After
  `no-owner-cell` with sweeps sent, waiting is the answer, not more CKB.
- **Keep the session opt-in and the wallet path untouched.** A single pledge
  with no race goes from one prompt to two (open, close), so the session pays
  off only for repeat pledges and busy campaigns. CrowdCell shows it on
  testnet only and leaves the existing path exactly as it was, which made the
  change easy to review and to approve.

## Sources

- CrowdCell PR #14: https://github.com/alesfer001/CrowdCell/pull/14 (merge
  commit `29657ec`, 30 Nov 2026), approving review:
  https://github.com/alesfer001/CrowdCell/pull/14#pullrequestreview-5978466616
- CrowdCell PR #15: https://github.com/alesfer001/CrowdCell/pull/15, approving
  review: https://github.com/alesfer001/CrowdCell/pull/15#pullrequestreview-6112535894
- Follow-ups branch: https://github.com/luongthanhtung03/CrowdCell/tree/followups-v2
  (head `b9485bc`)
- Step-by-step guide: [integration-walkthrough.md](integration-walkthrough.md)
- Kit reference: [API.md](API.md); release notes: [CHANGELOG.md](../CHANGELOG.md)
