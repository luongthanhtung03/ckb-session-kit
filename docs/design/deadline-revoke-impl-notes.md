# Deadline revoke: implementation notes

Status: **built and tested on branch `w11/deadline-revoke`; binary `0x9007…`
deployed on testnet 8 Dec 2026 (tx `0x33675bdaab6590e3b6ca071c0bfc35e301850fbcfbc5792fbe74ce0859f35360`)
and set as `TESTNET_DEPLOYMENT` on this branch; `0xab41…` moved to
`TESTNET_LEGACY_DEPLOYMENTS`. Released in 2.7.0 (9 Dec 2026).** An independent code review (8 Dec) found nothing in the contract; its
three library findings (L1-L3) are fixed, see "After the code review" below. Implements [deadline-revoke.md](deadline-revoke.md)
as revised after [deadline-revoke-review.md](deadline-revoke-review.md). This
file lists what was built, where the code departs from the design or settles
something the design left open, and what needed a human decision. When it was
first written (before 8 Dec), the design's "Plan" step 4 (an adversarial review
of the code, then a testnet deploy with the maintainer's OK) had not happened;
both happened on 8 Dec (see "After the code review" and "Testnet run").

Update, 17 Dec 2026: decision 5 below was reversed for 2.8.0:
`openSubscription` takes a `deadline` (proven on testnet,
[2026-12-17-smoke-subscription-deadline.log](../evidence/2026-12-17-smoke-subscription-deadline.log)),
with the session lock unchanged. The deployed binary is still `0x9007…`
(`npm run check:lock-hash`: 9,448 bytes, data hash equal to
`deployment/testnet.json`). The sections below describe the branch as it was
on 8 and 9 Dec; "the deployed binary" in those written before the deploy is
`0xab41…`.

## The two binaries

| | previous (testnet, now legacy) | new (return path, testnet since 8 Dec) |
|---|---|---|
| data hash | `0xab419466…4c08ce` | `0x900767d9…45652b` |
| size | 7,656 bytes | 9,448 bytes |
| source | 2.6.0 (`d5faa79`) | this branch |
| where it is built | `contracts/session-lock/target/riscv64imac-unknown-none-elf/release/` | `contracts/session-lock/target/deadline/riscv64imac-unknown-none-elf/release/` |

Both were built with the pinned toolchain (`cargo +1.99.0-x86_64-pc-windows-gnu
build --release --locked`, Windows host). The deployed binary at the standard
path was not touched: `npm run check:lock-hash` still passes against it. Before
changing the source, the unchanged source was rebuilt into a scratch target dir
and gave `0xab41…` byte for byte. The new binary was built with
`--target-dir target/deadline`, so it is a separate artifact. It was also
rebuilt from a clean `git archive` of the committed source (CRLF line endings)
and gave `0x9007…` again.

`DEADLINE_CAPABLE_BINARIES` in `src/lock.ts` lists `0x9007…`. As the design
says, the hash is content-addressed. It depends on the host and toolchain, as
`0xab41…` does. `test/deadline-revoke.test.ts` fails if the build of the
current source is not on the list, so any change to `main.rs` must update it.

The tests find the binaries by data hash, not by path
(`test/fixtures/lock-binaries.ts`). The deployed one is whichever file hashes
to `TESTNET_DEPLOYMENT.codeHash`. The new one is any other build found.

## Contract (`contracts/session-lock/src/main.rs`)

Built as designed: eight lengths, a deadline parsed by length only, mode order
owner → key → well-formed deadline → 11, rules R1-R5, errors 21-24,
`REVOKE_FEE_CAP = 100_000`. Details the design left to the code:

- **Rule order within return mode** follows the design's sketch: R1, R2, R4
  (types and token sum, 18/19/15), the capacity sum (15), R3, then R5. R1 and R2
  are one pass over the group's sinces, with R1's error first. The design's
  review points hold. The input count is taken from the main lock-hash scan,
  which reads `Source::Input` to `IndexOutOfBound`. `Source::GroupInput` is
  read to its end. Output 1 must be `IndexOutOfBound`. Every return-mode read
  comes after the owner-mode return. All sums are checked.
- **R2 epoch branch not written.** Epoch deadlines are refused at selection
  (`deadline_well_formed`), so the fraction comparison would be dead code. If
  open decision 2 is reversed, it must be added with the design's u128 formula.
- **R5 with outputs above inputs** uses `saturating_sub` (fee 0). This cannot
  happen on chain (R1 makes every input the group's, and consensus refuses
  outputs above inputs). It only matters in ckb-testtool.
- **Session mode** is unchanged in behaviour. Its group token loop moved into
  `group_tokens`, which return mode shares. The order and the codes are the same,
  and the old/new differential (below) checks that.
- **Cycles** (ckb-testtool, `test/deadline-revoke.test.ts`, `PRINT_CYCLES=1`):
  return 1/4/16 inputs plain 13,592 / 21,701 / 54,137, token 15,676 / 27,088 /
  72,736. A session spend (80-byte args) costs 15,666 on the deployed binary
  and 16,187 on the new one (+521, about 3%, mostly the larger binary to load).
  With 88-byte args it costs 16,243. Not yet measured on testnet with
  ckb-cycle-tools.

## Library

As designed, with these points:

1. **`revokeExpired` result.** The design's sketch returns a single `{ txHash,
   returned, returnedTokens?, fee }`. With the T6 split, one call can send
   several returns, so the result also has `txHashes`, `cells` and `failed?`.
   `txHash` is the first return sent. A return that cannot be built at all
   (fee over the cap, owner cell does not fit) throws a `SessionPolicyError`
   when nothing else was sent. There is no separate result variant for it.
2. **Locks of existing cells.** `sessionLockArgs` / `sessionLockScript`
   refuse a deadline without a `DeadlineCapable`, as designed. But spending,
   closing, charging and finding a session must rebuild the lock its cells
   already have, deadline included, with no capability check. That is the
   internal `existingSessionLockScript`, which is not exported from the
   package index. It is used only where the lock is reconstructed from a
   binding or from on-chain args, never to open. `subscriptionLock` uses it too
   (`Subscription.deadline` comes only from a live cell's args, in
   `verifySubscription`).
3. **`DeadlineCapable`** is a frozen object registered in a module-private
   `WeakSet`. A forged object is refused. `markDeadlineCapable` is exported
   from `src/lock.ts` for `deployment.ts` but not from the package index.
4. **Timestamp rounding.** `absoluteTimestampSince` rounds up to the next
   second, so the deadline is never before the time given.
5. **`closeSession`** needed no new code beyond rebuilding the lock with the
   binding's deadline. It already runs through `rebuildOnDeadInputs`: a sweep
   killed by a return is rebuilt, finds no session cells, and returns the key
   cell. `test/deadline-library.test.ts` ("closeSession racing a deadline
   return") covers this race on a mocked node: the sweep is refused `Dead`,
   the rebuild sends only the key return.
6. **`recoverSessions`**: a session sweep refused `Dead` for one of the
   session's own cells, under deadline args, is checked against the node and
   the indexer. Each cell gone must have been spent by a committed transaction
   (from the session lock's history, newest first, at most 256 entries) whose
   one output is under the owner's lock. Then, if every cell is gone, the
   session counts in the new `RecoverResult.returned`, not in `failed`; if some
   are left, they are swept once. Anything else (`Unknown`, a key spend, a
   spend not indexed yet) fails the session, as before this branch.
   Legacy-length sessions take exactly the old path.
7. **`sweepable`** keeps deadline lengths only for a deployment whose code hash
   is on `DEADLINE_CAPABLE_BINARIES` (and not `type`). The design's table says
   "deadline lengths included". Under any other binary, a planted 88-byte cell
   with the owner's prefix would make the owner's sweep fail with error 10, so
   they stay excluded there.
8. **Session status.** The design asks that session status report the on-chain
   deadline, or "return path disabled". The kit has no session-status function
   to extend. What exists: `OnChainBinding.deadline`, `decodeSessionArgs(...)
   .deadline.wellFormed`, `deadlineOf` and `deadlineState` (reached or not,
   against the chain's clock). The demo UI was not changed.
9. **Subscription history.** `subscriptionStatus` sets `returned: true` when a
   spend after the last charge had only inputs under the subscription's lock.
   Access ends as it does after a cancel (`ownerAfter` was already true for
   such a spend). `verifySubscription` reports `deadline` (`endsAt`, or
   `disabled`).
10. **Deployment** (as built, before the 8 Dec deploy; since then
    `TESTNET_DEPLOYMENT` is `0x9007…` and `0xab41…` the newest legacy entry).
    `TESTNET_DEPLOYMENT` was still `0xab41…` and
    `TESTNET_LEGACY_DEPLOYMENTS` unchanged. The code paths for a new
    deployment are there (allowlist, `assertDeadlineCapable`, legacy handling
    by code hash). The record itself is a marked TODO next to
    `DEADLINE_CAPABLE_BINARIES`. Until then `openSession({ deadline })` is
    refused under the testnet deployment, and every call without a deadline
    behaves as in 2.6.0.

## Open decisions: what the code does for now

Each is the design's proposal, or the smallest choice that keeps the decision
open. **Settled 9 Dec 2026 for 2.7.0: all eight stay as in the code.** In
particular 1 stays a constant (it is compiled into the deployed 0x9007 binary;
a per-session field would need a new binary and a redeploy, for a cap that is
already 20 times the fee a return paid at the node's suggested rate), and 5
stays "not offered" (subscriptions already end by cancellation or by running
out of charges; a deadline can be added later without a new binary, since the
120/168-byte lengths already parse).

| # | Decision | In the code |
|---|---|---|
| 1 | Fee cap: constant or per-session field; size-based bound | constant `REVOKE_FEE_CAP = 100_000`, no size bound |
| 2 | Epoch metric | refused (malformed: return path disabled) |
| 3 | Batching sessions | none: R1, one session per return |
| 4 | `openSession` default | off unless `deadline` is given |
| 5 | Deadline in `openSubscription` | **not offered** in 2.7.0; **offered since 2.8.0** (decided 17 Dec 2026: `{ at }` or `{ block }`, `periodBlocks` at least 24). Reading paths (`verifySubscription`, payment check, `subscriptionLock`, status) accept 120/168-byte subscriptions, as the design's decoder table asks, but only under a deployment whose binary parses them (`deadlineLengthsParse`) |
| 6 | Who runs a keeper for the demo | only `examples/keeper.ts`; the demo is unchanged |
| 7 | Minimum `minInterval` with a deadline | 24 (`DEADLINE_MIN_INTERVAL`) |
| 8 | `hash_type: "type"` deployments | refused for deadlines |

## Tests

- `test/deadline-revoke.test.ts` (CKB-VM, new binary): every rule and error
  code, every attack of the review that a transaction can express (A1-A8,
  A11-A13, A15-A16, A18-A20, A24, A28 by name), the malformed-deadline vectors
  of the design's test plan, lengths 81/87/89/119/121/135/137/167/169, legacy
  lengths with no owner and no key, the deployed binary refusing deadline
  lengths in owner mode (T19), and cycle figures. A9, A10, A14, A17, A21-A23,
  A25-A27 concern consensus, the pool, keepers or the library. They are covered
  by library tests, by the differential run (A25), or left for the testnet
  checks.
- `test/session-lock.test.ts`: the whole existing suite (144 cases) now runs
  five times: on the deployed binary, on the new binary with legacy args, on the
  new binary with a zero and an epoch deadline appended (return mode disabled,
  every expectation unchanged), and with a well-formed block deadline appended
  (expected 11 becomes 21 or 22, since return mode runs; nothing else changes).
- `test/deadline-fuzz.test.ts`: old/new differential on legacy lengths (600
  random transactions, 300 random args; same code from both binaries for every
  group), the new binary against the model with return mode (1,500 random
  transactions with deadlines, 800 near-valid returns with one perturbation,
  500 random args over all lengths), and invariants checked from accepted
  return transactions. The model's return mode was written from the design's
  R1-R5, but by the same agent that wrote the contract, so it is not an
  independent oracle. Two deliberate mutations of the model were caught.
- `test/deadline-library.test.ts`: decoder, well-formedness vectors, since
  builders, the allowlist cases the design lists (today's deployment, each
  legacy one, an unknown data2 binary, `type`, a direct `sessionLockArgs`
  call), `openSession` refusals and success, `planReturns`, sweeping deadline
  lengths, the recovery race, and `revokeExpired` / `findExpiredSessions` on
  the fuzz harness's fake chain, with every return sent run through the new
  binary in CKB-VM.
- `test/property-groups.test.ts` was **not** extended as the design's test
  plan proposes. The mixed-group property is covered by the deadline fuzz
  (sibling sessions, foreign inputs, key and owner present) and by the explicit
  A1 cases. Adding return-mode groups there remains possible.

## After the code review (8 Dec)

The independent review (8 Dec, kept outside the repository) rebuilt the contract (same `0x9007…`) and found no contract issue. Library
fixes, each with tests that failed before the fix:

- **L1** `recoverSessions` counted a session as `returned` whenever its cells
  were dead or unknown. Now it needs `Dead` for one of its own cells plus the
  spending transaction found with one output to the owner (point 6 above).
- **L2** `verifySubscription`, `subscriptionStatus` and the payment check
  accepted 120/168-byte args under any deployment. They now apply the
  allowlist rule `findOwnedSessionCells` uses, shared as
  `deadlineLengthsParse` (`src/deployment.ts`): under any other binary the
  cell is frozen and reported `ok: false`, and the payment check does not
  count it.
- **L3** `findExpiredSessions` without `ownerLock` stopped after 1000 cells.
  It now pages with the indexer cursor to the end (`limit` per request, 1 to
  10 000), filters to well-formed deadline args before any other lookup, and
  lists nothing under a non-capable binary. `findExpiredSessionsPage` gives one
  page and the next cursor. The planted-cell limitation (cost, not blindness)
  is in docs/API.md.

Info findings, fixed after the deploy (library, tests and CI only; the
contract source and the deployed `0x9007…` are unchanged):

- **I1** `DeadlineCapable` kept the caller's deployment object, so a caller that
  changed it after `assertDeadlineCapable` passed the `sessionLockScript`
  check against another deployment. `assertDeadlineCapable` now copies the
  deployment first (`frozenDeployment`, `src/lock.ts`: hex code hash, hash type,
  out point, dep type, every level frozen), checks that copy (a change during
  the cell-dep lookup changes nothing either) and the `DeadlineCapable` keeps
  it. Tests change every field of the caller's object afterwards, and the code
  hash during the lookup.
- **I3** `{ block }` deadlines are now compared with `expiresAt`, as `{ at }`
  is. Decision: refuse, with no opt-in. A block number has no time of its own,
  so the check assumes the fastest block rate the chain aims for:
  `DEADLINE_FASTEST_BLOCK_SECONDS` = 8 (`MIN_BLOCK_INTERVAL` in
  ckb-chain-spec's consensus.rs, the 4-hour epoch target over at most 1800
  blocks). The block must be at least `ceil((expiresAt - now) / 8)` above the
  tip `openSession` reads, so even blocks at 8 s cannot reach it while the
  browser still uses the session. Reasons: the design already says a deadline
  before `expiresAt` "would let anyone end the session while the browser still
  uses it" (the `{ at }` rule), and an opt-in would be a way to choose that
  failure; average blocks are slower than 8 s, so a block deadline that passes
  usually lands after `expiresAt`, not before. What it does not cover: a sudden
  rise in hash rate before the next epoch adjustment can still bring the block
  earlier. That costs liveness only (the funds return to the owner), the same
  class as the finding. An app that thinks in blocks (subscriptions) sets
  `expiresAt` to match, or uses `"expiresAt"`.
- **I4** CI now builds the binary it tests. The `session-lock` job (Linux)
  cleans the lock's own artifacts before `cargo build` (`cargo clean -p
  session-lock`; dependencies stay cached), prints the build's hash, and runs
  `test/session-lock.test.ts`, `test/deadline-revoke.test.ts`,
  `test/deadline-fuzz.test.ts`, `test/deadline-library.test.ts` and the four
  `test/property-*.test.ts` files against it with `REQUIRE_LOCK_TESTS`. A
  Linux build is not byte-identical to the deployed Windows gnu build, so the
  job sets `HOST_LOCK_BUILD=1`: the tests run the build under a stand-in
  deployment with its own code hash (`newBinaryDeployment`,
  `test/fixtures/lock-binaries.ts`; listed in `deadline-library`'s mocked
  allowlist only), skip "the new binary is on `DEADLINE_CAPABLE_BINARIES`" and
  instead check that the host build's hash is *not* claimed. Whether the source
  is the deployed code stays the `lock-hash` job's check (Windows, rustc 1.99.0
  gnu, fresh build, against deployment/testnet.json). Without `HOST_LOCK_BUILD`
  (the maintainer's machine) a build that is not `0x9007…` still fails, as
  before. Checked locally with a stand-in for a Linux build (the same source
  built with rustc 1.95.0, data hash `0x5b9d0d31…`) as the only binary at the
  standard path: 831 passed, 148 skipped (the 2.6.0-binary cases) in those
  eight files; without `HOST_LOCK_BUILD` the same layout fails, as intended.
  Not run in GitHub Actions yet (branch not pushed).

Not changed: I2 (the contract's timestamp bound): it would change the binary
hash, and `0x9007…` is deployed. For the next contract change.

## Needs a human decision

Status of this list on 17 Dec 2026: 1 done on 8 Dec (deployed, testnet checks
run, see below), released in 2.7.0 on 9 Dec; 3 settled on 9 Dec (5 revisited on
17 Dec, above); 4 done on 8 Dec (the independent code review, "After the code
review"). 2 is as written on 8 Dec and was not re-checked here.

1. **Deploying the new binary** (an outward action): with the maintainer's OK,
   deploy `0x9007…` to testnet. Then set `TESTNET_DEPLOYMENT` to it, move
   `0xab41…` into `TESTNET_LEGACY_DEPLOYMENTS`, update
   `deployment/testnet.json`, and run the design's testnet checks (immature
   return refused, accepted once `median_time >= D`, return racing an owner
   close and a key spend with RBF, and the RBF increment measured).
2. **CI on this branch.** The `lock-hash` job (windows-latest, rustc 1.99.0
   gnu) rebuilds the current source and compares it with
   `deployment/testnet.json`, which records `0x9007…` since the 8 Dec deploy,
   so it should pass now (not yet run in CI: the branch is not pushed). The
   `session-lock` job now runs the deadline, fuzz and property files too, on a
   fresh Linux build (I4 above). Both need a first run in GitHub Actions.
3. ~~The open decisions above~~: settled 9 Dec, as in the code.
4. **An adversarial review of this code** (design "Plan", step 4) before any deploy.

## Testnet run (8 Dec 2026, `npm run smoke:deadline`)

Log: [docs/evidence/2026-12-08-smoke-deadline.log](../evidence/2026-12-08-smoke-deadline.log).
Node testnet.ckb.dev 0.210.0, min_fee_rate 1000, min_rbf_rate 1500.

- Before `median_time >= D` the node refused the return as `Immature(Inputs[0])`;
  the same transaction (0x33090cd7…b278) committed once the median passed D.
  One output to the owner, fee 262 shannons (cap 100,000), 13,598 cycles.
- Return racing an owner close, sent 0.25 s apart: the owner close committed,
  the return did not. Either outcome sends the funds to the owner.
- Return pending, then a key spend of the same cell: refused at the same fee
  rate, refused at 1,356 shannons, accepted at 1,357 (the return paid 262; the
  increment 1,095 = min_rbf_rate × 730 bytes / 1000). The key spend committed
  (100 CKB = `max_per_tx` to another key), and the keeper's rebuild on the next
  tip returned the change (150 CKB) to the owner. This is threat T6 behaving as
  the design bounds it: one `max_per_tx` lost to a leaked key after D, the rest
  returned.
- Cycles: return 13,598; session opens 1.63–1.65 M (whole transaction,
  mostly the funder's secp256k1).

Item 1 under "Needs a human decision" was therefore done on testnet on 8 Dec
except the release (2.7.0, 9 Dec); items 2 and 3 remained that day.


### Cycles on testnet, replayed with ckb-cycle-tools 1.7.1

`ckb-cycles` replayed five of the run's transactions per script group; every
total equals the node's.

| transaction | lock mode | session lock | whole tx (= node) |
|---|---|---:|---:|
| return A 0x33090cd7… | return | 13,598 | 13,598 |
| keeper rebuild C 0x025005c4… | return | 13,598 | 13,598 |
| key spend (RBF) 0x486daffb… | session | 17,348 | 1,646,175 |
| owner sweep B 0xaae3348e… | owner | 7,936 | 1,659,632 |
| open A 0xfadc5a16… | (output only, does not run) | - | 1,628,758 |

They agree with the CKB-VM figures above once the settings match: the key
spend is 16,243 for 88-byte args with `min_interval` 0; these sessions use 24,
and the rate-limit since loop costs 1,094 more. The return is 13,592 with a
block deadline; a timestamp deadline adds 6. In return mode, `return_mode`
itself is about 63% of the profiled cycles; in session mode reading lock
hashes is the largest part (about 34%).

### Keeper run on testnet (8 Dec 2026, `npm run smoke:keeper`)

Log: [docs/evidence/2026-12-08-smoke-keeper.log](../evidence/2026-12-08-smoke-keeper.log).
`examples/keeper.ts`'s `keepOnce`, with no owner filter (it pages the whole
deployment), sent nothing before D and returned both test sessions on the
first tip it checked after D (block 23,321,380, 135 s after D by the wall
clock): 0x638008d5…e232 and 0xd4e03e79…5226, one owner output each,
13,598 cycles. Fee 5,240 shannons per return: `revokeExpired` takes the node's
`getFeeRate()` (about 20,000 shannons/KB on testnet that day) when no
`feeRate` is given, against 262 at the minimum rate in smoke:deadline. Both are
far under REVOKE_FEE_CAP (100,000). The keeper example now defaults to
`TESTNET_DEPLOYMENT`.
