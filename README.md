# ckb-session-kit

Browser-held self-custody sessions for CKB applications.

**Live demo:** [ckb-session-kit.vercel.app](https://ckb-session-kit.vercel.app/) — connect a wallet, sign once to open a session, pay with no popups while the network enforces the limits, sign once to close (CKB testnet).

**Status: v2.8.1 on npm, on CKB testnet (not audited, no mainnet deployment).** Built in the open during my CKBuilder programme.

| When | Milestone |
|---|---|
| w/c 5 Oct 2026 | ✅ Scaffold, tests, CI |
| w/c 12 Oct | ✅ Session key held in the browser signs a testnet transfer; live demo |
| w/c 19 Oct | ✅ Session lock script (Rust) — outflow limit, recipient, rate limit enforced on-chain; deployed to testnet |
| w/c 26 Oct | ✅ Delegate, act repeatedly with no wallet dialog, revoke — library + demo (v0.2) |
| w/c 2 Nov | ✅ Survives reload; ✅ device-loss recovery |
| w/c 7 Dec | v2.7.0 on npm: deadline revoke, a new session lock on testnet (v1.0 was published on 27 Oct) |
| w/c 14 Dec | v2.7.1 on npm: JoyID's new testnet lock build reviewed and listed |
| w/c 14 Dec | v2.8.1 on npm: subscriptions with a deadline (2.8.0, proven on testnet), and keepers find a subscription's owner past cells planted before its opening (2.8.1); the demo offers a deadline on every page |

## The problem

A CKB application that needs to act repeatedly on a user's behalf — paying per API
call, submitting a transaction per interaction, anything with a loop in it — runs
into the same wall: every action opens a wallet dialog. Approving a hundred
signatures to make a hundred calls is not a usable product.

The obvious fix is to hand a key to the server, and that destroys the point.

## What this is meant to be

A session layer where:

- The session key is **created and held in the browser**, and never leaves it.
- It can sign within a **declared scope, enforced on-chain** — and nothing outside it.
- The session **survives a page reload**, and expires on terms the user set.
- The owner can **revoke it on-chain** at any moment.
- Losing the device does not mean losing the funds.

Its first example application is pay-per-read: a reader unlocks articles for
1 CKB each with no wallet prompt, and the session can only ever pay the creator.
The problem is not specific to that application.

## Install

```bash
npm install ckb-session-kit
```

[ckb-session-kit on npm](https://www.npmjs.com/package/ckb-session-kit) (v2.8.1, ESM, Node 20 or later
and browsers). The API is in [docs/API.md](docs/API.md); the walkthrough in
[docs/WALKTHROUGH.md](docs/WALKTHROUGH.md); adding a session to an existing CCC
dApp, with CrowdCell as the example, in
[docs/integration-walkthrough.md](docs/integration-walkthrough.md).

New in 2.8.1: `findExpiredSessions` finds a subscription's owner even when
someone created cells under its lock before the opening, so a keeper can still
return it after its deadline (before, four such transactions hid the owner;
the owner could always sweep). No API change.

New in 2.8.0: `openSubscription` takes a `deadline`, as `openSession` does:
after it, anyone (a keeper included) may return what is left to the
subscriber, with no signature. Proven on testnet with
`npm run smoke:subscription-deadline`. The demo offers a "return by" choice
on every page that opens a session or a subscription: the session page, /read,
/place, /tokens, /listen and /subscribe (see [Try it](#try-it)).

New in 2.7.1: JoyID's testnet lock build of 10 Dec 2026 (`0x7821abbf…`) is
reviewed and listed, so JoyID owners on testnet can open sessions again
(see [Which wallets can own a session](#which-wallets-can-own-a-session)).

New in 2.7.0: a session can carry an on-chain deadline. Once it has passed,
anyone (a keeper, the app's server, the owner's other device) can send the
session's cells back to the owner's lock with no signature (`openSession(...,
{ deadline: "expiresAt" })`, `revokeExpired`, `findExpiredSessions`,
examples/keeper.ts). This needs a new session-lock binary, deployed on testnet
on 8 Dec 2026 as `TESTNET_DEPLOYMENT`; sessions opened under the previous one
stay spendable, closable and recoverable through `TESTNET_LEGACY_DEPLOYMENTS`.
Proven on testnet by `npm run smoke:deadline` and `npm run smoke:keeper`;
details in [Deadline revoke](#deadline-revoke-on-testnet) and
[CHANGELOG.md](CHANGELOG.md).

New in 2.6.0: payments and subscription charges no longer fail with a false
`"payout-busy"`, `"fee-busy"`, `"no-payout-cell"` or `"no-fee-cell"` when the
app reads from a different node than the one that took its last send (a
load-balanced or fallback URL). This client's own pending outputs that such a
node cannot see are kept as a last resort; a wrong pick is refused by the node
and retried with another cell. The session lock is unchanged; details in
[CHANGELOG.md](CHANGELOG.md).

New in 2.5.0: subscription charges pick the charger's fee cell against the
node's pool, so two charges in one block no longer collide on it (a new reason,
`"fee-busy"`, is retried like `"payout-busy"`); `chargesLeft` is exact when the
balance is an exact multiple of the price; `openSubscription` always spends a
plain cell of the subscriber's own address; `verifyAccess` counts plain cells
only. The session lock is unchanged; details in [CHANGELOG.md](CHANGELOG.md).

New in 2.4.1: when sessions are swept one at a time, `recoverSessions` now
recovers all of them in one call, even where CCC's cache does not know the
previous sweep's change (each sweep spends that change while it is pending).
No API change; the session lock is unchanged.

New in 2.4.0 (details and upgrade notes in [CHANGELOG.md](CHANGELOG.md)):

- **`recoverSessions` keeps what it sent.** When the combined sweep is refused
  and the sessions are swept one at a time, a fault on a later session no
  longer throws away the earlier sweeps: once a sweep has been sent, the fault
  is returned in `error`, with the sent sweeps in `txHashes` and the sessions
  not swept counted in `failed`. With nothing sent, it still throws.
- **Unknown sends are reported.** A sweep whose outcome is unknown
  (`SendOutcomeUnknownError`: it may still commit) is returned in `unknown`,
  with its `txHash` to look for, and is never retried.
- `RecoverResult`, the type `recoverSessions` returns, is exported, with the
  new optional fields `error` and `unknown`. Every 2.3.0 export keeps its
  signature; check `failed`, `error` and `unknown`, not just whether the call
  threw. The session lock is unchanged.

Added in 2.3.0:

- **A session opens once.** `openSession` refuses a session that is already
  open (`session.onchain` set, or a live cell under its key) with
  `SessionPolicyError` reason `"session-already-open"`, and an expired one with
  `"session-expired"`, before anything is signed. Call `createSession` for each
  opening.
- **Reason codes to branch on**, so a UI need not match messages:
  `ScopeError.reason` (type `ScopeReason`: `"session-expired"`,
  `"over-max-per-tx"`, `"recipient-not-in-scope"`, ...; `checkRequest` returns
  the same value as `code`); `SessionPolicyReason` adds `"wrong-signer"` and
  `"subscription-already-open"`; `SessionBalanceReason` adds `"no-owner-cell"`
  and `"not-indexed-yet"` (`closeSession`: close again in a minute).
- **A session store keeps its binding.** `memoryStore` and `indexedDbStore`
  refuse to replace a stored on-chain binding with a different one
  (`SessionStoreConflict`); changing `openTx` alone is allowed.
- **Change rule.** `spendInSession` takes the largest session cells first and
  one more cell rather than leave change below a session cell (two 200 CKB
  cells now pay 150 CKB). `fundInSession` takes a single cell holding exactly
  the need when there is one.

Added in 2.0.0:

- `openSession(owner, session, deployment, { ..., onWarning })`: called with a
  `SessionWarning` (`"no-rate-limit"`) before anything is signed; throw from it
  to stop the opening. Without it the warning goes to `console.warn`.
- `SigningLockOptions` (`{ allowUnreviewedOwnerLock?: boolean }`), taken by
  `assertSigningLock`, `openSession` and `openSubscription`: owner locks are
  checked against a list of reviewed configurations (see
  [Which wallets can own a session](#which-wallets-can-own-a-session)). Refusals
  carry `reason: "owner-lock-unsafe"` (never allowed) or
  `"owner-lock-unreviewed"` (allowed, with a warning, by this option).
- `RetryOptions` (`{ attempts?, delayMs? }`, defaults in `DEFAULT_RETRY`: 3
  attempts from 1000 ms, doubling, with jitter), passed as `retry` to
  `spendInSession` and `chargeSubscription`: a send the node refuses for a spent
  input is built again with another payout cell (`poolConflict` tells an RBF
  refusal apart). The retry loop itself is internal (not exported).
- `pickPayoutCell(client, lock, cells, avoid?)`: the payout cell a top-up uses,
  confirmed and free in the node's pool (`MAX_POOL_CHECKS`, `MAX_PAYOUT_CELLS`).
  When none is free, `SessionBalanceError` with reason `"payout-busy"`.
- `createPayoutCells(funder, payTo, { count, capacity?, token? })`: more
  anyone-can-pay cells for a creator, so concurrent payments do not compete.
- `clearPlantedCells(subscriber, deployment, subscription)`: sweeps cells a third
  party created under a subscription's lock, keeping the subscription's own.
- `assertCurrentDeployment(client, deployment)`, `MAX_SUBSCRIPTION_CELLS`, and the
  `SessionPolicyReason` / `SessionBalanceReason` types for the errors' `reason`.

## Try it

```bash
npm install
npm test                 # unit + CKB-VM tests, no network needed
npm run demo             # the Next.js web demo at http://localhost:3000
```

The demo connects a wallet through CCC (JoyID, MetaMask, OKX, UniSat, …).
The wallet signs **once** to open a session: it funds a session cell under the
on-chain session lock plus a small key cell that pays the session's fees. Payments
are then signed by a key held only in the browser, with **no wallet popup**, and the
network enforces the limits. The wallet signs **once more** to close the session and
take everything back.

The pages read and send through `https://testnet.ckb.dev/`, then
`https://testnet.ckbapp.dev/`, over HTTPS only, with CCC's 30 s timeout per node
(`demo/app/nodes.ts`). testnet.ckb.dev is first because it is one node and shows
a just-spent input as spent at once; testnet.ckbapp.dev balances over two. The
API routes use CCC's default `ClientPublicTestnet`. A node that cannot be
reached during a page's own 10 s refresh changes nothing on the page: it keeps
what it last showed and the next poll tries again.

Every page that opens a session or a subscription (the session page, /read,
/place, /tokens, /listen, /subscribe) offers a **return by** choice: off (the
default), 1 h, 24 h or 7 d. With one, the opening writes a deadline into the
session's lock (`openSession`'s or `openSubscription`'s `deadline`); after it,
anyone, a keeper included, may send what is left back to the wallet with no
signature. A deadline needs a rate limit of at least 24 blocks
(`DEADLINE_MIN_INTERVAL`, about 3 to 4 minutes) between payments: /read,
/place, /tokens and /listen set it, the session page asks for `--interval 24`
or more and will not open without it, and on /subscribe the 60-block period is
the rate limit. The cell holds 8 CKB more. With a rate limit, the pay button
waits and counts down the blocks to the next allowed payment ("next payment in
N blocks") instead of sending one the lock would refuse. The session status and
the recover panel show the deadline. The pages never offer a value
`openSession` would refuse, such as a deadline before the session expires.

`npm run e2e:live-wallet` drives the pages with a test wallet in a real browser
on testnet, against the demo's production build run locally (opt-in: it spends
testnet CKB and refuses to start without `LIVE_WALLET=1`; see
`e2e/live-wallet/playwright.config.ts`). The runs of 17 to 19 Dec 2026 opened a
session with a 1 h deadline on each of the five session pages, paid after the
24-block wait and closed it, and on /subscribe subscribed with a 1 h deadline
and cancelled, once with the browser's storage cleared in between:
[docs/evidence/2026-12-17-live-demo-deadline.log](docs/evidence/2026-12-17-live-demo-deadline.log),
[2026-12-18-live-demo-all-pages.log](docs/evidence/2026-12-18-live-demo-all-pages.log),
[2026-12-18-live-demo-subscribe-discovery.log](docs/evidence/2026-12-18-live-demo-subscribe-discovery.log),
[2026-12-19-live-demo-listen.log](docs/evidence/2026-12-19-live-demo-listen.log);
summary in [docs/SECURITY-EVIDENCE.md](docs/SECURITY-EVIDENCE.md).

New here? [`docs/WALKTHROUGH.md`](docs/WALKTHROUGH.md) tours every demo page on
testnet in about fifteen minutes, with one wallet.

```ts
import { createSession, openSession, spendInSession, closeSession, TESTNET_DEPLOYMENT as deployment } from "ckb-session-kit";

const session = createSession({ expiresAt, scope: { maxPerTx: 100n * 10n ** 8n } });
const { binding } = await openSession(wallet, session, deployment, { budget: 400n * 10n ** 8n });
await spendInSession(session, client, deployment, binding, { to, amount }); // no wallet
await closeSession(wallet, session, deployment, binding);                   // one signature
```

`npm run smoke:flow` runs exactly that against testnet with a key standing in for
the wallet. Run on 8 Oct 2026: [open](https://testnet.explorer.nervos.org/transaction/0x5835048d4226f0b74be01cd79664d7e4dce67ea8aa77bb9d3468e896d27bf2b8)
(owner signs) → [pay 100 CKB](https://testnet.explorer.nervos.org/transaction/0x9448e354252d71913d18fda2ba6d2460e1d78c2c0e4123eb8068482d7ec05c77)
and [pay 80 CKB](https://testnet.explorer.nervos.org/transaction/0x9391051dcc7f490ade402dbc2057de4382e005e9c9d21ad8d7f835328ddcd182)
(session key only) → 150 CKB refused → [key cell returned](https://testnet.explorer.nervos.org/transaction/0xe8eb8954674665aa1a4b990ecfd8ffea1ad728e8689a5f5aafdb9fc17c00b8d9)
and [session swept](https://testnet.explorer.nervos.org/transaction/0x0d2a05460bdbfd5693c2d91a55e9c96b2eaaa6fbb7e0b1e3237a1fe9c2d6f1e4) (owner signs).

### Lost the device? The wallet alone gets it back

The session key lives only in one browser. If that browser is gone, the owner's
wallet can still recover every session it ever opened:

```ts
// Finds them all, usually one signature. Check the result: it resolves even when
// some sessions were not swept (`failed`, `error`) or a sweep's outcome is unknown.
const { txHashes, failed, error, unknown } = await recoverSessions(wallet, deployment);
if (failed || unknown) console.warn("swept", txHashes.length, "not yet", failed, error, unknown);
```

Session-lock args begin with the owner's lock hash, so an indexer prefix search
finds the session cells without knowing the lost key, and owner mode sweeps them.
Cells whose args are malformed are skipped: the lock rejects them even in owner
mode, and anyone could plant one with the owner's hash as a prefix to block a
sweep. Anyone can also plant a *well-formed* cell with the owner's hash and their
own key, and spend it just before the sweep lands; if the single sweep fails,
each session is swept on its own (one signature each), so only the planted cell
is left out. What cannot come back is the key cell (the fee budget), which only
the session key can spend; keep it small. It must stay big enough to go back to
the owner after paying fees, so `openSession` sizes it from the owner's lock: 62
CKB by default for a secp256k1 owner, 64 for JoyID or Omnilock (MetaMask, UniSat,
OKX), whose cells need 63. The extra 1 CKB pays thousands of fees.

`npm run smoke:recover` runs it on testnet. Run on 9 Oct 2026: two sessions
[opened](https://testnet.explorer.nervos.org/transaction/0x289291b3026af3d1e1929308b75276bc72d0c8de151f1b74f6b7926f29bda74b)
([second](https://testnet.explorer.nervos.org/transaction/0xb4d91cdb0751c7fd9908ac18930c07c74d09c67f7338916f9893eb8190acd883)),
one [spent from](https://testnet.explorer.nervos.org/transaction/0xf173fd2b02b1b8e208bd493c9d31ead9d5052b5aae190119a2393554de0e8079),
a [decoy](https://testnet.explorer.nervos.org/transaction/0x40781ca16108dfde33328ded076721137c6be935d2417258c881dfe4266f000f)
planted, both keys dropped → [one owner transaction](https://testnet.explorer.nervos.org/transaction/0x4efd8b7875c8a0f2883ac2b21ed509ff86c72012e6f4a24816783aa25e02eeaf)
swept every session cell back, decoy skipped.

## Examples and API

- [`examples/node-quickstart.ts`](examples/node-quickstart.ts): open, pay twice
  with no wallet, close, in one file (`OWNER_KEY=0x… npx tsx --tsconfig examples/tsconfig.json examples/node-quickstart.ts`).
  Run on 13 Oct 2026: [open](https://testnet.explorer.nervos.org/transaction/0x8229533c8769bb30730d075abd5c6cf60b39ab9765a3fc24adeb6d6af649cf8c)
  → [pay 61](https://testnet.explorer.nervos.org/transaction/0x75e3673ce82d202dd76bd30903f199b83eddd0e4b2085fd45b2cd286cf27fea7)
  → [pay 65](https://testnet.explorer.nervos.org/transaction/0x821816ec1916c805e98b0de1ec5e3c606837950edb468a7a4d998dd7f8f9598a)
  → [sweep](https://testnet.explorer.nervos.org/transaction/0x36d47d37139d21affe8d0660395dba03aba2d3b247566f1e34684d85b9aac67d)
  and [key cell back](https://testnet.explorer.nervos.org/transaction/0x41604d6d13fc7f7b0e7adc92316651a25507a7a2ffe8b2964887b3935498de75).
- [`examples/browser-session.ts`](examples/browser-session.ts): what an app does
  around any CCC wallet: save before funding, one session per tab, restore on load.
- [`examples/paywall-server.ts`](examples/paywall-server.ts): a paywall with no
  database, on `node:http`.
- [`docs/API.md`](docs/API.md): every export, grouped by task. CI typechecks the
  examples and fails if an export is missing from the reference.
- [`docs/integration-walkthrough.md`](docs/integration-walkthrough.md): how an
  existing CCC dApp adds an opt-in session, step by step, using CrowdCell's
  pledge session ([PR #14](https://github.com/alesfer001/CrowdCell/pull/14)):
  sizing, opening, funding the app's own transaction, falling back to the
  wallet, reason codes, closing and recovery, and what to tell the user.
- [`docs/CASE-STUDY-CROWDCELL.md`](docs/CASE-STUDY-CROWDCELL.md): the CrowdCell
  integration as it happened: kit calls used, testnet runs, what each review
  round found and fixed, and lessons for other integrators.

## Example: pay-per-read

A reader's wallet signs once to open a session scoped to one creator. Each article
unlock is then a 1 CKB payment signed by the session key alone. Two things make
this work on CKB:

- **Payments smaller than a cell.** A new cell needs at least 61 CKB, so a 1 CKB
  payment cannot create one. Instead the creator keeps an
  [anyone-can-pay](https://github.com/nervosnetwork/rfcs/blob/master/rfcs/0026-anyone-can-pay/0026-anyone-can-pay.md)
  cell, and each payment tops it up: `spendInSession(…, { to, amount, topUp: true })`.
  The anyone-can-pay lock accepts the top-up without the creator's signature.
- **A stolen key can only pay the creator.** The session's recipient is the
  creator's anyone-can-pay address, so the session lock refuses any other output,
  and `max_per_tx` caps each unlock. The fee is not an output: up to `max_per_tx`
  per transaction can still go to the miner, so give a session with a recipient a
  rate limit (`minInterval`) too.

```ts
const session = createSession({ expiresAt, scope: { maxPerTx: 5n * CKB, recipients: [creatorAcp] } });
const { binding } = await openSession(wallet, session, deployment, { budget: 200n * CKB });
await spendInSession(session, client, deployment, binding, { to: creatorAcp, amount: 1n * CKB, topUp: true });
```

**Server-verified unlocks, no database.** Each payment names its article in a
memo (`spendInSession(…, { memo })`), stored in the witness the session key signs,
so the payment commits to what it buys. To read, the browser signs a request with
the same key (`signAccess`), and the server checks the chain (`verifyAccess`):
committed, the creator gained at least the price, the memo matches, and the key
that signed the request is the key that paid. Anyone can see a payment on-chain;
only its payer can use it, and only for that article. The article text is never
in the page bundle.

```ts
// browser
const tx = await spendInSession(session, client, deployment, binding, { to: creatorAcp, amount: 1n * CKB, topUp: true, memo: paymentMemo("read:since") });
const proof = await signAccess(session, tx, paymentMemo("read:since"));
// server
const check = await verifyAccess(client, proof, { to: creatorLock, minAmount: 1n * CKB, memo: paymentMemo("read:since") });
```

`npm run smoke:pay-per-read` runs it on testnet; with `ARTICLE_API` set it also
claims each article through the demo's `/api/article` route. Run on 9 Oct 2026
against the production build:
[session opened](https://testnet.explorer.nervos.org/transaction/0xbaa5657c27d44e37e9557b1dbb0ee38fb3cda95924098529892906857b7ae72d)
(reader signs once, recipient = creator) → reads
[#1](https://testnet.explorer.nervos.org/transaction/0x5aeeb65326efb1ff2d651ba22f5a685c224162e974b51ceb9638f6576d056942),
[#2](https://testnet.explorer.nervos.org/transaction/0x575becbaa7aa2b03d26406c974ca417b82f06d044b863919d07cf5d760e6910b),
[#3](https://testnet.explorer.nervos.org/transaction/0x3b54027483f7239c1b5af7c82a773263107493c8db88183d9aef740091680eb0)
at 1 CKB each, session key only, each released by the route to the payer, while
a claim by another key and a claim for another article were refused →
paying anyone else and paying 6 CKB (limit 5) refused before signing →
[key cell returned](https://testnet.explorer.nervos.org/transaction/0xf7d9f2cc05d0841d59fa82d66ae5e3152b69860155fd6c6b2ca82dba15fa9493)
and [session swept](https://testnet.explorer.nervos.org/transaction/0x978e186aceeadca6d963cf6f570066c36028d7ba0273e5f84bfb7c6e46c9e281).
The on-chain side of the refusals is covered by the CKB-VM tests below.

**Try it in the browser:** [ckb-session-kit.vercel.app/read](https://ckb-session-kit.vercel.app/read)
(the `/read` page of the demo): open a reading session with one wallet signature,
then unlock articles for 1 CKB each with no popup.

A session cell with a recipient occupies 153 CKB, so a 200 CKB session has 47 CKB
to spend; the rest comes back on close. Each payment consumes one of the creator's
anyone-can-pay cells, so readers paying at the same moment compete for them. A
top-up picks a confirmed cell that no transaction in the node's pool spends
(`pickPayoutCell`; at most 4 cells checked, 64 read). If the node still refuses
the payment for a spent cell, it is built again with another cell after a short
wait, up to 3 attempts by default (`retry: { attempts, delayMs }`). A send whose
outcome is unknown is never retried. When every cell is busy, nothing is sent
and the error says `"payout-busy"`. Give a creator more cells with
`createPayoutCells(funder, payTo, { count })`; `npm run setup:creator` gives the
demo's creator eight.
`npm run smoke:contention` checks it on testnet: four payers pay one creator at the same moment, every payment must commit, and a hand-built double top-up shows the node's own refusal.
`npm run smoke:pool-lag` measures how stale the pool view behind `pickPayoutCell` is: on one node, none; behind a load-balanced URL, up to about 0.5 s on the backend that did not take the send ([docs/SECURITY-EVIDENCE.md](docs/SECURITY-EVIDENCE.md#payout-contention-the-pool-view-after-a-send-testnet)).

Chained payments (topping up a cell another payment created while that payment
is still in the pool) are not used: if the first payment is dropped or slow to
propagate, every payment built on it is stuck or dropped too, and a reader's
session would wait on someone else's transaction. More cells and a pool-aware
pick avoid that.

## Example: CKB Place, a pixel board on testnet

[`/place`](https://ckb-session-kit.vercel.app/place): a shared 32×32 board. Open a
session once (one wallet signature; the session lock lets it pay only the board),
then every batch of up to 32 pixels is one 0.1 CKB-per-pixel payment signed by
the session key, with no wallet popup. The pixels travel in the payment's memo
(`"px1"` + `x, y, colour` per pixel); the board is rebuilt from the chain by
reading those memos in chain order, counting only payments that carry exactly one
memo, signed by the payer, for at least the price. No server, no database:
[`src/place.ts`](src/place.ts). The page's reader
([`demo/app/place/chain.ts`](demo/app/place/chain.ts)) follows chain
reorganisations: blocks at least 12 below the tip (and below the indexer's tip)
are kept as confirmed, the blocks above are listed again on every poll, so a
placement from an orphaned block leaves the board and one included again at
another height takes its new place in the order.

`npm run smoke:place` paints "CKB" on testnet. Run on 14 Oct 2026:
[board cells created](https://testnet.explorer.nervos.org/transaction/0x2dbcf33a2c8360a1ad2a7984f2f1331f345b0c9874511e7f5c7f828db24dea1f)
→ [session opened](https://testnet.explorer.nervos.org/transaction/0x91cfac448029eba2354e08a6a3f6fbeaf4227a6507ebcda267e5a4e0060d3715)
→ [29 pixels, 2.9 CKB, no wallet](https://testnet.explorer.nervos.org/transaction/0x91acae7b00a0210e3779b76ec974395964ba65e7797780dd3a9d815e4245d0f5)
→ [swept](https://testnet.explorer.nervos.org/transaction/0x3c3b734fdda064e108dbcf0d989d573625e5823a54f92233a66f0cfa0e08b1e3)
and [key cell back](https://testnet.explorer.nervos.org/transaction/0x3c369a5c81e66847003ff4019fd01773d97563378a07d05857a5c18d4096e006).

## Example: pay-per-minute

[`/listen`](https://ckb-session-kit.vercel.app/listen): a player for three
generative tracks (Web Audio, composed per minute on the server). Open a session
once; while it plays, the session key pays 0.5 CKB for the next minute 30 s
before it is needed, with memo `listen:<track>:<minute>`, and the server releases
that minute only to the key that paid for it (`verifyAccess`). Pause, and the
payments stop. No database. With a return-by deadline the lock allows one
payment per 24 blocks and a minute plays in less, so each minute plays and
then the player waits for the next payment; the meter never sends one before
the countdown says it may (checked on testnet on 19 Dec 2026,
[docs/evidence/2026-12-19-live-demo-listen.log](docs/evidence/2026-12-19-live-demo-listen.log)).
Off, the default, plays straight through.

`npm run smoke:listen` runs it on testnet with the server's own gating. Run on 14 Oct 2026:
[session opened](https://testnet.explorer.nervos.org/transaction/0x818094035373e3a62d34af39f98fab664f6dc089d3149d57b0a53ea7e3a30c1b)
→ [minute 0](https://testnet.explorer.nervos.org/transaction/0x10df4596aaad21201c33784fb28387d8f129d4bcf546c6a54b49ea8cb48c55c7)
→ [minute 1](https://testnet.explorer.nervos.org/transaction/0xb53479536932ff07a19d87d4d0d48fada4981e1bc66687a7a9ddd5f0fac1b6f1),
each released by the server; minute 2 claimed with minute 0's payment: refused
→ [swept](https://testnet.explorer.nervos.org/transaction/0x2f091ff6430b62d157743450cf18cc9d5f52d91852012cc348ff377f79dab8e0)
and [key cell back](https://testnet.explorer.nervos.org/transaction/0x5024c47cd6eacb822bc6c9392270bc6b4389110a353b0139475aafdbddb8cf2e).

## Token sessions (xUDT)

A session can hold a token as well as CKB: a stablecoin, game credits, a
creator's token. The owner signs once; the session key pays in the token with
no wallet, and the lock caps the units per spend the way it caps shannons, with
the same recipient and rate-limit rules. Payments top up the recipient's
anyone-can-pay token cell, so no CKB leaves the session. Closing or recovering
returns the tokens as tokens.

```ts
const { binding } = await openSession(wallet, session, TESTNET_DEPLOYMENT, {
  budget: 300n * CKB,
  token: { type: xudtType, amount: 100n, maxPerTx: 10n },
});
await spendInSession(session, client, TESTNET_DEPLOYMENT, binding, { to: creator, token: 3n, topUp: true });
```

Design, threats and both reviews: [`docs/design/token-sessions.md`](docs/design/token-sessions.md).
`npm run smoke:token` runs it on testnet. Run on 14 Oct 2026, with a test xUDT:
[session opened, 100 units](https://testnet.explorer.nervos.org/transaction/0x7dac7740cf9be29cf900085e98f43cb3557e2c956b9946a2d20ddc3dec49105d)
→ [3 units](https://testnet.explorer.nervos.org/transaction/0xa8d1d98f8fd5b22cab9fd989b58a39995171e7099b1df5df46292c6ca8f94a88)
→ [3 units](https://testnet.explorer.nervos.org/transaction/0xba27bcc564c00cdf2b8b3d3badc30091a29f17fbc4ce71bbb84117af6cb7b19d),
no wallet; 11 units in a 10-unit session: rejected by the network (code 20)
→ [94 units swept back](https://testnet.explorer.nervos.org/transaction/0x798c65c8ab49de39eb5aeb084c386f6ec1e1803e12636129ba73ace24b710a5d).

**Try it in the browser:** [ckb-session-kit.vercel.app/tokens](https://ckb-session-kit.vercel.app/tokens):
pay-per-read again, 2 tokens per article. The demo token is free to mint from the
page: its issuer is an anyone-can-pay cell nobody holds the key to, and xUDT lets
whoever spends an issuer cell mint, so anyone can (it is worth nothing). The
server releases an article after `verifyAccess(…, { token })` finds, on-chain,
that this key paid 2 units of this token for it. `npm run setup:token` creates
the issuer cells; `npm run smoke:read-tokens` runs the page's flow on testnet.
Run on 14 Oct 2026:
[minted 20 units with only the minter's key](https://testnet.explorer.nervos.org/transaction/0x37e5005a74ee503a86813907c6aef1d02e930c9575c271751d6fafed9cdeef75)
→ [session opened](https://testnet.explorer.nervos.org/transaction/0x366d40dad9c8be024af28e93aa4b65e8f0a7ad9903ff923eb5c192d49c99c678)
→ [2 units for an article](https://testnet.explorer.nervos.org/transaction/0x9a16f6601309af1deec985c55a7537195047c28630d0cae719e8e8afc3d01dee),
released by the demo's server route; at a 3-unit price the same payment is refused
→ [18 units back](https://testnet.explorer.nervos.org/transaction/0x3688288b9c49c771b85a38a80806f9fefead39b936caea92ecb97e6d4a3aa2ee).

## Funding an app-built transaction

Some apps build their own transaction: a crowdfunding pledge spends the
campaign cell and creates a typed pledge cell and a receipt. The session can pay
for it, with no wallet prompt: `fundInSession` adds session cells, at most one
change cell and the key cell (which pays the fee) to the app's transaction, and
`sendWithSession` builds, funds, signs with the session key and sends.

```ts
// overhead: what the app's outputs hold beyond the amount; it depends on the app's deployment.
const session = createSession({ expiresAt, scope: { maxPerTx: amount + overhead } }); // no recipients
const { binding } = await openSession(wallet, session, TESTNET_DEPLOYMENT, { budget, minInterval: 0n });

const hash = await sendWithSession(session, client, TESTNET_DEPLOYMENT, binding, async () => buildPledgeTx(), {
  feeRate: 2000n,
  check: (tx) => assertPledgeShape(tx), // the app's own rules on the finished transaction
});
```

What it takes, and why:

- **A session without a recipient.** The lock lets a recipient-scoped session
  pay only its recipient and the owner, in plain cells, so a typed output to
  another lock is refused on chain (errors 13 and 18). `fundInSession` refuses
  such a session before anything is signed (`reason: "session-has-recipient"`).
  Without a recipient, a leaked key can pay anyone, typed cells included, up to
  `maxPerTx` per transaction: keep the budget small and the expiry short, and
  show a Close button (see [If a session key leaks](#if-a-session-key-leaks)).
- **`maxPerTx` covers everything the outputs hold beyond the app's inputs**,
  not just the amount: the storage of every cell the app creates, too. That
  overhead depends on the app and on the version of its scripts it deploys:
  for a CrowdCell pledge it is the pledge cell's storage (252 CKB) plus the
  receipt's, which is 300 CKB on testnet today and 262 CKB in CrowdCell's source
  at 2fd13f6 (514 to 552 CKB in all, returned to the backer later). Compute it
  from the app's own constants; the kit has none. The fee comes from the key
  cell and never counts.
- **Change is nothing or a whole session cell** (121 CKB for a plain session,
  169 for a token session): with a balance just
  above what a transaction needs, `fundInSession` throws rather than leave a
  sliver. An app that checks the balance first should accept exactly the need
  or at least the need plus the session's minimum cell, and size the budget with one session cell
  on top ([integration walkthrough, step 3](docs/integration-walkthrough.md#3-decide-per-pledge-whether-the-session-pays)).
- **No wallet input.** A cell under the owner's lock would switch the lock to
  owner mode and need the wallet's signature: refused
  (`reason: "owner-lock-input"`).
- **Races.** If the node refuses the transaction for one of the session's own
  cells (another tab spent it), it is rebuilt and sent again. If it refuses it
  for the app's own cell (another backer's pledge took the campaign cell first),
  the error is thrown unchanged (`deadInputs(e)` is true) so the app can wait
  for its cell to move and build again. The fee rate is never raised on a
  retry, so a retry cannot replace another user's pending transaction.

A CrowdCell pledge built this way passes CrowdCell's five live testnet scripts
and the session lock in the CKB-VM (`test/fund-pledge-vm.test.ts`, after
`npx tsx scripts/fetch-crowdcell.ts`). `npm run smoke:fund-pledge` runs it on
testnet, against CrowdCell's live scripts, on a campaign of its own. Run on 3 Nov 2026
([log](docs/evidence/2026-11-02-fund-pledge.log)):
[campaign created](https://testnet.explorer.nervos.org/transaction/0xafbced2f56328fc19db61e9751e1aeb4e3d6f702f3941277bd681fe6460d9fa4)
→ [session opened, no recipient, 773 CKB, 652 CKB per transaction](https://testnet.explorer.nervos.org/transaction/0x0dc8fdde564befa201a2c92a2ac2ee0fb3a3a660389dfb1a4205709dfbccbf76)
→ [100 CKB pledged, no wallet](https://testnet.explorer.nervos.org/transaction/0x282adf8e8a25bef1bde96d285856c96c1fd7d1f4ff7d28da3e67669879a12b67)
(a 101 CKB pledge refused before signing)
→ [session swept back](https://testnet.explorer.nervos.org/transaction/0x80121445ab4d2d9746afdcd0f0f32ccbc7f30254801d987d618d8824fd4ae381)
→ after the deadline, [campaign finalized as Failed](https://testnet.explorer.nervos.org/transaction/0xe248c5353d534b99b7b0ec8b0f127253d7e54ff9d6157b1ce216bb845b3836cb)
→ [pledge refunded, receipt reclaimed](https://testnet.explorer.nervos.org/transaction/0xa2e7acc7f95cf88c42f462ee470502e5d26934356c52fa30d37f444096c07d25).

## Subscriptions

The same lock with the roles moved: the subscriber owns the cell, the creator's
server holds the session key. The network lets the creator charge at most the
price, at most once per period per cell (the library keeps one cell per
subscription), and only to the creator's address, while the subscriber is offline; the subscriber cancels alone at any time. **No change to
the deployed lock**: the price is `max_per_tx`, the period is `min_interval`,
the payout address is the recipient.

```ts
// subscriber: one signature; the first period is paid at once
const { subscription } = await openSubscription(wallet, TESTNET_DEPLOYMENT, {
  charger, payTo, price: 10n * CKB, periodBlocks: 10n, budget: 173n * CKB, account,
});
// creator's server, once per period, no subscriber involved
await chargeSubscription(chargerKey, TESTNET_DEPLOYMENT, subscription, { payTo, topUp: true });
// creator's server, on every request, with no database
const r = await subscriptionStatus(client, TESTNET_DEPLOYMENT, subscription, { openTx, account });
// subscriber, any time; returns once the node takes it: wait for the commit, then call
// again, and `nothingFound` confirms nothing is left to charge
await cancelSubscription(wallet, TESTNET_DEPLOYMENT, subscription);
```

Without a database, `subscriptionStatus` grants by subscription, not by account: a
subscriber who cancels and opens again with the same terms can present every
account they ever opened with (one lock, one ongoing price). Key what you grant by
the subscriber's lock, or keep a database (see docs/API.md, `subscriptionStatus`).

The design was attacked on paper before any code
([`docs/design/subscriptions.md`](docs/design/subscriptions.md)). The
subscriber's money held; the creator's side did not, and the library now covers it:
- the opening pays the first period, since a new cell cannot be charged for a whole period;
- access follows payments, not the live cell, so re-creating the cell to reset its age gains nothing;
- the opening commits to an account id (hashed) under the subscriber's signature, so nobody can present someone else's subscription.

Several mature cells of one subscription can be merged in one charge, and
together they still pay at most one price. Each subscription is checked on its
own: two subscribers' cells charged in one transaction are refused (error 13),
since each sees the other's change as a third party, so a creator sends one
charge per subscriber. A subscriber's cancel sweeps every cell of the
subscription in one transaction.

A charge costs the session lock 21,589 cycles on the deployed binary (the 17 Dec
charge below, 120-byte args, replayed with ckb-cycle-tools; 20,999 on the 14 Oct
binary).

`npm run smoke:subscription` runs it on testnet. Run on 26 Oct 2026:
[opened, first period paid](https://testnet.explorer.nervos.org/transaction/0x383242a3bf89ae8007fc8fc4f7ec04420718c2e32590bdbbd445bcf4c4e2a1b9)
→ the creator's check accepts the terms, the first payment and the account, and refuses another account
→ a charge 1 block in: rejected by the network (code 14)
→ [charge 1](https://testnet.explorer.nervos.org/transaction/0xf98e36b2f5ef1bb86875fb0989e32f25f67807bc95e34aa273b497db5eebdb16)
→ [charge 2](https://testnet.explorer.nervos.org/transaction/0x930beb93436c884f679f691a901eec1db4742fd69cd28e8d63b4eb386de260e0), a period later, charger key only
→ a third charge refused: what is left cannot cover a price and a cell
→ [cancelled by the subscriber alone, 153 CKB back](https://testnet.explorer.nervos.org/transaction/0x235c9d2e4fc2205fa552c144890002f611c362402b62ceb1dc8540160c459c4f).

**Paid in a token.** The same flow in an xUDT (a stablecoin, say): pass
`token: { type, amount }` to `openSubscription`. The lock's per-payment CKB limit
is 0, so no CKB ever leaves the cell; the price is the per-payment token limit, and
charges top up the creator's anyone-can-pay token cell. `npm run smoke:subscription-token`
ran it on 27 Oct 2026 with the demo token:
[opened, first 2 units paid](https://testnet.explorer.nervos.org/transaction/0xc168cc4f0122a0c84add3449a261dd400defacffc59934d2c906da60d10353ba)
→ a charge 1 block in: rejected (code 14); a charge moving 1 shannon of CKB too: rejected (code 12)
→ [charge 1](https://testnet.explorer.nervos.org/transaction/0x7aa3872fec7e32e5b1f4e719d034a0d7310f717aa128642a1bfb2d252efceb6d)
→ [charge 2](https://testnet.explorer.nervos.org/transaction/0x20ee3154a4db0d375f3f444e48fe9d4e47587abb2df0111c7979c0d03823335c), each 2 units with no CKB out
→ a third refused: no tokens left
→ [cancelled by the subscriber alone](https://testnet.explorer.nervos.org/transaction/0x9121f5f3bcd7614a2c191ec99550bf57f56117733cdd670a3e2fb300f9c05f51).

**Ending on its own.** `openSubscription(..., { deadline: { at } })` (or
`{ block }`) writes a deadline into the subscription's lock (since 2.8.0; the
session lock is unchanged, the deployed `0x9007…` binary already reads it). The creator charges as usual until then; after
it anyone, a keeper included, with no signature, can send what is left back to
the subscriber (`revokeExpired`, `findExpiredSessions`, examples/keeper.ts),
which ends access as a cancel does. The same rules as a session's deadline (see
[Deadline revoke](#deadline-revoke-on-testnet)), with the period as the rate
limit: at least 24 blocks. The cell holds 8 CKB more (161 CKB; 290 with a
token). Keep the returned `subscription` as it is: its `deadline` is part of the
lock, and every later call finds the cells by it. `npm run smoke:subscription-deadline`
ran it on 17 Dec 2026 with a block deadline 50 blocks ahead:
[opened, first 10 CKB paid](https://testnet.explorer.nervos.org/transaction/0xce93dbaef114d4acbb547fbca70c31f61f82d6e27bdcf200da46bfd5b9809526)
(120-byte args)
→ [charge 1](https://testnet.explorer.nervos.org/transaction/0xffbcf148861c3b5a9a4a011d51b00c098328310541b97f51f03706c46fa45513), a period later, before the deadline
→ a return before the deadline: refused by the node as Immature
→ after it, the keeper's search with no owner given found it and
[returned 171 CKB to the subscriber](https://testnet.explorer.nervos.org/transaction/0x676ff3e4d1633bca5667f3121a257b7c837ae546565d9e643b1a4cf8c0dc9e82),
no signature, 13,791 cycles; the status then says returned, not active
(docs/evidence/2026-12-17-smoke-subscription-deadline.log).

**Try it in the browser:** [ckb-session-kit.vercel.app/subscribe](https://ckb-session-kit.vercel.app/subscribe):
2 CKB per 60 blocks; members' notes the server releases only while you are paid up.
It offers the same return-by choice (the cell then holds 161 CKB of storage, 290
with the demo token). The page reads the wallet's open subscriptions from the
chain, so one opened in another browser, or before the site's storage was
cleared, is found with its deadline and can be cancelled from there; when there
are several it lets you pick. The account id the notes are bound to is kept
in the browser (localStorage), since the chain cannot give it, so the notes are
served only in the browser that subscribed
([docs/evidence/2026-12-18-live-demo-subscribe-discovery.log](docs/evidence/2026-12-18-live-demo-subscribe-discovery.log)).

**Deploying it.** The server that charges holds the charger key (`CHARGER_KEY` in
the deployment's environment, on Vercel for the demo). Make it a **key of its
own, never the creator's key** or the key behind the payout address: the lock
limits what the charger can take from subscriptions, but nothing limits what a
key can do with its own cells, so a leak of the server's environment would also
hand over all the creator's income. Give it only a few fee cells. `npm run
setup:charger` creates one in `.env.charger` (gitignored) and prints its address
and the next steps; nothing is sent. A status or a charge reads at most
`MAX_SUBSCRIPTION_CELLS` (16) cells under one subscription's lock and refuses
beyond that (`SessionPolicyError`, reason `"too-many-cells"`), so planted cells
cannot make one request cost thousands of RPC calls. Only cells of the
subscription's kind count (plain CKB, or exactly its token): the indexer leaves
other cells out, including look-alikes of the token with longer args. The
subscriber clears planted ones without cancelling:
`clearPlantedCells(wallet, deployment, subscription)` sweeps every cell not made
by the opening, a charge or the subscriber (and any look-alike of the token)
back to the subscriber, at most 30 per transaction, one signature each, and
leaves the subscription's own cells as they are. Only the subscriber's and the
charger's spends count toward the 64 recent transactions a status reads;
creations by anyone else are paged past, up to 1024 per period.
`npm run smoke:clear-planted` checks it on testnet: 16 planted cells block the status and charges, `clearPlantedCells` clears them, and the next charge stays on time.

## Which wallets can own a session

The owner signs to open, close and recover, so the owner's wallet must work. `npm
run matrix:wallets` runs the session and subscription flows on testnet with each
kind of owner lock the demo's wallet picker gives, signing the way that wallet
signs (EIP-191 for Ethereum wallets, Bitcoin message signing, and so on). Run on
26-27 Oct 2026:

| Owner wallet | session opened | paid 1 CKB | session swept | key cell back | subscribed | cancelled |
|---|---|---|---|---|---|---|
| CKB default lock (secp256k1): Neuron, CKB CLI, most libraries | [0x5e14b73f…](https://testnet.explorer.nervos.org/transaction/0x5e14b73f596c0938d228f117bfcae5788ae1c043f93ba6c97b73041febe2a7a4) | [0xd89e75ff…](https://testnet.explorer.nervos.org/transaction/0xd89e75ffc99be568127dda64b35f09966c0a6e9f6c3b805b2e2d85cc099260f9) | [0xd9336db9…](https://testnet.explorer.nervos.org/transaction/0xd9336db92d25b50f4f42cb715c8b1f84bca40c30d3cff9638108bd6021ad61f4) | [0x881ca37f…](https://testnet.explorer.nervos.org/transaction/0x881ca37f01bfe087da0e1eda74e712f2ac1e9d18b126867099c20a7a2fc42a87) | [0x2b0274df…](https://testnet.explorer.nervos.org/transaction/0x2b0274df681c435ab40a685110906dfe7e78658b5cb87eac885823da3329dad7) | [0x9aeff7dc…](https://testnet.explorer.nervos.org/transaction/0x9aeff7dc0518e8b4a12228cfe60768bd0a02481c474e38b5bb61733a1284f634) |
| Omnilock, Ethereum auth (0x12): MetaMask, OKX (EVM) | [0xae66203d…](https://testnet.explorer.nervos.org/transaction/0xae66203d64e7000d200992280e0bfbff7ffd08b83a18b22686fa01e7663230f1) | [0x3b0211b0…](https://testnet.explorer.nervos.org/transaction/0x3b0211b0c260c9cd0a009276271c9cb5007fcd4d566ab4eac161280a8e4c0206) | [0xe5bc64e9…](https://testnet.explorer.nervos.org/transaction/0xe5bc64e9980482c5eeeb832a204fa9142006b64badc97f6f845f328ecc0f1170) | [0xf795b033…](https://testnet.explorer.nervos.org/transaction/0xf795b0331fbee0e850f238c89f3728b4f7e22fcaacf66ee0e2cfc7344c9f83fd) | [0x6f5b5666…](https://testnet.explorer.nervos.org/transaction/0x6f5b5666593c7d4c63a69c0afcec90a1440dc1ad3c1570001cc8c059621c889c) | [0x9e963bbf…](https://testnet.explorer.nervos.org/transaction/0x9e963bbfdf38eebc238f7b4c77290fc9228e8f6fdaba70ee039c73a7821517e3) |
| Omnilock, Bitcoin auth: UniSat, OKX (BTC) | [0x9a1beefc…](https://testnet.explorer.nervos.org/transaction/0x9a1beefc1fbc7d6a3d0eee5ef14a4b9c37c60f26794ff9716ee8ea8da9235f3d) | [0xe5db9f8b…](https://testnet.explorer.nervos.org/transaction/0xe5db9f8bf28be2a1e5859037643ba2b84cb38150b143c8113479002e7ff21e11) | [0x5f7f4d69…](https://testnet.explorer.nervos.org/transaction/0x5f7f4d69404be44a09bc0d35e40890e85e1c16ab70fefb20926ae516c4f4056f) | [0x44a0e09d…](https://testnet.explorer.nervos.org/transaction/0x44a0e09da81c6df8377971c08e08131c88fd22e307a511f6077f63d02a9ae86e) | [0xf44697da…](https://testnet.explorer.nervos.org/transaction/0xf44697da2f0c19d62370113d89b5e767735338eadab5ec236c2946831842c2a3) | [0x38141883…](https://testnet.explorer.nervos.org/transaction/0x3814188336d6a345a525a0eb9805d35202072c2567c4f1bae3b50a2a1fdb0be9) |
| Omnilock, Dogecoin auth | [0xbd693312…](https://testnet.explorer.nervos.org/transaction/0xbd6933129c74bae2a9ed16467ea422c093e8869f901a871994cc41838667bbb5) | [0x1f7069e9…](https://testnet.explorer.nervos.org/transaction/0x1f7069e9fb0e078dccaa291be51c24bc86d6245b2925446a917d09b68f18dbf2) | [0x356fb5f1…](https://testnet.explorer.nervos.org/transaction/0x356fb5f179bb2aee0d396b1933840eb6c96b693907d68deaf78970934a2cd260) | [0x093d5331…](https://testnet.explorer.nervos.org/transaction/0x093d533118f9f671928f87a710eb0079275246ad552ab39c8e131e60c5df9c1d) | [0x6d8c67d7…](https://testnet.explorer.nervos.org/transaction/0x6d8c67d776d499b099649bcbc24d7647d42ec488c6f95e30a8c5177764980c42) | [0x0e98ab80…](https://testnet.explorer.nervos.org/transaction/0x0e98ab80f1b09993fcb78bf7ed835f1212c8c00f79c57483a4c242eabfdb88ec) |
| Nostr lock: NIP-07 extensions | [0x24e6503a…](https://testnet.explorer.nervos.org/transaction/0x24e6503a5e0113bef6b506434cf202e2fa6e10d47723e301d290bdcadcf4a079) | [0x297eaa51…](https://testnet.explorer.nervos.org/transaction/0x297eaa51014e9a4a6cdfa889527ac32e381aebe21d2cfa2b21078a849fb79989) | [0x05dfbc09…](https://testnet.explorer.nervos.org/transaction/0x05dfbc0979d09a784d4943d49ecbfcb6a5d718c01a620816b4cdb0bc4f57e62f) | [0xd9139c2e…](https://testnet.explorer.nervos.org/transaction/0xd9139c2ee919c133c3d107b0e5a60789e48553ba38f33024d90af10a7c9ce601) | [0x832c08a3…](https://testnet.explorer.nervos.org/transaction/0x832c08a309464e20ce3441034d1aebcdade51721f21bc14bbc11b7237ed7484b) | [0xf6cfb847…](https://testnet.explorer.nervos.org/transaction/0xf6cfb8478fd6f53bab2b192f6ebfd7b498522299d122b91205a759b43e97778f) |

The first run refused the MetaMask row: the check that refuses owner locks which
verify no signature did not know Omnilock's auth flag 0x12, the one CCC gives
Ethereum wallets. Fixed, with a test built from the lock CCC derives for an
Ethereum account. **JoyID** signs with a passkey and cannot be scripted; it was
tested by hand in the demo (10 Oct).

`openSession` and `openSubscription` check the owner's lock first
(`assertSigningLock`). The session lock gives owner mode to any transaction that
spends a cell under the owner's lock, so a lock that opens without the owner's
signature would let anyone sweep every session. Since 2 Nov the check is a list
of reviewed configurations:

| Owner lock | Result |
|---|---|
| secp256k1 (CKB default), secp256k1 multisig, with or without a since | accepted |
| Omnilock, auth 0x00-0x06 or 0x12, no mode or only time-lock or supply | accepted |
| Nostr lock, signing mode (`args[0]` is 0) | accepted |
| JoyID | accepted, reviewed from its documentation only: its contract is closed source, so it could not be reviewed from source; revisit if the source becomes available |
| Anyone-can-pay, PW-Lock, always-success (by type id, or their deployed binaries by data hash) | refused: they open with no signature |
| Omnilock in anyone-can-pay or administrator mode | refused |
| Nostr lock in proof of work mode (`args[0]` not 0) | refused: anyone who does the work can unlock it |
| Omnilock auth 0xFC-0xFE, the proxy locks, any other lock | refused unless you pass `allowUnreviewedOwnerLock: true` (`allowUnreviewedChargerLock` for a subscription's charger) |

PW-Lock is refused because the build deployed on CKB is its anyone-can-pay
variant: a transaction with no signature in the witness takes the payment path,
whatever the args. MetaMask and other Ethereum wallets get an Omnilock (0x12)
from CCC, which is accepted. `allowUnreviewedOwnerLock` lets an unreviewed lock
through with a warning; use it only once you have checked that the lock cannot
open without its holder's signature. It never lets a refused lock through.

JoyID is the one accepted lock this kit could not review from source. There is
no option to exclude it; an app that does not want JoyID owners can refuse them
itself before calling `openSession` (or `openSubscription`), next to the kit's
own `assertSigningLock` check:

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

Owner-mode safety rests on the deployed code of the owner's lock, not only on
this kit. Every unlocking path of each accepted lock, and what it signs, is
listed in [docs/design/owner-locks.md](docs/design/owner-locks.md): in the
accepted configurations every path signs the whole transaction, and the mainnet
Omnilock build has no CoBuild or open-transaction mode. Two things follow:

- **Never sign an open or partial transaction with a lock that owns sessions.**
  Anyone holding that piece could spend your sessions with it.
- **Omnilock, JoyID and the Nostr lock are deployed under type ids**, which
  their deployers can upgrade. The review covers the code deployed on 5 Nov
  2026; an upgrade that added a partial-signing mode would also apply to
  sessions that are already open.

`openSession` and `openSubscription` read the live code cell of an Omnilock,
JoyID or Nostr owner lock and compare its data hash with
`REVIEWED_OWNER_LOCK_BUILDS`, the builds reviewed above (mainnet and testnet).
A build not in that list is reported as a warning (`"owner-lock-build-unreviewed"`,
with the observed hash, to `onWarning` or `console.warn`), not refused, so a
vendor upgrade does not stop sessions from opening; if the code cell cannot be
read, the warning is `"owner-lock-build-unresolved"`. This covers new sessions
only: one already open follows the type id.

JoyID replaced its testnet lock on 10 Dec 2026 (data hash `0x7821abbf…`). The
new build adds a SPHINCS+ signature over the same whole-transaction message and
is listed in `REVIEWED_OWNER_LOCK_BUILDS` from 2.7.1; under 2.7.0 a JoyID owner
on testnet gets `"owner-lock-build-unreviewed"`. See
[docs/evidence/2026-12-12-joyid-testnet-build.md](docs/evidence/2026-12-12-joyid-testnet-build.md).

## The on-chain session lock

[`contracts/session-lock`](contracts/session-lock/src/main.rs) is a CKB lock script in
Rust. A cell under it can be spent two ways:

- **Owner mode** — the transaction also spends a cell locked by the owner's lock.
  Anything goes: revoke, sweep, top up.
- **Session mode** — the transaction also spends the session key's *key cell*. The
  network then enforces, on-chain:
  - **outflow limit** — at most `max_per_tx` shannons leave per transaction, fees
    included, so the fee cannot be used to drain the cell. The limit is for all
    the session's cells together: cells under the same lock (same args) are one
    script group, so taking `max_per_tx` from each of three cells is refused.
    Cells of another session or subscription (other args) are checked on their
    own, against their own limit and recipient; one session's unused limit never
    covers another's;
  - **recipient allowlist** (optional) — payments may only go to one lock (plus
    change, the key cell, and the owner). The key cell may come back smaller
    (it pays the fee) but never larger, so the key cannot park session funds in
    its own cell and pay anyone from there. The fee is not an output, so the
    allowlist does not see it: a leaked key can still give up to `max_per_tx`
    per transaction to the miner as fee, paying the recipient nothing. Set a
    rate limit (`min_interval`) whenever you set a recipient;
  - **rate limit** (optional) — each session cell must have aged `min_interval`
    blocks before it can be spent again (relative `since`). The limit is **per
    cell**: with *n* session cells, the key can spend from each of them in the same
    block. `openSession` creates one cell. With `min_interval` 0 there is no
    rate limit: every spend is within `max_per_tx`, but spends can repeat in
    every block until the cell is empty, and `openSession` warns
    (`SessionWarning`, `"no-rate-limit"`; also for `min_interval` 1, almost the same). The interval is a number of blocks,
    not a fixed time: block time varies (see the
    [average block time](https://explorer.nervos.org/charts/average-block-time));
  - **no splitting** — a session spend may send at most one cell back to the
    session lock, so the key can merge session cells but never multiply them,
    which makes the per-cell rate limit a per-session one for sessions opened
    with `openSession`. (Anyone can add cells under a session lock, but only
    with their own money: it never multiplies what the owner put in);
  - **no type scripts** — in a plain session, the session cells spent and their
    change carry no type script: a change cell given a type the key controls could
    later refuse every spend, the owner's sweep included, freezing the whole
    balance. A token session allows exactly one type, its own xUDT, and caps the
    units that leave per spend (`max_per_tx_token`) the way it caps shannons.

Signatures are delegated to the standard secp256k1 locks of the owner and the
session key (the pattern sUDT's owner mode uses), so the script carries no
cryptography: **9,448 bytes, no allocator, no C, 17,348 cycles for a session spend
on testnet** — about 1.1% of the transaction (the deployed `0x9007…` binary;
figures and sources under [Enforced by the real network](#enforced-by-the-real-network)).
In the real CKB-VM, `test/session-lock.test.ts` runs its rule-by-rule suite on
legacy args and on three deadline variants (580 cases) and
`test/deadline-revoke.test.ts` covers return mode (119), most asserting a
specific rejection code; CI builds the contract and requires them.

**What it cannot do:** enforce an expiry time. A CKB script can prove time has
passed (`since` is a lower bound) but never that it has not. Expiry is enforced
in the browser; the owner can revoke on-chain at any moment, and the session
cell's balance caps the total at risk. **Expiry in the browser revokes nothing
on chain.** After `expiresAt` the key still satisfies the lock, and the funds
stay at risk until the owner's sweep (`closeSession` or `recoverSessions`)
is confirmed.

**Enforced where:**

| Rule | Browser (`checkRequest`) | Session lock (on-chain) |
|---|---|---|
| `expiresAt` | yes | **no** (cannot be) |
| `maxPerTx` | yes | yes, fees included |
| recipient | yes | yes, if `scope.recipients` has one entry (`openSession` reads it from the scope) |
| rate limit | — | yes, per cell (`min_interval` blocks) |
| revocation | — | only by an owner transaction (`closeSession` / `recoverSessions`) |
| deadline (sessions 2.7.0, subscriptions 2.8.0; testnet since 8 Dec 2026) | — | anyone may return the funds to the owner after it, if someone does; the key keeps working until then (see below) |

### If a session key leaks

The key cannot be revoked by expiry: after `expiresAt` it still satisfies the lock
until the owner's sweep is confirmed on chain. The browser forgetting the key, or
refusing to use it, does not change that. Until then it can move at most `max_per_tx` per transaction,
only to the recipient if one is set (or to the miner as fee: the recipient rule
covers outputs, and the fee is not one), and, with a rate limit, once per
`min_interval` blocks per session cell. Without a rate limit, a leaked key can
repeat spends of `max_per_tx` in every block until the session is empty, each
one within the limit; a recipient does not slow it down, since it can burn
`max_per_tx` in fees every block. Set
`min_interval` whenever you set a recipient. The owner should sweep at once:

- with the key still at hand: `closeSession(wallet, session, deployment, binding)`;
- without it (device lost or wiped): `recoverSessions(wallet, deployment)` finds
  every session the wallet opened and sweeps them, without the key.

An owner sweep is accepted at any time and ignores the scope. It is not certain
to beat a spend already racing it: the key holder can replace a pending sweep by
paying a higher fee, so sweep early, and resweep what is left. Keep budgets
small: the budget is the most a session can ever lose.

**Owner and session locks must need a signature.** The lock trusts that an input
under the owner's lock means the owner signed. Plain secp256k1, signing
Omnilock and the Nostr lock in signing mode are fine, and so is JoyID as far as
its documentation goes (closed source, not reviewed from source); anyone-can-pay, PW-Lock and
the Nostr lock in proof of work mode are not, since anyone could spend the
owner's cell and get owner mode. See [which wallets can own a
session](#which-wallets-can-own-a-session).

A session-lock cell occupies 121 CKB (153 CKB with a recipient), so its balance
and its change must stay above that.

### Deadline revoke (on testnet)

`expiresAt` revokes nothing on chain, and only the owner's transaction does. A
session opened with a deadline adds a second way: once the deadline has passed,
**anyone**, with no signature, may send the session's cells back to the owner's
lock. A keeper (the app's server, a cron job, the owner's other device, a
stranger) can end every expired session without the owner coming back.
Design and review: [docs/design/deadline-revoke.md](docs/design/deadline-revoke.md),
implementation notes: [docs/design/deadline-revoke-impl-notes.md](docs/design/deadline-revoke-impl-notes.md).

```ts
import { openSession, revokeExpired, findExpiredSessions, type SessionLockDeployment, type Session } from "ckb-session-kit";
import { ccc } from "@ckb-ccc/core";

declare const wallet: ccc.Signer, session: Session, deadlineDeployment: SessionLockDeployment;

// The owner opens with a deadline (minInterval at least 24 blocks).
await openSession(wallet, session, deadlineDeployment, { budget: 300n * 100_000_000n, minInterval: 24n, deadline: "expiresAt" });

// Later, anyone: return every expired session of this owner.
const ownerLock = (await wallet.getRecommendedAddressObj()).script;
for (const s of await findExpiredSessions(wallet.client, deadlineDeployment, { ownerLock })) {
  await revokeExpired(wallet.client, deadlineDeployment, { lock: s.lock, ownerLock });
}
```

`examples/keeper.ts` does this on every new block.

What the lock guarantees for a deadline D: before D, a return is refused by
the node (the deadline is an absolute `since` every input must carry); from D
on, a return can only spend this session's cells, into exactly one output under
the owner's lock, untyped (in a token session, the token with every unit), less
a fee of at most `REVOKE_FEE_CAP` (0.001 CKB) per return transaction. The owner's
sweep works as before, at any time. A malformed deadline disables the return
path and nothing else.

What it does not do:

- **It is permission, not automation.** If nobody sends a return, the session
  stays spendable by its key, as today.
- **The key keeps working until a return commits.** A timestamp deadline is
  checked against the median time of the last 37 blocks, so a return becomes
  possible a few minutes after D (about 18 blocks), not at D. A leaked key can
  spend in that time, and can replace a pending return by paying a higher fee.
  Per cell it can move at most
  `max_per_tx × (1 + ceil((L + K + 11) / min_interval))`, with L the median lag
  (18 blocks for a timestamp deadline, 0 for a block number), K the keeper's
  delay in blocks and 11 the worst proposal and commit delay. `openSession`
  refuses a deadline with `minInterval` under 24, which with a keeper on every
  block gives 3 × `max_per_tx` per cell for a timestamp deadline and 2 × for a
  block deadline. Without a rate limit the key wins every race.
- **The owner pays the fee.** Whoever builds a return picks its fee, so plan on
  the full 0.001 CKB per return.
- **Testnet only.** The binary with the return path has a new code hash
  (`DEADLINE_CAPABLE_BINARIES`, 0x9007…). It was deployed on testnet on 8 Dec 2026
  (tx 0x33675bda…5360) and is `TESTNET_DEPLOYMENT`; the previous 0xab41… is the
  newest of `TESTNET_LEGACY_DEPLOYMENTS`, so its sessions can still be spent,
  closed and recovered. Not on mainnet. Every binary without the return path
  refuses 88/120/136/168-byte args even in owner mode, so the library writes a
  deadline only for a deployment `assertDeadlineCapable` passes. Sessions
  without a deadline work as before under every deployment. Proven on testnet
  by `npm run smoke:deadline` (docs/evidence/2026-12-08-smoke-deadline.log):
  a return before the deadline is refused as immature and accepted after it.

A deadline session cell occupies 8 CKB more: 129 CKB (161 with a recipient; a
token session 258, 290).

Subscriptions can carry one too (`openSubscription`'s `deadline`, see
[Subscriptions](#subscriptions)): the subscriber is the owner and the charger
key is the key, so the same guarantees and limits hold, with the period as
`min_interval`.

### If the page is compromised

The session key is a raw secp256k1 private key, held as a hex string in
JavaScript memory (`Session.privateKey`) and saved as such in IndexedDB by
`indexedDbStore` (or kept in memory by `memoryStore`). Web Crypto has no
secp256k1 keys, so it cannot be held as a non-extractable key. Any script
running on the same origin (an XSS bug, a compromised dependency, an injected
script) can read it, copy it off the device, and sign with it. Treat that as a
leaked key: everything in [If a session key leaks](#if-a-session-key-leaks)
applies. Such a script can also ask the connected wallet to sign; the wallet
shows that prompt to the user.

What still holds, because the lock enforces it on chain and not the page:

- at most `max_per_tx` shannons leave the session per transaction, fees
  included (and, in a token session, at most its token limit);
- with a recipient, only to that recipient (or to the miner as fee); the key
  cell may not grow;
- with `min_interval`, once per interval per session cell;
- the session's balance and the 62–64 CKB key cell are the most it can lose;
  the owner's other cells are out of reach, since owner mode needs the owner's
  own signature;
- the owner can sweep at any time with `closeSession` or `recoverSessions`.

What does not help: browser expiry (`expiresAt`) and clearing the store revoke
nothing on chain; a copied key stays valid until the owner's sweep is confirmed.

What an app should do:

- serve a strict Content Security Policy and keep third-party scripts off the
  origin that holds sessions (the demo's headers are in `demo/next.config.ts`);
- keep budgets small, and set a recipient and `min_interval` where the app has
  one payee;
- check paid access on the server, from the chain (`verifyAccess`,
  `subscriptionStatus`), never from what the page says, and pass
  `minConfirmations` for anything valuable;
- sweep at once on any suspicion, and sweep again if a spend raced it.

### Enforced by the real network

Deployed on testnet on 8 Dec 2026: code hash `0x900767d9…45652b` (`data2`,
9,448 bytes, [deploy tx](https://testnet.explorer.nervos.org/transaction/0x33675bdaab6590e3b6ca071c0bfc35e301850fbcfbc5792fbe74ce0859f35360)),
see [`deployment/testnet.json`](deployment/testnet.json). The code is immutable.
Earlier deployments (8 Oct, before errors 16–18; 13 Oct, before token sessions;
14 Oct, `0xab419466…4c08ce`, before the deadline return path) are kept in
`TESTNET_LEGACY_DEPLOYMENTS`, so `recoverSessions` still sweeps sessions opened
under them.
`openSession` and `openSubscription` refuse them: new cells go under the current
lock only.

Reference the lock with `hash_type` `data1` or `data2` (or `type`, for a
type-id deployment). Under `data` (CKB-VM version 0) the binary faults on load,
owner mode included, so a cell under it could never be spent; the library
refuses such a deployment when opening.

Before it builds an opening, the library reads the deployment's cell dep from
the client's network (`getCellLive`, a dep group resolved) and refuses unless it
holds code hashing to `codeHash` (`assertCurrentDeployment`), once per client
and deployment. `TESTNET_DEPLOYMENT` on a mainnet client is therefore refused.
There is no mainnet deployment and no `MAINNET_DEPLOYMENT` constant: to use the
lock on mainnet, deploy the binary yourself (byte-identical, see below) and pass
your own `SessionLockDeployment` (`codeHash`, `hashType: "data2"`, `cellDep`).

Verify the deployed lock yourself. The deployed binary was built with rustc
1.99.0 on the x86_64-pc-windows-gnu host (pinned in
[`rust-toolchain.toml`](contracts/session-lock/rust-toolchain.toml)), and a
rebuild there is byte-identical to the code on chain. On Windows, from the
repository root:

```sh
rustup toolchain install 1.99.0-x86_64-pc-windows-gnu --profile minimal --target riscv64imac-unknown-none-elf
(cd contracts/session-lock && cargo +1.99.0-x86_64-pc-windows-gnu build --release --locked)
npm ci && npm run check:lock-hash
```

The last command compares the build's data hash with `codeHash` in
`deployment/testnet.json` and fails on any difference; CI's `lock-hash` job runs
the same three steps. Another host or rustc builds a working lock with other
bytes, so its hash will not match.

[`docs/SECURITY-EVIDENCE.md`](docs/SECURITY-EVIDENCE.md) collects the evidence
for each rule and error code in one report: the check in the script, the accepted
transactions, the node's rejection text, the CKB-VM tests, and which rules have
only been shown in CKB-VM tests. `npm run evidence` re-checks its logs against
testnet, read-only.

`npm run smoke:lock` runs the rules in the table below against public testnet. Run on 14 Oct 2026, on the lock deployed then (`0xab41…`, now legacy; session mode is unchanged in `0x9007…`, whose own testnet runs are under [Deadline revoke](#deadline-revoke-on-testnet)):

| Step | Network said |
|---|---|
| Owner funds three session cells and a key cell | [accepted](https://testnet.explorer.nervos.org/transaction/0x12a553c12e733a50f18db09edf8112031c9e39b1949e1f11699a67e3e30ba350) |
| Session key spends exactly `max_per_tx` (100 CKB), no owner signature | [accepted](https://testnet.explorer.nervos.org/transaction/0xe2fced3a5d73059465f0b9400acdf0cba3fc27e441b82d1faebcbe44b1b20a8b) |
| Session key spends 100 CKB + 1 shannon | **rejected**, error 12 (outflow exceeds max_per_tx) |
| Rate-limited cell spent with no `since` | **rejected**, error 14 (rate limited) |
| Same cell with `since` = 3 relative blocks | [accepted once mature](https://testnet.explorer.nervos.org/transaction/0xe53e4ada7f76d847b7e1883115c9b31851d8962e195cc2eb1fdaeb53e6b07653) |
| Change split into two cells | **rejected**, error 16 (too many change cells) |
| Recipient-scoped cell, 50 CKB moved into the key cell | **rejected**, error 17 (key cell may not grow) |
| Change given a type script (a valid Type ID) | **rejected**, error 18 (no type scripts) |
| Owner sweeps everything back | [accepted](https://testnet.explorer.nervos.org/transaction/0x8019404b3708050660b921201ec534cc7f20ef68fa1e836012d33f531066bae5) |

Cycles on the deployed `0x9007…` binary, replayed per script with
[ckb-cycle-tools](https://github.com/luongthanhtung03/ckb-cycle-tools) 1.8.0 on
17 Dec 2026 from testnet transactions in `docs/evidence/` (each total equals the
node's figure, which `npm run evidence` also compares with the logs):

| Transaction | Session lock | Whole transaction |
|---|---:|---:|
| Session spend by the key, 88-byte args with a deadline, rate limit 24 ([`0x486daffb…`](https://testnet.explorer.nervos.org/transaction/0x486daffb3bdf631f4c58590167df08a137c885aa39ec04f889b65a56f67b2402), 8 Dec) | 17,348 | 1,646,175 (the key's secp256k1 1,628,827) |
| Subscription charge, 120-byte args ([`0xffbcf148…`](https://testnet.explorer.nervos.org/transaction/0xffbcf148861c3b5a9a4a011d51b00c098328310541b97f51f03706c46fa45513), 17 Dec) | 21,589 | 3,290,479 (anyone-can-pay 1,619,425, secp256k1 1,649,465) |
| Deadline return, no signature ([`0x33090cd7…`](https://testnet.explorer.nervos.org/transaction/0x33090cd787690bcae515a536aef98c39a63e7b6461a82a4a6323e5652672b278), 8 Dec) | 13,598 | 13,598 |
| A subscription returned after its deadline ([`0x676ff3e4…`](https://testnet.explorer.nervos.org/transaction/0x676ff3e4d1633bca5667f3121a257b7c837ae546565d9e643b1a4cf8c0dc9e82), 17 Dec) | 13,791 | 13,791 |

In the CKB-VM tests (`PRINT_CYCLES=1 npx vitest run test/deadline-revoke.test.ts -t cycles`,
17 Dec) the same binary takes 16,187 cycles for a session spend with 80-byte
args and 16,243 with 88; a return 13,592 with one input, 21,701 with 4 and
54,137 with 16 (a token return 15,676, 27,088 and 72,736). On the 14 Oct binary
(`0xab41…`, measured then with ckb-cycle-tools): a session spend 15,651 of
1,667,978, and a token payment from the /tokens page's flow 29,031 for the
session lock, xUDT 18,795, the creator's anyone-can-pay lock 34,106, the key
1,642,571 (1,724,503 in all).

### v0.1 browser flow, verified on public testnet

`npm run smoke:testnet` funds a fresh session, spends inside its scope, and checks
that an over-limit spend is refused. Run on 8 Oct 2026:

| Step | Result |
|---|---|
| Fund the session (300 CKB) | [0x2acf…c45f](https://testnet.explorer.nervos.org/transaction/0x2acff2323c07cb36dd9d58343df83277cdab68725541020acbff4dc968d0c45f) |
| Spend 100 CKB, signed by the session key | [0x52a1…da50](https://testnet.explorer.nervos.org/transaction/0x52a1b3ba45a28614c30ddc52f0795c164141abbebd1558e6c69fb0ac45fada50) |
| Spend 150 CKB (limit 100) | refused before signing |

## Limits

What this does not do, in one place. Each is stated where it applies above.
What has and has not been shown on testnet is in
[`docs/SECURITY-EVIDENCE.md`](docs/SECURITY-EVIDENCE.md#5-not-covered-and-limits).

- **Testnet only, not audited.** The lock has had community and adversarial
  reviews, each finding fixed with a regression test, but no external audit.
  Do not put mainnet funds behind it.
- **Expiry is not on-chain.** A CKB script cannot prove that time has *not*
  passed, so `expiresAt` is checked in the browser. Browser expiry does not
  revoke the key's on-chain authority: a leaked key stays valid, and the funds
  stay at risk, until the owner's sweep transaction is confirmed. The session's
  balance is the most it can lose.
- **No rate limit means repeated spends.** With `min_interval` 0, each spend
  is within `max_per_tx`, but spends can repeat every block until the balance
  is gone. `openSession` warns; set `minInterval`.
- **The rate limit is per cell.** `openSession` makes one cell and the lock
  forbids splitting, but anyone adding more cells under the same session lock
  gives the key more cells to spend from (with their own money, never the owner's).
- **The key cell is not recoverable without the key.** `recoverSessions` sweeps
  every session cell with the wallet alone; the 62–64 CKB key cell needs the
  lost key.
- **An owner sweep can be raced.** A key holder can replace a pending sweep by
  paying a higher fee. Sweep early and sweep again.
- **Paid access needs no confirmations unless you ask.** By default
  `verifyAccess`, `verifySubscription` and `subscriptionStatus` accept a payment
  once it is committed in a block; a reorg could undo it after the content was
  released. Fine for articles and pixels. For anything costly, pass
  `minConfirmations` (e.g. `verifyAccess(client, proof, { ...expect,
  minConfirmations: 6 })`): the payment's own block counts as the first
  confirmation, a payment short of the depth comes back as `code:
  "unconfirmed"` (ask again later; it is not unpaid), and one whose block left
  the main chain as `code: "reorged"`. See docs/API.md, "Confirmation depth".
- **An access proof does not expire.** It is a bearer token for one article:
  whoever holds the signed proof can fetch that article again. It cannot be
  used for another article or by another payment.
- **Owner locks must need a signature.** An owner lock that opens without one
  (anyone-can-pay, PW-Lock, Nostr in proof of work mode) would give anyone owner
  mode; `openSession` refuses it, and refuses locks it has not reviewed unless
  `allowUnreviewedOwnerLock` is set.
- **Subscription periods are in blocks, and charges need the creator online.**
  The lock's rate limit is a block count, not a fixed duration: block time
  varies (see the [average block time](https://explorer.nervos.org/charts/average-block-time)), so a period is an
  estimate of time (`blocksForSeconds`). Nothing charges by itself: the creator's server must
  send each charge, one transaction per subscriber. Cancelling ends access at
  once, and the current period's price is not refunded.
- **Sessions are not cheap to open.** A session cell occupies 121 CKB (153 with a
  recipient), returned on close; small payments go to anyone-can-pay cells
  because a new cell needs 61 CKB.

## Why it is a separate repository

The session problem has nothing to do with any one application. Anything that wants
to act repeatedly on a user's behalf in a browser has it, so it should not be buried
inside one application's source tree.

## Related work

Other CKB projects work on nearby problems. This is what each one does, as
described in its own public post or repository, and where this kit differs.

- **CKAutomata** ([forum post](https://talk.nervos.org/t/introducing-ckautomata-payment-automation-and-nervos-dao-harvest-on-ckb/10813),
  [CKBuilder review issue](https://github.com/Nervos-Community-Catalyst/CKBuilder-projects/issues/43)):
  one-time, scheduled and recurring CKB payments, and Nervos DAO harvest. Each
  automation is a cell holding its rules, schedule and funds; the user signs once
  to set it up, and an executor submits each payment when it is due, without
  being able to change amount, recipient or schedule. The overlap is with
  subscriptions here: both let a payer sign once and be charged later while
  offline. The differences: here the subscription is one use of a general
  session lock, the creator's own server holds the key and pulls each charge,
  and `subscriptionStatus` lets that server gate content on-chain with no
  database. This kit does not schedule payments for third-party executors and
  does nothing with the Nervos DAO.
- **QuotaCell** ([forum post](https://talk.nervos.org/t/quotacell-let-your-team-spend-without-handing-over-the-treasury/11002),
  [repository](https://github.com/Ticoworld/QuotaCell)): a shared treasury
  allowance for a team. Several delegates, each with their own key, a personal
  limit and a per-payment ceiling, draw from one cumulative allowance that only
  the owner can renew, enforced by an on-chain policy cell; agent spending is a
  use it is exploring. The session lock also enforces spend limits on-chain, but
  for a different shape: one user, one short-lived key generated and held in that
  user's browser, a fixed recipient and a rate limit, so an app can act without
  wallet popups. It has no notion of several delegates sharing one allowance.
- **FiberLatch Access** ([forum post](https://talk.nervos.org/t/dis-fiberlatch-access-open-source-access-control-for-fiber-payments/10414))
  and Fiber's **Encrypted Data Payment** pattern
  ([docs](https://www.fiber.world/docs/build/encrypted-data-payment)): access to
  content paid for over Fiber. FiberLatch issues and verifies signed access
  receipts once an app has accepted a payment; in the Fiber pattern, the invoice
  preimage is the key that decrypts the data. Pay-per-read here runs on CKB L1
  instead: no channel to open, each payment is an ordinary transaction signed by
  the session key inside the on-chain scope, and the server checks the payment on
  chain (`verifyAccess`). The trade-off is that every L1 payment waits for a block
  and pays a fee, where a Fiber payment settles off-chain once a channel is open.
- **Wallet and login projects**: [JoyID](https://docs.joyid.dev/) (passkey
  wallet), [Corven Connect](https://corvanide.space/connect/docs/introduction)
  (Google and passkey sign-in with an embedded CKB wallet) and
  [CKB KeyWay](https://github.com/officialcmg/ckb-keyway) (email login with a
  recoverable CKB account, plus Fiber). These create or unlock the user's
  account. This kit does not: it starts from a wallet the user already has and
  removes the repeated signing after that, so it can sit on top of any of them.
  A JoyID owner works today (tested by hand); the other two have not been tested
  as session owners.

## Licence

MIT. See [LICENSE](LICENSE).

## Author

Luong Thanh Tung — [@luongthanhtung03](https://github.com/luongthanhtung03)
