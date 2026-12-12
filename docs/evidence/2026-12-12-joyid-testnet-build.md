# JoyID testnet lock, build 0x7821abbf…06b7 (review, 12 Dec 2026)

Why: CrowdCell (PR #16 review, 11 Dec 2026) saw `"owner-lock-build-unreviewed"` for
every JoyID owner on testnet. `checkOwnerLockBuild` reads JoyID's live code cell and its
data hash was no longer the reviewed `0xd2c0f2f6…`.

Question, as for every owner-lock build (docs/design/owner-locks.md): does every way to
unlock it still need a signature over the whole transaction (the CKB sighash_all message),
with no partial or open-transaction mode?

Answer: yes, to the same standard as the earlier JoyID builds (closed source, so from the
binary and documentation), and more closely than the build it replaces, which was listed
unexamined. Listed in `REVIEWED_OWNER_LOCK_BUILDS`.

## On chain (read-only RPC, testnet.ckb.dev and testnet.ckbapp.dev agree, tip 23,358,622)

JoyID lock, type id code hash `0xd23761b364210735c19c60561d213fb3beae2fd6172743719eff6920e020baac`
(type script: TYPE_ID, args `0x1c9fc299ba0570d077b4d7fb9acff1ccc0de69d369942d82678bae937c44ec30`).

| Tx | Block, time (UTC) | Output 0 under the type id | Size | Data hash |
|---|---|---|---|---|
| `0x4a596d31dc35e88fb1591debbf680b04a44b4a434e3a94453c21ea8950ffb4d9` | 18,149,041, 2025-08-11 12:53 | previous build | 100,336 | `0xd2c0f2f621a337007e046f0ed65f8fe29112c32a00ea1e43c2f8059fd42ca6d7` |
| `0x05836e21a7f08cc0eb9492ce457f22108ee9a1ce83487a5a44c5fd2c46068c30` | 23,338,690, 2026-12-10 06:52 | interim build | 101,808 | `0xea2b7b766af956f1c2b7db146bb0199f0c558a6a8f85d4101cb6d10862bc27a1` |
| `0x862537e61bfb73ce065ec7e7b3a5807d36cf2fdc9d41a215e265ddcfd51fcd8a` | 23,340,193, 2026-12-10 10:11 | **live** (`get_cells` by the type script) | 101,808 | `0x7821abbf9119f9accc9ba81c4f5d90b69afc4efeaf5886ecf31b2198b10806b7` |

All three outputs sit under the same deployer lock (secp256k1, args
`0xc13fd4f1bd05834ebf448685e6d086140462dc10`), and each upgrade spends the previous code
cell (the type id can only move that way). The interim build lived about three hours; after masking PC-relative
offsets its instructions are identical to the live one (layout only).

`0x05836e21…` also replaced the secp256r1 library cell (type id args `0x27f0d3cc…`) with
data hash `0x497beeb6346d53dc7217231e7de9749a1e163973e1227976117c3ebea82ae9e8`, the
library the mainnet JoyID build (`0x4af7d832…`) already loads, and created a new cell
(type id args `0xd67acfa3e397ba7faabe150ea45c2f4a9639ff14206dac930b0b88b9351f4290`,
21,360 bytes, data hash `0xa99185a834ba16beb27f9bd4e848ac333e6078bf5de5873f6618c67d91f97c9f`):
a RISC-V shared library exporting `verify_signature`.

No public JoyID release note for this testnet upgrade was found (JoyID's upgrade
notices on app5labs.notion.site cover Aug and Nov 2025). JoyID is closed source.

## What changed in the binary (old `0xd2c0f2f6…` against live `0x7821abbf…`)

Method: ELF sections and printable strings compared; `.text` disassembled (Capstone,
RV64GC), split into functions at call targets, and functions matched by their instruction
sequence with PC-relative offsets masked. 169 functions old, 170 new.

- Strings: one addition, `load sphincs verify lib`, `load verify_signature function`.
  The molecule reader names (the witness and transaction structures the lock can parse)
  are identical: WitnessArgs, Transaction, sub-key, social-recovery and extension
  readers. No CoBuild message, `SighashAll`, `Otx` or building-packet structures, before
  or after.
- The embedded library data hashes: the secp256r1 one moves to `0x497beeb6…` (mainnet's),
  and `0xa99185a8…` (the new library) is added.
- Unchanged, instruction for instruction: every function that makes a syscall; the
  routines that compute the signing message (they read the transaction and its
  WitnessArgs and hash with `ckb-default-hash`, the shape of sighash_all); the
  WitnessArgs and Transaction parsers; the existing secp256r1, RSA and other per-algorithm
  wrappers.
- Changed (7 functions replaced by 8): the entry function, which now loads the SPHINCS+
  library when the witness asks for it; the algorithm dispatcher, which gains one case;
  the sub-key and social-recovery functions (reworked around the new case; as before,
  their rules were not read in full).
- The new case (dispatcher at `0x13a8e` in the live build): it reads the witness lock
  (at least 7,888 bytes: a 32-byte public key, then a 7,856-byte SPHINCS+ signature,
  SPHINCS+-128s size), computes the message with the same unchanged sighash_all routine
  the secp256r1 (`0x81` lock bytes) and RSA (`0x205`) cases call, here with lock length
  `0x1ed1` (1 + 32 + 7,856), calls the library's `verify_signature(sig, 7856, pubkey, 32,
  message, 32)` and fails with 0x22 on a non-zero result; then hashes the public key and
  compares 20 bytes with the lock args (failure 6), as the other cases do, before the
  shared sub-key check.

So the new path signs the same whole-transaction message as the existing ones. No path
was found that skips the signature or signs part of a transaction.

## Limits

- Closed source: this is a binary comparison, not a source review. The SPHINCS+ library
  (`0xa99185a8…`) was not reviewed; it is trusted to verify correctly, as the secp256r1
  library is.
- The sub-key and social-recovery code changed and was not read in full (it was not
  read in the reviewed builds either).
- Owner locks follow the type id, so sessions opened under `0xd2c0f2f6…` now run this
  build too; that build stays listed only so that a lagging node or indexer serving the
  old cell does not warn.

## Reproduce

1. `get_cells` on testnet with search key `{script: {code_hash: TYPE_ID, hash_type: "type",
   args: 0x1c9fc299…ec30}, script_type: "type"}` gives one live cell, out point
   `0x862537e6…cd8a#0`; `ccc.hashCkb(output_data)` = `0x7821abbf…06b7`.
2. `get_transaction` on the three txs above gives each build's `outputs_data[0]`;
   `get_transactions` on the same search key lists the whole history of the type id.
3. Strings: diff the `.rodata` of the old and new data; disassembly: any RV64GC
   disassembler (the comparison above used Capstone 5.0.7).
