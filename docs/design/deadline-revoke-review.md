# Review: deadline revoke design (adversarial pass, 17 Nov 2026)

Reviewed: [deadline-revoke.md](deadline-revoke.md) as of the same commit.
Method: for each attacker (anyone, a leaked key, a keeper, a miner, a careless
opener), try to make a return pay someone other than the owner, cost the owner
more than the cap, happen before the deadline, or stop the owner's sweep. Facts
were checked against RFC 0017 and the CKB node source (`SinceVerifier`,
`HeaderVerifier`, consensus constants), and every rule against
`contracts/session-lock/src/main.rs` at 8157a64.

Limits of this review: it was written by the same agent that wrote the design,
so it is a first pass, not an independent one. No code exists yet, so nothing
here was run in CKB-VM. The code review after implementation must redo these
cases as transactions.

An independent review followed on the same day; its findings and how the design
answers them are in the design's "Review history". A9 below is revised after it.

## Verdict

No attack found that pays anyone but the owner or returns funds before the
deadline, once the design's rules hold as written. Four points changed the
draft before it was committed (marked *adopted*). One limit is real and stays:
the return does not beat a leaked key that has no rate limit, and even with one
the key gets a bounded number of extra spends per cell (A9, revised).

## Attacks considered

| # | Attack | Verdict |
|---|---|---|
| A1 | **Cross-group double count.** Two sessions A and B of one owner, 100 CKB each, in one transaction with one 100 CKB owner output and 100 CKB to the attacker. With a per-group rule "owner outputs ≥ my inputs − cap", both groups accept. | Real in the first draft. *Adopted:* R1, every input of the transaction must be in the group. Each group then refuses the other's inputs. Cost: no batching (open decision 3). |
| A2 | **Relative since.** Since with bit 63 set and value ≥ D: consensus reads it relative to the cell's commitment block, mature long before D. | Closed by R2's flag-byte equality with D (D is absolute). Test: relative since, value ≥ D → 21. |
| A3 | **Epoch raw comparison.** D = epoch 1000; since `E=0, I=0, L=65535` has a larger raw value and is mature from genesis. | Real for any raw compare. *Adopted:* the lock refuses epoch deadlines; the fraction check is specified in case that is reversed. With a block or timestamp D, an epoch since fails the metric equality. |
| A4 | **Metric mismatch.** A since in one metric whose value is at least D's value in another (a timestamp-sized value with the block-number metric is immature for centuries, but the reverse direction, a small block value read against a timestamp D, or any cross-metric compare, has no meaning). | Closed by metric equality in R2: values of different metrics are never compared. |
| A5 | **Seconds vs milliseconds.** The node multiplies a timestamp since by 1000. A library writing ms makes D unreachable. | Safety unaffected (returns later, not earlier); liveness broken. Library converts and refuses values ≥ 2^35. Test in the library suite. |
| A6 | **Malformed deadline bricks owner mode.** If `parse_args` validated deadline flags, a bad deadline would fail with 10 before the owner-mode return, freezing the funds. | Real if implemented naively. *Adopted:* length-only parse; a bad deadline only disables return mode (11). Test: bad deadline, owner sweep accepted. |
| A7 | **Typed owner output.** Return into an owner cell typed by a script the attacker controls, later refusing the owner's spend. | Closed by R3 (untyped, or exactly the token type with 16 bytes). |
| A8 | **Token burn.** xUDT allows outputs below inputs; a keeper returns the CKB and burns the tokens. | Closed by R3 (amount ≥ group total). With xUDT's ≤, amounts are equal. |
| A9 | **Leaked key races the return.** After D the key still has session mode. It can spend `max_per_tx`, replace a pending return by RBF (the return's fee is capped, so it cannot outbid back), veto a batched return by spending any one of its inputs that is mature for it, and use the ~18-block median lag of a timestamp deadline. | Not closable by a lock (no upper time bound exists). *Revised after the independent review:* the first version of this row claimed `min_interval` >= 10 stops the key spending again before a return lands; that ignored RBF, per-input vetoes, keeper latency and median lag. Now: bounded per cell by `max_per_tx x (1 + ceil((L + K + 11) / min_interval))`; `openSession` refuses a deadline with `minInterval` < 24 (3x `max_per_tx` per cell for timestamp, 2x for block, with a keeper following tips); the keeper returns cells young for the key first in one return and every contestable cell in its own return, and rebuilds on every tip. Without a rate limit the key wins every race. Details in the design, "T6 in detail". |
| A10 | **Fee drain by repetition.** Return each cell in its own transaction to collect k × cap. | Bounded: k is the number of cells under the lock. `openSession` makes one; the key cannot split (rule 16); others are planted by strangers with their own capacity (≥ 129 CKB each, far above the cap), so the owner gains net. |
| A11 | **Fee drain by one return.** Set the fee to the cap every time. | Accepted, bounded: at most 0.001 CKB per return transaction, goes to the miner. In practice every return pays the full cap, since its builder chooses the fee; together with A10 the owner can pay k x cap for k cells. |
| A12 | **Splitting the owner's money** into many 61 CKB cells to annoy the owner. | Closed by R3, exactly one output. |
| A13 | **Front-running the owner's close.** A return lands first; the owner's sweep has dead inputs. | Owner gets the session funds either way (minus ≤ cap). The key cell is not touched by a return; the library rebuilds the close for the key cell only. |
| A14 | **Returning a session the owner still wants.** | Intended meaning of D. Not griefing: before D consensus refuses the return. Extending means close and reopen before D. |
| A15 | **Planted typed cell** under the session lock makes every return fail. | A planted cell is only in a return if the keeper includes it; the library filters by type. If included, 18 refuses the whole return, so the filter is necessary (library test). |
| A16 | **Planted token cells** with amounts near u128::MAX overflow the token sum. | 15 refuses; the library already drops such sets (`withinU128`). |
| A17 | **Miner timestamp skew** to bring the median past D early. | A header must be later than the median of the previous 37 and at most 15 s ahead of a validating node's clock. Moving the median needs a majority of 37 headers, each at most 15 s early: the return lands seconds early at most. Accepted. |
| A18 | **Key cell as a fee source** inside a return. | R1 refuses it (foreign input). The key cannot use return mode at all. |
| A19 | **Fee payer from outside** to let the keeper pay. | Refused by R1, on purpose: allowing foreign inputs reopens A1. The fee comes from the session, capped. |
| A20 | **Witness or relay malleation.** No signature covers the return. | Witnesses are not in the transaction hash and the lock reads none. Anyone may resubmit or replace with a higher fee, still ≤ cap and still to the owner. Harmless. |
| A21 | **Premature returns flooding the pool.** | The node refuses `Immature` before running scripts; no cost to the owner. |
| A22 | **Reorg** removes a committed return. | Absolute since values are monotone; the same transaction stays valid and is re-included, unless the key spends in between (A9). |
| A23 | **Owner preimage unknown** to the keeper. | Liveness only: the output needs the full owner lock, the args hold its hash. Keeper finds it in the funding transaction; otherwise it skips. No safety impact. |
| A24 | **Session mode with an absolute deadline since** to confuse mode selection. | Mode selection depends on input locks, not on since. With the key present, session mode applies and its rules are unchanged. With `min_interval` > 0 an absolute since fails 14 there anyway. |
| A25 | **Legacy sessions.** Does the new code change any 80/112/128/160-byte session? | It must not; required evidence is the unchanged suite plus a differential run of old and new binaries. Old deployments keep their code and have no return path. |
| A26 | **Subscription history misread.** The library reconstructs charges from the lock's transactions; a return looks like a spend. | Real for the library, not the lock. Added to the design: classify returns (no key input) as refunds, never charges. |
| A27 | **Fee cap too low in future** fee markets. | Returns stop being mined; the owner's sweep still works. Accepted; the cap's form is open decision 1. |
| A28 | **Script buffer.** 168-byte args make a 221-byte Script. | Fits the 256-byte buffer. A length check stays on 10 for anything else. |

## Points for the code review

- R1's count must compare `Source::Input` and `Source::GroupInput` counts read to
  their ends, not stop early on an error other than `IndexOutOfBound`.
- R3 must check that output index 1 is absent (`IndexOutOfBound`), not just that
  output 0 matches.
- All return-mode reads after the owner-mode return; none of them in
  `parse_args`.
- Checked sums everywhere (capacity u64, tokens u128), as in session mode.
- Cycle figures for 1, 4 and 16 inputs, and session-mode cycles before and after.
