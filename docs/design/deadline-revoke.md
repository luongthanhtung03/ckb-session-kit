# Design: deadline revoke (anyone can return an expired session to its owner)

Status: **design, not built (17 Nov 2026).** The session lock holds funds and its
deployed code is immutable, so this follows the path tokens and subscriptions
took: design, review, code, adversarial review of the code. Nothing in
`contracts/` changes until this document is reviewed. The self-review is in
[deadline-revoke-review.md](deadline-revoke-review.md).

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
  deadline written in ms lands ~1000 times further away: never revocable. The
  library converts `Date` to seconds; it refuses values above 2^35 (year ~3058).
- **Median time.** The target for the timestamp metric is the median of the 37
  headers before the target block (`MEDIAN_TIME_BLOCK_COUNT = 37`), so it trails
  the tip by about 18 blocks. A header may not be more than 15 s ahead of a
  node's clock (`ALLOWED_FUTURE_BLOCKTIME = 15 * 1000`) and must be later than
  the median: miners cannot push the median meaningfully ahead of real time.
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
flags in the top byte, threshold in the low 56 bits. It must be absolute
(bit 63 = 0), with a metric the lock accepts, reserved bits zero, and value
non-zero.

A Script with 168-byte args is 221 bytes (53 + args), under the lock's 256-byte
buffer. A session cell occupies 8 CKB more: 129 CKB (161 with a recipient), a
token session 258 (290).

Why not a version byte: lengths already act as version tags, and the code
changes anyway. Why not put the deadline earlier: every offset of today's fields
would move, and the length dispatch would be harder to review.

**Must not brick owner mode.** `parse_args` runs before the owner-mode return
and today fails with error 10 on an unknown length. It must check the deadline
field's *length* only, never its content. A malformed deadline (relative flag,
metric `11`, reserved bits, zero) disables the new path (error 11), and owner
and session mode work as if no deadline were set. Otherwise one bad byte at
opening would lock the funds for good.

Changing the lock changes its `data2` code hash. See "Legacy deployments".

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
test passes byte for byte. Return mode can never run with the key present (R1
refuses any foreign input, and the key cell is foreign).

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
- token session: either no type and empty data (only if the group holds no
  tokens), or type hash `token_type_hash` with exactly 16 bytes of data whose
  u128 LE amount is at least the group's token total.

Otherwise error **23** (`ReturnBadOutput`). One output stops a keeper from
splitting the owner's money into many minimum-size cells; untyped, empty-data
stops it from attaching a type that could freeze the owner's cell (the reason
error 18 exists). xUDT itself enforces outputs ≤ inputs per token, so "at least"
means "exactly": no tokens can be burnt on this path.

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
for fee spikes while costing the owner at most 0.001 CKB per return. (Constant
vs a field in args: an open decision.)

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
  the remaining budget to the subscriber. Whether `openSubscription` offers it is
  an open decision; the lock needs nothing more.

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
  new session uses the new code, with or without a deadline.
- No mainnet deployment exists; a mainnet caller deploys the new binary
  (`npm run check:lock-hash` pins it).
- Deploying is an outward action: new testnet deploy only with Tung's OK.

## Library API sketch

```ts
// Args
sessionLockArgs({ ...params, deadline?: bigint })          // raw since encoding, appended
absoluteTimestampSince(at: Date): bigint                   // seconds, metric 10; refuses ms-looking values
absoluteBlockSince(block: bigint): bigint                  // metric 00

// Opening
openSession(owner, session, deployment, {
  ...opts,
  deadline?: "expiresAt" | { at: Date } | { block: bigint },
})
// "expiresAt" writes session.expiresAt (seconds) as a timestamp deadline.
// Refuses a deadline in the past, a timestamp deadline before expiresAt,
// a deadline with minInterval < 10 (T6), and any deadline when the
// deployment predates the return path.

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
   `MAX_SUBSCRIPTION_CELLS` does) so the fee stays under the cap.
2. Check the deadline against the chain first: the tip number + 1 for a block
   deadline, `get_blockchain_info.median_time` (ms) for a timestamp one. If not
   reached, return `notYet`, send nothing (the node would refuse it as
   `Immature` anyway).
3. Inputs: those cells, each with `since = deadline` exactly. Output: one cell,
   lock `ownerLock`, capacity `sum - fee`, plus the token type and amount for a
   token session. Cell deps: the session lock, plus xUDT for tokens. No
   witnesses needed beyond what the node requires.
4. Fee from the fee rate, refused locally above `REVOKE_FEE_CAP`.
5. Send through the client; no signature anywhere.

**The keeper needs the owner's lock script, not just its hash.** Args carry
`owner_lock_hash`; the output needs the full script. The owner's app knows it.
A generic keeper finds it in the transaction that created the cell (the owner
funded it, so one of its inputs is under the owner lock: hash it and compare),
and for cells planted by others reuses the script found for another cell of the
same lock. If no preimage is found, the keeper skips the session.

**Keeper example** (`examples/keeper.ts`, proposed):

```ts
for (;;) {
  for (const s of await findExpiredSessions(client, deployment, { ownerLock })) {
    const r = await revokeExpired(client, deployment, { lock: s.lock, ownerLock });
    if ("txHash" in r) log(`returned ${r.returned} shannons to owner in ${r.txHash}`);
  }
  await sleep(60_000);
}
```

Library changes around it:

- `closeSession` and `recoverSessions`: a return racing an owner sweep turns the
  sweep's inputs dead; handle it with `rebuildOnDeadInputs` (the owner already
  has the funds) and still return the key cell.
- `SESSION_LOCK_ERRORS` gains 21-24; `sessionLockErrorFrom` reads them.
- Subscription history (`subscriptionStatus`, `chargeSubscription`) reads the
  lock's transactions to find the last charge. A return is a spend of the cell
  with no key input: it must be classified as "returned to the subscriber",
  never as a charge.
- Session status reports the on-chain deadline next to `expiresAt`, and the
  README's "Enforced where" table gets a row: "deadline: anyone may return the
  funds to the owner after it, if someone does".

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
| T6 | leaked key | keep spending after `D` until a return commits, outbidding the capped return fee | not prevented. With `min_interval`, after each key spend the change is too young for the key for `min_interval` blocks, and a return needs no aging, so the return lands: one extra spend at most per interval in the window (median lag + 2-10 blocks + keeper delay). **Without a rate limit the key can win every race** (its fee is limited by `max_per_tx`, the return's by the cap). A return proposed right after a key spend commits within 10 blocks, so `min_interval` ≥ 10 means the key cannot spend again before it lands; `openSession` refuses a deadline with `minInterval` < 10 |
| T7 | keeper or miner | take a fee from the owner | R5: at most `REVOKE_FEE_CAP` per return; after a return the cells are gone, so once per session cell set |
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

Who can call: anyone with a node connection. No signature is involved, so the
transaction can be relayed or resubmitted by anyone, and anyone can replace it
with one paying a higher fee, still at most the cap and still to the owner.
Witnesses are not read by the lock and not part of the transaction hash.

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
- regression: all existing tests pass against the new binary unchanged; a
  malformed deadline never stops owner mode.

Property tests: extend `test/property-groups.test.ts` with return-mode groups
mixed with sessions and subscriptions, asserting from the transaction (not a
model) that every accepted return group has only its own inputs, one owner
output, and fee ≤ cap. A differential run of old and new binaries on legacy
lengths must agree on every case.

Testnet (after review and Tung's OK to deploy): a timestamp return sent one
minute early is refused by the node as `Immature`; the same transaction is
accepted once `median_time ≥ D`; a block return likewise; a return racing an
owner close; a return racing a key spend.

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

## Open decisions

1. Fee cap: constant 0.001 CKB in code, or a per-session field in args (8 more
   bytes, owner chooses)?
2. Epoch metric: refuse (proposed) or accept with the fraction check?
3. Batching: v1 is one session per return transaction (R1). Batching many
   sessions needs an input-to-output pairing rule; worth it later?
4. `openSession` default: deadline off unless asked (proposed for the first
   release), or on by default from `expiresAt`?
5. Subscriptions: offer a deadline in `openSubscription`?
6. Who runs a keeper for the demo: the app's server, or only an example?
7. Deadline with a short or no rate limit: refuse below `minInterval` 10 in
   `openSession` (proposed, T6), or allow with a warning?

## Plan

1. Review this document (self-review done; community or mentor pass next).
2. Settle the open decisions with Tung.
3. Implement behind the new lengths; every row of the threat table gets a
   CKB-VM test; the existing suite passes unchanged.
4. Adversarial review of the code; with Tung's OK, deploy as a new code hash and
   run the testnet checks above.
