# Design: deadline revoke (anyone can return an expired session to its owner)

Status: **design, not built (17 Nov 2026).** The session lock holds funds and its
deployed code is immutable, so this follows the path tokens and subscriptions
took: design, review, code, adversarial review of the code. Nothing in
`contracts/` changes until this document is reviewed. The self-review is in
[deadline-revoke-review.md](deadline-revoke-review.md). Revised the same day
after an independent review; what it found and what changed is under "Review
history" at the end.

Update, 8 Dec 2026: implemented on branch `w11/deadline-revoke`, not deployed
and not yet reviewed as code. What was built, the deviations and the choices
taken on the open decisions are in
[deadline-revoke-impl-notes.md](deadline-revoke-impl-notes.md).

Update, 17 Dec 2026: reviewed as code and deployed on testnet on 8 Dec
(`0x900767d9…45652b`, 9,448 bytes, tx `0x33675bda…5360`), released for
sessions in 2.7.0 (9 Dec) and for subscriptions in 2.8.0 (17 Dec). Every open
decision is settled: 1-4 and 6-8 on 9 Dec as the code had them, 5 on 17 Dec
(subscriptions take a deadline). Below, the design is kept as written on
17 Nov: "today's" or "the current" binary there means `0xab41…`, testnet's
deployment from 14 Oct to 8 Dec and now legacy.

Proposed on CKBuilder-projects #51 (17 Nov 2026). Sources checked for this
document: RFC 0017 (Transaction Since Precondition, `rfcs/0017-tx-valid-since`,
read 17 Nov 2026), the CKB node's `SinceVerifier` and header verifier
(nervosnetwork/ckb `develop`, `verification/src/transaction_verifier.rs`,
`verification/src/header_verifier.rs`, `spec/src/consensus.rs`), and the lock
source in `contracts/session-lock/src/main.rs` at 8157a64.

## Problem

A session has two kinds of expiry today, and only one of them is real:

- `expiresAt` is checked in the browser (`checkRequest`, `isActive`). It revokes
  nothing on chain: after it, the key still satisfies the lock.
- On chain, only an owner transaction revokes (`closeSession`,
  `recoverSessions`). The owner has to come back, online, with a wallet.

So a session whose owner forgets it, or whose device is gone, stays spendable by
its key until the balance is empty. The lock's own comment says why it cannot
simply refuse spends after a time: "A CKB script can prove time has passed
(`since` is a lower bound) but never that it has not."

That limit still holds, and this design does not break it. What it adds is the
other direction: **after a deadline written in the args, anyone may send the
session's cells back to the owner's lock**, without the owner's signature and
without the key. A keeper (the app's server, a cron job, the owner's other
device, a stranger) can then end every expired session. The key's own authority
is not cut off by time; it is cut off when the return transaction commits.

Goal, stated as what the network guarantees for a session opened with a deadline
`D`:

1. Before `D`, nothing changes: owner mode and session mode exactly as today, and
   the new path is refused by consensus.
2. From `D` on, anyone can submit a transaction that spends the session's cells
   and whose only output is one cell under the owner's lock holding everything
   except a fee of at most `REVOKE_FEE_CAP` shannons (and, in a token session,
   all the tokens).
3. No transaction on the new path can pay anyone but the owner, or cost the
   owner more than `REVOKE_FEE_CAP` per return.

Out of scope: an upper time bound on session spends (impossible, see above);
returning the key cell (it is under the key's own lock, not this one); batching
many sessions into one return transaction (see "Open decisions").

## The tool: an absolute `since` on the input

RFC 0017, "Summary" and "How to Specify the Since Precondition": every input has
a u64 `since`. Zero means no condition. Otherwise the top 8 bits are flags and
the low 56 bits a value:

- bit 63: `0` absolute, `1` relative;
- bits 61-62, the metric: `00` block number, `01` epoch number with fraction,
  `10` median timestamp of the previous 37 blocks, `11` invalid;
- bits 56-60: reserved, must be zero.

"How to Verify the Since Precondition", steps 1-3: for an absolute `since`, the
threshold is the value itself, and the input is mature only when the target
value (the block that will commit the transaction) is at least the threshold. A
node refuses an immature transaction (`Immature`) and one with bad flags
(`InvalidSince`) before any script runs. The lock never sees the clock; it sees
only the `since` field of its inputs, via `load_input_by_field(Since)`. So the
proof works in two halves:

- **consensus** guarantees: `now >= since.value` (in the since's metric);
- **the lock** checks: `since.value >= D` and the since is absolute, in the
  metric `D` names.

Together: `now >= D`. Each half is useless alone. In particular the lock must
check the flags, or a relative since (base = the cell's commitment block) would
pass a value comparison long before `D`.

Facts from the node source that the rules below depend on:

- **Timestamp values are seconds, header timestamps milliseconds.** The node
  multiplies a timestamp since by 1000 (`extract_metric`:
  `value.checked_mul(1000)`) and compares it with the median time in ms. A
  deadline written in ms lands ~1000 times further away: never revocable. A
  value above `u64::MAX / 1000` (still inside the 56-bit mask) makes
  `checked_mul` return `None`, and the node refuses every such since as
  `InvalidSince`: also never revocable. The library converts `Date` to seconds
  and refuses values above 2^35 (year ~3058); the lock treats them as a
  malformed deadline (see "Args").
- **Median time.** The target for the timestamp metric is the median of the 37
  headers before the target block (`MEDIAN_TIME_BLOCK_COUNT = 37`), so it trails
  the tip by about 18 blocks. A header may not be more than 15 s ahead of a
  node's clock (`ALLOWED_FUTURE_BLOCKTIME = 15 * 1000`) and must be later than
  the median: miners cannot push the median meaningfully ahead of real time.
  They can hold it back: a hash-power majority can keep each timestamp just
  above the median, so the median lags real time without limit and a timestamp
  deadline is delayed (never brought forward).
- **Epoch fractions are compared as rationals.** For metric `01` the node checks
  `is_well_formed_increment` (`I < L`, or `I = L = 0`) and compares
  `E + I/L` as a fraction. The raw 56-bit value is not ordered by time; see the
  epoch trap below.
- **Commit delay.** A transaction is proposed, then committed 2 to 10 blocks
  later (`TX_PROPOSAL_WINDOW = (2, 10)`, RFC 0020 two-step confirmation).

## On-chain rule

### Args: one field appended, new code hash

The lock tells its layouts apart by length (80, 112, 128, 160). A deadline adds
8 bytes at the very end, so the deadline layouts are 88, 120, 136 and 168 bytes.
All eight lengths are distinct; the old four keep their exact meaning.

| bytes (plain) | bytes (token) | field |
|---|---|---|
| 0..32 | 0..32 | owner_lock_hash |
| 32..64 | 32..64 | session_lock_hash |
| 64..72 | 64..72 | max_per_tx (u64 LE) |
| 72..80 | 72..80 | min_interval (u64 LE) |
| - | 80..112 | token_type_hash |
| - | 112..128 | max_per_tx_token (u128 LE) |
| 80..112 (opt.) | 128..160 (opt.) | recipient_lock_hash |
| last 8 | last 8 | **deadline (u64 LE, in `since` encoding)** |

`deadline` is stored as the exact `since` the return transaction must carry:
flags in the top byte, threshold in the low 56 bits. It is *well formed* when
it is absolute (bit 63 = 0), has a metric the lock accepts (block number or
timestamp), has reserved bits zero, has a non-zero value, and, for the
timestamp metric, has a value of at most 2^35 seconds. The last check is cheap
and keeps a deadline the node could never accept (ms written as seconds, or a
value that overflows the node's `* 1000`) from looking live: it counts as
malformed, so status reports say "return path disabled" instead of showing a
deadline that will never arrive.

A Script with 168-byte args is 221 bytes (53 + args), under the lock's 256-byte
buffer. A session cell occupies 8 CKB more: 129 CKB (161 with a recipient), a
token session 258 (290).

Why not a version byte: lengths already act as version tags, and the code
changes anyway. Why not put the deadline earlier: every offset of today's fields
would move, and the length dispatch would be harder to review.

**Must not brick owner mode.** `parse_args` runs before the owner-mode return
and today fails with error 10 on an unknown length. It must check the deadline
field's *length* only, never its content. A malformed deadline (relative flag,
metric `11` or epoch, reserved bits, zero, timestamp above 2^35) disables the
new path (error 11), and owner
and session mode work as if no deadline were set. Otherwise one bad byte at
opening would lock the funds for good.

Changing the lock changes its `data2` code hash. See "Legacy deployments".

**The other direction is not covered by this rule.** The new binary tolerates
any deadline content, but every binary *without* the return path (the current
`0xab41…`, the legacy `0x1cb7…` and older, and any self-deploy of today's
code on mainnet) returns error 10 for 88/120/136/168-byte args before its
owner-mode check (`main.rs:150-157`, called at `main.rs:284`). A cell created
with a deadline length under such a binary can never be spent by anyone: the
13 Oct incident again (`test/r2-network.test.ts:66-70`). The lock cannot
prevent that; the library must, by never writing a deadline length for a
binary it has not positively identified. See "Deadline-capable binaries".

### Mode selection

Today: owner input present → accept; else key input present → session rules;
else error 11. New:

```
if any input is locked by owner_lock_hash      -> owner mode: accept (unchanged)
else if any input is locked by session_lock_hash -> session mode, rules 1-7 (unchanged)
else if args carry a well-formed deadline        -> return mode, rules R1-R5
else                                             -> 11 NotAuthorized (unchanged)
```

Owner mode keeps priority, so nothing on the new path can stop an owner sweep.
Session mode is untouched: no rule of it reads the deadline, and every existing
session-lock CKB-VM test passes unchanged. (The args fuzz model does change:
it encodes "any length but 80/112/128/160 gives 10", which the new binary no
longer does; see "Test plan".) Return mode can never run with the key present
(R1 refuses any foreign input, and the key cell is foreign).

### Return mode rules

**R1. Only this group's inputs.** Every input of the transaction is in this
script group: the count of `Source::Input` equals the count of
`Source::GroupInput`. Otherwise error **22** (`ReturnForeignInput`).

This one rule closes three problems at once:

- *Double counting across groups.* Two sessions of the same owner, A and B,
  would each see the same owner output and each count it as their own return;
  the attacker keeps the other half. With R1, A's group refuses B's inputs and
  vice versa. "Summed over the script group" is not enough on its own: it stops
  two cells of one group sharing an output, not two groups.
- *Value from elsewhere.* No fee payer and no stranger's cell can be in the
  transaction, so the outputs can only hold this session's value, and the fee is
  exactly `inputs - outputs` of this group.
- *The key cannot use this path.* The key cell is a foreign input.

**R2. Deadline proof.** For every input of the group, with `s` its since and
`D` the deadline from args:

- `s >> 56 == D >> 56`: same eight flag bits, so absolute, same metric, reserved
  zero (D's flags were validated at mode selection);
- block number (`00`) or timestamp (`10`): `s & VALUE_MASK >= D & VALUE_MASK`;
- epoch (`01`), if accepted at all (see "Time source"): `s` is well formed
  (`I < L`, or `I = L = 0`, then read as `0/1`), and
  `(E_s * L_s + I_s) * L_d >= (E_d * L_d + I_d) * L_s` in u128.

Any failure, including `s = 0`, is error **21** (`DeadlineNotReached`).

**The epoch trap.** The epoch value packs `E` in bits 0-23, `I` in 24-39 and
`L` in 40-55 (RFC 0017, the E/I/L table). Compared as one integer, `L`
dominates. Take `D` = epoch 1000 (`E=1000, I=0, L=1`, raw `1000 + 2^40`). An
attacker sets `s` = `E=0, I=0, L=65535`: raw value `65535 * 2^40`, far above
`D`, so a raw comparison passes; consensus reads it as epoch 0 + 0/65535, which
is mature from genesis. The cell returns at once, years early. The same holds
for `I`. Decode, check well-formedness, compare fractions.

**R3. One output, to the owner.** The transaction has exactly one output, its
lock hash is `owner_lock_hash`, and:

- plain session: no type script, empty data;
- token session: either no type and empty data (only if the group's token
  total is 0, which includes token-typed cells holding amount 0: xUDT accepts
  0 out against 0 in), or type hash `token_type_hash` with exactly 16 bytes of
  data whose u128 LE amount is at least the group's token total.

Otherwise error **23** (`ReturnBadOutput`). One output stops a keeper from
splitting the owner's money into many minimum-size cells; untyped, empty-data
stops it from attaching a type that could freeze the owner's cell (the reason
error 18 exists). xUDT itself enforces outputs ≤ inputs per token, so "at least"
means "exactly": no tokens can be burnt on this path. That relies on xUDT's
non-owner mode, which is the only one reachable here: xUDT owner mode needs
an input under the issuer's lock, R1 bars it, and minting would only give the
owner more. The lock does not require a *plain* xUDT; with an extension xUDT
the extension may refuse a return that carries no witness for it. That costs
liveness only (the owner can still sweep), see "Liveness".

**R4. Group inputs carry no foreign type.** Plain session: no group input has a
type (error **18**). Token session: none or `token_type_hash` (18), and a token
input has at least 16 data bytes (error **19**). Token sum with checked u128
(error **15**). This is rule 5/T1 applied to the inputs of the new path; a cell
someone planted with another type is simply left out of the return by the
keeper, and the owner sweeps it.

**R5. Capped fee.** With `S` the group's input capacity (checked sum, error 15)
and `O` the output's capacity: `S - O <= REVOKE_FEE_CAP`. Otherwise error **24**
(`ReturnFeeExceeded`). `O > S` cannot happen (consensus: outputs ≤ inputs, and
R1 says all inputs are this group's).

Proposed `REVOKE_FEE_CAP = 100_000` shannons (0.001 CKB), a constant in the
code. A return with one input and one output is about 300 to 400 bytes
serialized; with 20 inputs about 1.3 KB. At the default minimum fee rate of
1,000 shannons/KB that is under 2,000 shannons, so the cap leaves 50x headroom
for fee spikes. **In practice the owner pays the full cap:** whoever builds the
return (any keeper, any miner) may set the fee to exactly `REVOKE_FEE_CAP`, so
plan on 0.001 CKB per return transaction, not ~2,000 shannons. And it is per
return transaction, not per session: a griefer can split a k-cell set into k
returns and cost the owner k × cap (bounded by the cells under the lock; see
T7). (Constant vs a field in args, and an optional size-based bound, are open
decisions: the lock could read the transaction length and cap the fee at
length × a rate constant, with `REVOKE_FEE_CAP` as the ceiling.)

### Error codes

| code | name | where |
|---|---|---|
| 10 | BadArgs | unchanged; length only, now 8 lengths |
| 11 | NotAuthorized | unchanged, also: no owner, no key, and no well-formed deadline |
| 12-14, 16, 17, 20 | session rules | unchanged, never raised in return mode |
| 15 | CapacityOverflow | reused in R4, R5 |
| 18 | TypedCell | reused in R4 |
| 19 | TokenData | reused in R4 |
| **21** | DeadlineNotReached | R2 |
| **22** | ReturnForeignInput | R1 |
| **23** | ReturnBadOutput | R3 |
| **24** | ReturnFeeExceeded | R5 |

All reads of return mode happen after the owner-mode return, as all session
reads do today, so planted junk can never make an owner sweep fail.

### Sketch

```rust
const REVOKE_FEE_CAP: u64 = 100_000;

// in run(), after the owner and key scan:
if owner_present { return Ok(()); }
if !session_present {
    let d = args.deadline.filter(|d| deadline_well_formed(*d)).ok_or(Error::NotAuthorized)?;
    return return_mode(&args, d);
}
// session mode, unchanged

fn return_mode(args: &Args, d: u64) -> Result<(), Error> {
    if count(Source::Input)? != count(Source::GroupInput)? { return Err(ReturnForeignInput); } // R1
    each(|i| since(i, Source::GroupInput), |_, s| reached(s, d))?;                               // R2
    // R4 types and token sum over GroupInput, R5 capacity sum S
    // R3: output 0 exists, output 1 does not; lock hash, type, data, token amount
    // R5: S - capacity(0, Output) <= REVOKE_FEE_CAP
}
```

## Interaction with existing rules

- **Owner mode** unchanged and first. An owner sweep at any time, before or after
  `D`, works as today.
- **Session mode** unchanged, before and after `D`. After `D`, the key can still
  spend within its scope until a return commits. That is the exposure window
  (threat model, T6).
- **Rate limit (14).** Session mode needs a *relative* block since on every
  input; return mode an *absolute* one. One input carries one since, so a given
  input can only ever be read under one of them. Return mode does not require
  the cell to have aged: a return can follow a key spend in the next block.
- **No splitting (16).** Not needed in return mode: there is exactly one output,
  and it leaves the lock.
- **Recipient (13), key cell (17).** Not applicable: the only output is the
  owner's, and the key cell cannot be an input.
- **Subscriptions** use the same lock (owner = subscriber, key = charger). A
  deadline gives a subscription that ends on its own: after `D`, anyone returns
  the remaining budget to the subscriber. `openSubscription` offers it
  (decided 17 Dec 2026, open decision 5): its `deadline` option takes
  `{ at }` or `{ block }`, with the same checks as `openSession` and
  `periodBlocks` as the rate limit (at least `DEADLINE_MIN_INTERVAL`); a
  subscription has no `expiresAt`. The lock needs nothing more.

## Legacy deployments and migration

- The new code gets a new `data2` code hash. The current testnet code
  (`0xab419466…4c08ce`) moves to `TESTNET_LEGACY_DEPLOYMENTS`, as the 8 Oct and
  13 Oct versions did. Sessions under it keep its rules, with no return path,
  until swept; `spendInSession`, `closeSession` and `recoverSessions` keep
  accepting it.
- The new code, given 80/112/128/160-byte args, must behave exactly as the old
  one. Evidence required: the existing CKB-VM suite runs unchanged against the
  new binary, and a differential run (the property fuzz) compares old and new
  binaries on legacy lengths: same accept/refuse, same error code.
- An open session cannot gain a deadline in place (the args are the lock). To
  move, the owner closes and reopens; nothing is migrated automatically.
- `openSession` refuses legacy deployments already, so after the deploy every
  new session uses the new code, with or without a deadline. That denylist is
  *not* what protects deadline sessions; the allowlist below is.
- No mainnet deployment exists; a mainnet caller deploys the new binary
  (`npm run check:lock-hash` pins it).
- Deploying is an outward action: new testnet deploy only with Tung's OK.

### Deadline-capable binaries (allowlist)

Rule: **the library produces deadline-length args (88/120/136/168 bytes) only
for a deployment whose code is, by data hash, on `DEADLINE_CAPABLE_BINARIES`.**
Everything else gets no deadline, and a call that asks for one throws before
anything is built or sent.

```ts
// src/lock.ts: blake2b-256 (ckb personalization) of each binary that has the
// return path. Content-addressed, so the same values hold on every network.
export const DEADLINE_CAPABLE_BINARIES: readonly ccc.Hex[] = [/* new binary's data hash */];

// src/deployment.ts
export async function assertDeadlineCapable(client, deployment): Promise<DeadlineCapable>;
```

`assertDeadlineCapable`:

1. `hashType` must be `data1` or `data2`, so `codeHash` *is* the binary's data
   hash; it must be on `DEADLINE_CAPABLE_BINARIES`.
2. `checkCode` (already in `deployment.ts`) confirms the cell dep is live and
   holds data hashing to `codeHash`, as it does today. This check runs
   uncached for deadline builds (one RPC call per open is cheap next to the
   cost of a frozen cell).
3. `hashType: "type"` is **refused for deadline args in v1.** Under `type` the
   code that runs is whatever cell carries that type script when the
   transaction is verified. Re-reading the current code cell at build time and
   hashing its data would catch a type-id deployment that holds an old binary
   *today*, but not an upgrade between build and commit, nor one after the
   cell exists: an upgrade to a pre-deadline binary freezes every deadline cell
   for good. So re-verification narrows the window but cannot close it.
   (Allowing `type` with an uncached re-read at every build is listed as an
   open decision; the design does not recommend it.)
4. Returns an opaque `DeadlineCapable` value (a branded object holding the
   checked deployment).

Where it is enforced:

- `openSession` and `openSubscription` call `assertDeadlineCapable` whenever a
  deadline is requested, for plain and token sessions and subscriptions alike,
  and pass the result down to the args builder.
- `sessionLockArgs` / `sessionLockScript` are synchronous and see no client,
  so they cannot check anything. They accept `deadline` only together with a
  `DeadlineCapable` for the same deployment, and throw on a bare `deadline`.
  This closes the direct-caller hole (an app calling the exported builder and
  funding the cell itself).
- Paths that spend existing cells (`fundInSession`, `spendInSession`, closes,
  charges) write change under the lock the cell already has and create no new
  deadline args; they need no check.

Why the existing guard in `deployment.ts:40-47` is not enough: it is a
**denylist** of known testnet legacy code hashes, and it fails open. It passes:

- any binary it does not list: a caller's own build of an earlier commit, a
  fork, or a rebuild with different compiler output (a different data hash),
  all of which return 10 on deadline lengths;
- today's binary (`0xab41…`) until the day it is moved into
  `TESTNET_LEGACY_DEPLOYMENTS`, and on mainnet, where a self-deploy of today's
  binary has the same data hash but no entry was ever meant for it;
- every `hash_type: "type"` deployment: `checkCode` compares the dep cell's
  *type* hash, so the binary's content is never looked at, and a passing check
  is cached for the life of the process (`verified` map), so an upgrade after
  the first check goes unseen;
- direct callers of `sessionLockArgs`, who never reach the guard at all.

An allowlist fails closed: a binary nobody has vouched for gets no deadline.

Tests (library, in the style of `test/r2-network.test.ts`, which records every
transaction a mock client would send):

- deadline + `TESTNET_DEPLOYMENT` of today (`0xab41…`) and each legacy entry:
  `openSession`, token `openSession` and `openSubscription` throw and **nothing
  is sent**;
- deadline + a `data2` deployment with an unknown code hash whose dep is live
  and holds matching code: throws, nothing sent;
- deadline + a `type` deployment whose code cell holds the old binary, and one
  holding the new binary: both throw in v1, nothing sent;
- `sessionLockArgs({ deadline })` without a `DeadlineCapable`: throws;
- the same calls without a deadline behave exactly as today (no new refusals
  for 80/112/128/160 layouts).

## Library API sketch

```ts
// Args
sessionLockArgs({ ...params, deadline?: { since: bigint; capable: DeadlineCapable } })
                                                           // raw since encoding, appended; throws on a
                                                           // deadline without a DeadlineCapable
decodeSessionArgs(args: ccc.BytesLike): SessionArgs | undefined  // all eight lengths, see below
absoluteTimestampSince(at: Date): bigint                   // seconds, metric 10; refuses values > 2^35
absoluteBlockSince(block: bigint): bigint                  // metric 00
assertDeadlineCapable(client, deployment): Promise<DeadlineCapable>  // allowlist, see above

// Opening
openSession(owner, session, deployment, {
  ...opts,
  deadline?: "expiresAt" | { at: Date } | { block: bigint },
})
// "expiresAt" writes session.expiresAt (seconds) as a timestamp deadline.
// Refuses: a missing, invalid or zero expiresAt (never writes 0, which the
// lock would read as "no return path"); a deadline in the past; a timestamp
// deadline before expiresAt or above 2^35; a deadline with minInterval < 24
// (T6); and any deadline unless assertDeadlineCapable passes.

// Anyone, no signer: returns the session's cells to its owner.
revokeExpired(client: ccc.Client, deployment, target: {
  lock: ccc.Script;          // the session lock (args carry the deadline)
  ownerLock: ccc.Script;     // the owner lock whose hash is in args
}, { feeRate?, beforeSend? }) → { txHash, returned, returnedTokens?, fee } | { notYet: { deadline, now } } | { nothingFound: true }

// Discovery for keepers
findExpiredSessions(client, deployment, { ownerLock? }) → { lock, ownerLock?, cells, deadline }[]
```

How `revokeExpired` builds the transaction:

1. Collect live cells under `lock` (exact search). Keep untyped cells (plain
   session) or untyped plus token-typed with ≥ 16 data bytes (token session);
   skip planted cells of any other type. Cap the input count (as
   `MAX_SUBSCRIPTION_CELLS` does) so the fee stays under the cap. Split the
   cells into returns as T6 says: cells that stay young for the key until the
   return can commit go together in one return, sent first; every cell that is
   already mature for the key, or will be within the window, gets a return of
   its own, so a key spend of it kills only that return.
2. Check the deadline against the chain first: the tip number + 1 for a block
   deadline, `get_blockchain_info.median_time` (ms) for a timestamp one. If not
   reached, return `notYet`, send nothing (the node would refuse it as
   `Immature` anyway).
3. Inputs: those cells, each with `since = deadline` exactly. Output: one cell,
   lock `ownerLock`, capacity `sum - fee`, plus the token type and amount for a
   token session. Cell deps: the session lock, plus xUDT for tokens. No
   witnesses needed beyond what the node requires.
4. Fee from the fee rate, refused locally above `REVOKE_FEE_CAP`. Check that
   the owner cell fits: if the owner lock's occupied capacity is above
   `sum - fee` (very large owner-lock args against a small cell), the return
   is impossible by consensus; skip it and report that only the owner can
   sweep.
5. Send through the client; no signature anywhere.

**The keeper needs the owner's lock script, not just its hash.** Args carry
`owner_lock_hash`; the output needs the full script. The owner's app knows it.
A generic keeper finds it in the transaction that created the cell (the owner
funded it, so one of its inputs is under the owner lock: hash it and compare),
and for cells planted by others reuses the script found for another cell of the
same lock. If no preimage is found, the keeper skips the session.

**Keeper example** (`examples/keeper.ts`, proposed):

```ts
for await (const tip of newTips(client)) {      // follow each new block, do not poll on a timer
  for (const s of await findExpiredSessions(client, deployment, { ownerLock })) {
    const r = await revokeExpired(client, deployment, { lock: s.lock, ownerLock });
    if ("txHash" in r) log(`returned ${r.returned} shannons to owner in ${r.txHash}`);
  }
}
```

The keeper acts on every new tip, not every 60 s: a 60 s poll is 6-8 blocks of
delay, which counts against the key's `min_interval` (T6). On each tip it also
checks its pending returns: one replaced (RBF) or with a dead input is rebuilt
at once from the live cells (`rebuildOnDeadInputs`), and the new return still
leads with the cells that are young for the key.

### Shared args decoder

Today every reader of session-lock args checks the length itself, and each
check knows only 80/112/128/160. Under the new binary these silently skip
deadline sessions: on chain the owner can still sweep, but the kit offers no
way to do it, which for a non-technical owner without a keeper is a freeze in
practice. One decoder replaces all of them:

```ts
// src/lock.ts
interface SessionArgs {
  ownerLockHash: ccc.Hex; sessionLockHash: ccc.Hex; maxPerTx: bigint; minInterval: bigint;
  token?: { typeHash: ccc.Hex; maxPerTx: bigint };
  recipientLockHash?: ccc.Hex;
  deadline?: { since: bigint; wellFormed: boolean };   // last 8 bytes when present
}
decodeSessionArgs(args): SessionArgs | undefined       // undefined for any other length
```

`wellFormed` mirrors the lock's `deadline_well_formed` exactly (same tests run
both), so status can say "return path disabled" for a malformed deadline.

Sites found by `grep -n "args.length" src/` and by searching for fixed
`args.slice(…)` offsets (at 8157a64):

| site | today | change |
|---|---|---|
| `onchain.ts:1674-1675` `sweepable` (used by `findOwnedSessionCells`, so by `recoverSessions` and the close paths) | false for any length but 80/112/128/160 | decode; plain layouts untyped only, token layouts as today; deadline lengths included |
| `onchain.ts:1680` `sweepable` token type hash at 80..112 | fixed offset | from the decoder |
| `onchain.ts:1579` doc comment of `findOwnedSessionCells` | names four lengths | name eight |
| `onchain.ts:223-224` `ownOrigin` | slices 0..32 and 32..64 with no length check | from the decoder; undefined → not own |
| `subscription.ts:910`, `:913` `verifySubscription` | refuses all but 160 / 112 | accept 168 / 120 as well; show the deadline as the end of access |
| `subscription.ts:920-936` `verifySubscription` field slices | fixed offsets | from the decoder |
| `subscription.ts:1029-1038` `paymentOf` (merchant payment check) | counts only 112 / 160 | count 120 / 168 too, or merchants refuse valid payments into deadline subscriptions |
| `lock.ts:6-10` layout doc comment | four lengths | eight |
| `test/fuzz/harness.ts:275-279` fuzz model's layout table | four lengths, else 10 | see "Test plan" |

The other `args.length` hits in `src/` (`onchain.ts:695-724`, `:993-994`) read
Omnilock, Nostr, secp256k1, multisig and xUDT args, not session-lock args.

Tests: the decoder on all eight lengths and on 0, 79, 81, 87, 89, 119, 121,
135, 137, 167, 169 (undefined); `recoverSessions` sweeps a cell of each new
length, plain and token, with and without recipient; `findOwnedSessionCells`
still drops malformed lengths; `verifySubscription` and `paymentOf` accept a
120- and a 168-byte subscription and refuse a mismatched token or payout.

Library changes around it:

- `closeSession` and `recoverSessions`: a return racing an owner sweep turns the
  sweep's inputs dead; handle it with `rebuildOnDeadInputs` (the owner already
  has the funds) and still return the key cell.
- `SESSION_LOCK_ERRORS` gains 21-24; `sessionLockErrorFrom` reads them.
- `DEADLINE_CAPABLE_BINARIES` and `assertDeadlineCapable` (above), wired into
  `openSession`, `openSubscription` and the args builders.
- `decodeSessionArgs` (above) replaces every length check in the table.
- Subscription history (`subscriptionStatus`, `chargeSubscription`) reads the
  lock's transactions to find the last charge. It already treats a spend with
  no charger input as the subscriber's (`lastCharge` sets `ownerAfter`, as for
  a cancel), which is the right meaning for a return; a return with more than
  32 inputs is counted as a charge by `isCharge`, which is conservative. What
  remains: label it "returned", and have `verifySubscription` report the
  deadline as the end of access.
- Session status reports the on-chain deadline next to `expiresAt`, or
  "return path disabled" when the deadline is malformed. For a timestamp
  deadline it says the return becomes possible once the chain's median time
  passes D, typically a few minutes after D (about 18 blocks), not at D. The
  README's "Enforced where" table gets a row: "deadline: anyone may return the
  funds to the owner after it, if someone does", with the T6 exposure formula.

## Time source: block number, timestamp or epoch

| metric | meaning to a user | precision | trap |
|---|---|---|---|
| block number | none directly; time depends on block rate | exact in blocks; wall-clock drift grows with distance | none in encoding |
| timestamp | matches `expiresAt` | median trails the tip by ~18 blocks, cannot run ahead of real time by more than ~15 s | seconds, not ms |
| epoch | none; an epoch is about 4 hours | coarse | raw value is not ordered (above) |

**Recommendation: timestamp, by default from `expiresAt`.** It is what users and
the browser already mean by expiry, and the median rule bounds miner skew: the
return cannot land before real time reaches `D`, and lands a few minutes after
it plus the commit delay. Block number stays available for apps that think in
blocks (subscriptions do). **Epoch is not accepted by the lock** (a deadline in
the epoch metric counts as malformed: error 11 on the return path, everything
else unaffected): it adds the decoding trap and buys nothing a timestamp does
not. The R2 epoch check above is the correct one if this is reversed.

## Threat model

| # | Who | Attack | Answer |
|---|---|---|---|
| T1 | anyone | return before `D` with a relative since | R2: flags must equal `D`'s, absolute |
| T2 | anyone | return before `D` with an epoch since whose raw value is large | epoch refused; if accepted, R2 compares fractions |
| T3 | anyone | since in ms metric confusion, or wrong metric | R2: metric must equal `D`'s; library writes seconds |
| T4 | anyone | pay part of the session elsewhere | R1 + R3: only group inputs, one output, owner lock |
| T5 | anyone | two sessions of one owner, one output claimed by both | R1 refuses foreign inputs, including other groups |
| T6 | leaked key | keep spending after `D` until a return commits: replace pending returns (RBF), veto batched returns, use the median lag | **not prevented, bounded.** Exposure per cell is `max_per_tx × (1 + ceil((L + K + 11) / min_interval))`; with the floor `min_interval ≥ 24` and a keeper that follows new tips, that is 3 × `max_per_tx` for a timestamp deadline and 2 × for a block deadline. Mechanics and the keeper strategy in "T6 in detail" below |
| T7 | keeper or miner | take a fee from the owner | R5: at most `REVOKE_FEE_CAP` per return *transaction*, and in practice exactly the cap (the builder sets it). A griefer can split a k-cell set into k returns, k × cap; k is bounded by the cells under the lock (one per open, rule 16 stops the key splitting, planted cells bring ≥ 129 CKB each). Small and bounded |
| T8 | anyone | give the owner's output a type that freezes it | R3: untyped (or exactly the token, 16 bytes) |
| T9 | anyone | split the owner's money into many cells | R3: exactly one output |
| T10 | anyone | burn a token session's tokens on the way back | R3: output amount ≥ group total; xUDT forbids more |
| T11 | anyone | front-run the owner's own close | owner gets the funds either way, minus ≤ the cap; library rebuilds on dead inputs |
| T12 | anyone | grief after `D` by returning a session the owner still uses | that is the deadline's meaning; to extend, close and reopen before `D` |
| T13 | anyone | planted cells under the session lock | plain ones are a gift to the owner; typed ones are skipped (R4 refuses them if included) |
| T14 | malformed args | deadline with bad flags locks funds | `parse_args` checks length only; bad deadline disables the new path only |
| T15 | miner | push median time forward to return early | header ≤ node clock + 15 s and > median of 37: early by seconds at most |
| T16 | anyone | flood the pool with premature returns | refused by the node as `Immature` before scripts run, at no cost to the owner |
| T17 | no one runs a keeper | session never returned | the path is permission, not automation; owner sweep still works; document it |
| T18 | miner majority | hold timestamps just above the median so a timestamp deadline arrives late; or decline to mine returns | not prevented, same class as censorship. Delays only, never brings `D` forward (T15). Block-number deadlines are delayed only by not mining at all. Owner sweep unaffected |
| T19 | library or caller | create deadline-length args under a binary without the return path (error 10 before owner mode: frozen for good) | `DEADLINE_CAPABLE_BINARIES` allowlist; `type` deployments refused for deadlines; `sessionLockArgs` needs a `DeadlineCapable` |

Who can call: anyone with a node connection. No signature is involved, so the
transaction can be relayed or resubmitted by anyone, and anyone can replace it
with one paying a higher fee, still at most the cap and still to the owner.
Witnesses are not read by the lock and not part of the transaction hash.

### T6 in detail: a leaked key against the return

The first draft said that with `min_interval ≥ 10` the key cannot spend again
before a return lands. That left out four things.

- **RBF by the key.** A pending return can be replaced by any transaction that
  spends one of its inputs and pays a bit more (the return's fee plus the
  node's minimum RBF increment on the size; measured on testnet 8 Dec 2026:
  `min_rbf_rate` 1500 × 730 bytes / 1000 = 1,095 shannons, so the key paid
  1,357 against the return's 262, far below the reviewer's 0.001 CKB estimate;
  docs/evidence/2026-12-08-smoke-deadline.log). The key pays that out of
  `max_per_tx`. The return's fee is capped, so the return can never outbid
  back. Once the return is proposed, honest pools refuse the conflict; that is
  pool policy, not consensus, so a key that reaches a miner directly can still
  win until the return commits.
- **One conflict kills a batched return.** A return of k cells (top-ups, up to
  16 subscription cells, planted cells) dies if the key spends any one input
  that is mature for it. The fee cap is per return; the key's veto is per input.
- **Keeper latency.** Detection delay `K` plus proposal (next block at best)
  plus commit (2 to 10 blocks after the proposal): up to `K + 11` blocks from
  the moment a return is possible. A 60 s poll alone is 6-8 blocks.
  (Unverified this session: the pool may admit a since-locked transaction
  shortly before maturity, using the proposal window; that would only help the
  return.)
- **Median lag.** A timestamp return is valid only once the 37-block median
  passes `D`: about `L = 18` blocks after real time does. For a block-number
  deadline `L = 0`. During those blocks the key spends as usual. The user-facing
  promise is therefore "returnable a few minutes after `D`", not "expires at
  `D`" (see "Library changes", session status).

How the key plays it: watch the pool; when a return appears, spend one of its
inputs that is mature for the key with a higher fee; the return is evicted.
After that spend, the key's change is young for `min_interval` blocks
(relative since on every session input, rule 14), and a return needs no aging.

What the keeper does about it:

1. Follow new tips, not a timer, so `K` is about 1 block.
2. Classify cells by age for the key: a cell committed at height `h` can be
   spent by the key from `h + min_interval`. Cells that stay young until the
   return can commit (`h + min_interval > tip + K + 11`) go into one return,
   sent first: the key cannot contest any of them. Then every cell that is
   mature for the key, or will be within that window, gets a return of its own,
   so a veto costs the key a spend and kills only that cell's return.
3. On every tip, rebuild any return that was replaced or has a dead input. The
   key's spend left a young change cell; the rebuilt return takes it, and the
   key cannot touch it for `min_interval` blocks.

**Exposure per cell** (`L` median lag in blocks, 18 for timestamp and 0 for
block deadlines; `K` keeper delay; 11 the worst honest proposal plus commit):

```
max_per_tx × (1 + ceil((L + K + 11) / min_interval))
```

The 1 is the spend the key can make at the moment the return becomes
possible; the rest are the spends that fit while the return is waiting to
become valid and to commit. In a token session the same holds for
`max_per_tx_token`.

**Floor: `openSession` refuses a deadline with `minInterval < 24`.** Reasoning:
the race the keeper must win after one RBF is `K + 11` blocks; 24 = 2 × (11 + 1),
twice that race with a 1-block keeper, so even a return that misses its first
proposal (1 + 11 + 11 = 23 blocks), or a keeper on a 60 s poll (`K` ≈ 8,
`K + 11` ≈ 19), still commits before the key's change matures. With `K = 1`
that gives `1 + ceil(30 / 24)` = 3 × `max_per_tx` per cell for a timestamp
deadline and `1 + ceil(12 / 24)` = 2 × for a block deadline, against 4 × and
3 × at the old floor of 10. A higher floor buys little more (the `1 +` term stays) and costs
apps a slower key; 24 blocks is a few minutes. This formula goes in the README
next to the deadline row. A miner that delays proposing the return beyond the
window (T18) can still give the key more rounds; each is still bounded by
`max_per_tx`.

Without a rate limit (`min_interval` 0) the key wins every race until the cell
is empty, which is why the floor exists.

### Liveness (not safety)

Each of these can stop a return from happening; none of them can make one pay
anyone but the owner, and in each the owner's sweep still works:

- no keeper runs (T17), or the keeper lacks the owner lock's preimage;
- a miner majority delays timestamps or declines returns (T18);
- a malformed deadline (status shows "return path disabled");
- an extension xUDT whose extension refuses a return without its witness;
- an owner lock so large that the owner cell does not fit in `S - fee`
  (the keeper checks first and skips);
- a future fee market above `REVOKE_FEE_CAP`;
- a planted typed cell, if a careless keeper includes it (R4 refuses the
  whole return).

## Test plan

CKB-VM (ckb-testtool), in `test/session-lock.test.ts` and a new
`test/deadline-revoke.test.ts`. ckb-testtool does not run consensus' since
check: a test can put any since on an input. That is what lets the lock's half
be tested in isolation; the consensus half is covered on testnet.

Accepted:

- plain, plain with recipient, token, token with recipient: one input, one
  output to owner, `since = D`, fee 0, fee exactly the cap;
- several group inputs (2, 16), since = D and since > D;
- block and timestamp metrics;
- token session whose cells hold no tokens: untyped output;
- a planted untyped cell included (owner gets it);
- owner mode with a deadline layout, before and after D (unchanged);
- session mode with a deadline layout: the whole existing session suite rerun on
  88/120/136/168-byte args.

Refused, each with its code:

- 21: since 0; relative since with value ≥ D; other metric; reserved bit set;
  value D - 1; one of two inputs without since; epoch since against an epoch D
  (11, refused at selection); the epoch raw-value vector against a block D (21,
  metric mismatch);
- 22: a fee-payer input; an input of a second session of the same owner (both
  groups refuse); the key cell present goes to session mode instead (assert
  session-mode codes, not 22);
- 23: two outputs; output to another lock; typed output in a plain session;
  output with data; token output with 15 or 17 bytes; token amount one unit
  short; untyped output while the group holds tokens; no output at all;
- 24: fee cap + 1;
- 18/19/15: group input with another type; token input with short data; u128
  overflow in the token sum;
- 11: legacy lengths with no owner and no key (unchanged); deadline with
  relative flag, metric 11, reserved bits, zero, or epoch metric;
- 10: lengths 81, 89, 169;
- 11 also: timestamp deadline with value 2^35 + 1 (and 2^35 accepted);
  `u64::MAX / 1000 + 1` in the timestamp metric;
- regression: all existing session-lock tests pass against the new binary
  unchanged; a malformed deadline never stops owner mode.

Property tests: extend `test/property-groups.test.ts` with return-mode groups
mixed with sessions and subscriptions, asserting from the transaction (not a
model) that every accepted return group has only its own inputs, one owner
output, and fee ≤ cap.

Fuzz model: the args fuzz model in `test/fuzz/harness.ts:275-279` maps
80/112/128/160 to layouts and every other length to 10, and
`test/property-fuzz.test.ts:137-138` draws random lengths (`r.int(0, 230)`)
that will hit 88/120/136/168, where the new binary returns 11 or other codes.
So the model changes: the layout table gains the four deadline lengths, the
model gains return mode (R1-R5, codes 21-24) and `deadline_well_formed`, and
`lengths` gains 87, 88, 89, 119, 120, 121, 135, 136, 137, 167, 168, 169. The
"every rule reached" assertions add 21-24. The differential run of old and new
binaries is restricted to legacy lengths (80/112/128/160 and non-layout
lengths outside the new four), where they must agree on every case.

Library tests: the allowlist tests under "Deadline-capable binaries", the
decoder and recovery tests under "Shared args decoder", `openSession` refusing
a missing or zero `expiresAt` and a `minInterval` of 23, and the keeper's
classification (young cells batched, mature cells one per return) as a pure
function of cell heights, `min_interval` and tip.

Testnet (after review and Tung's OK to deploy): a timestamp return sent one
minute early is refused by the node as `Immature`; the same transaction is
accepted once `median_time ≥ D`; a block return likewise; a return racing an
owner close; a return racing a key spend, including the key replacing a
pending return by RBF (measure the increment it has to pay) and the keeper's
rebuild on the next tip.

## Cycle cost: how to estimate

Return mode does what session mode does on a smaller set: one script load, a
lock-hash scan of all inputs, a count of group inputs, one `since`, capacity and
type read per group input, and four reads of one output. Expect the same order
as a session spend's 15,651 cycles. Measure, do not guess:

1. In the CKB-VM tests, record the cycles ckb-testtool reports for return mode
   with 1, 4 and 16 inputs, plain and token, and for session mode on the old and
   new binaries (session mode must not regress beyond the extra length check).
2. On testnet, run `ckb-cycle-tools` on the accepted return transactions, as
   done for the session spend, and check the sum against the node's figure.
3. Report the binary size before and after (7,656 bytes today).

Measured (17 Dec 2026): 9,448 bytes for `0x9007…` against 7,656 for `0xab41…`;
a return 13,598 cycles on testnet (13,791 for a subscription's), a session
spend 17,348 for the session lock on testnet, and the CKB-VM figures for 1, 4
and 16 inputs; sources in the README, "Enforced by the real network".

## Open decisions

As proposed on 17 Nov 2026. All are settled since: 1-4 and 6-8 on 9 Dec 2026
as the code had them, 5 on 17 Dec (see its entry).

1. Fee cap: constant 0.001 CKB in code, or a per-session field in args (8 more
   bytes, owner chooses)? Optionally also bound it by transaction size
   (length × rate, cap as ceiling), since in practice the builder takes the
   full cap.
2. Epoch metric: refuse (proposed) or accept with the fraction check?
3. Batching: v1 is one session per return transaction (R1). Batching many
   sessions needs an input-to-output pairing rule; worth it later?
4. `openSession` default: deadline off unless asked (proposed for the first
   release), or on by default from `expiresAt`?
5. Subscriptions: offer a deadline in `openSubscription`? **Decided 17 Dec
   2026: yes**, as an option (`{ at }` or `{ block }`), with `openSession`'s
   checks and `periodBlocks` as the rate limit; the lock is unchanged.
6. Who runs a keeper for the demo: the app's server, or only an example?
7. Deadline with a short or no rate limit: refuse below `minInterval` 24 in
   `openSession` (proposed, T6 in detail), or a different floor?
8. `hash_type: "type"` deployments: refuse deadlines (proposed for v1), or
   allow with an uncached re-read of the current code cell at every build
   (narrows but does not close the upgrade window)?

## Plan

1. Review this document (self-review and an independent review done;
   community or mentor pass next).
2. Settle the open decisions with Tung.
3. Implement behind the new lengths; every row of the threat table gets a
   CKB-VM or library test; the existing session-lock suite passes unchanged,
   the fuzz model is updated as above. The allowlist and the shared decoder
   land in the same change as the lock, not after.
4. Adversarial review of the code; with Tung's OK, deploy as a new code hash and
   run the testnet checks above.

## Review history

- **17 Nov 2026, self-review** by the author:
  [deadline-revoke-review.md](deadline-revoke-review.md). Four points adopted
  before the first commit (R1, epoch refused, length-only parse, minimum rate
  limit).
- **17 Nov 2026, independent adversarial review** (separate pass, not the
  author; notes kept privately). It checked the design against the lock source,
  the library (`onchain.ts`, `subscription.ts`, `deployment.ts`, `lock.ts`),
  the tests and the CKB node's transaction verifier. Verdict: no on-chain way
  to steal, redirect or burn tokens or to return early while R1-R5 hold; the
  real risks are migration and the library. Go ahead to code once findings 1-3
  are in the plan. Every file:line it cited was re-checked against the code at
  8157a64; two citations were off by a file (the fuzz length model lives in
  `test/fuzz/harness.ts`, the subscription parse is `verifySubscription`, the
  payment check `paymentOf`), the findings themselves held.

| # | Finding | Severity | Status |
|---|---|---|---|
| 1 | Deadline-length args under a binary without the return path freeze funds (error 10 before owner mode); the `deployment.ts` denylist misses mainnet self-deploys, unknown builds, `type` deployments and direct `sessionLockArgs` callers | high | resolved in design: "Deadline-capable binaries", T19 |
| 2 | Library length gates skip the new lengths (`sweepable`, `verifySubscription`, `paymentOf`): no recovery button, merchants refuse valid payments | medium-high | resolved in design: "Shared args decoder" |
| 3 | T6/A9 too optimistic: RBF by the key, per-input veto on batched returns, keeper latency, median lag | medium | resolved in design: "T6 in detail", floor raised to 24, exposure formula; testnet RBF measured 8 Dec 2026 (+1,095 shannons on 730 bytes, smoke:deadline) |
| 4 | Owner pays the full cap in practice, per return transaction; griefer can split | low | resolved in design: R5 text, T7; size-based bound left as open decision 1 |
| 5 | A deadline the lock accepts can be unreachable (timestamp > `u64::MAX/1000`, ms values); zero `expiresAt` | low | resolved in design: lock refuses timestamp > 2^35, "return path disabled" status, `openSession` refuses missing/zero `expiresAt` |
| 6 | Miner majority can delay timestamp deadlines | low | resolved in design: node facts, T18 |
| 7 | "Existing suite passes byte for byte" not true for the args fuzz model | low | resolved in design: wording fixed, "Fuzz model" in the test plan |
| 8 | Subscription history mostly right already; label returns, show deadline as end of access | info | resolved in design: "Library changes" |
| 9 | R3 "no tokens" should mean total 0; extension xUDT and xUDT owner mode | info | resolved in design: R3 text, "Liveness" |
| 10 | Owner output may not fit for very large owner locks | info | resolved in design: `revokeExpired` step 4, "Liveness" |
