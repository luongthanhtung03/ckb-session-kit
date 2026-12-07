//! session-lock — a CKB lock script for browser-held session keys.
//!
//! A cell under this lock can be spent two ways:
//!
//! * **Owner mode.** The transaction also consumes a cell locked by the owner's
//!   lock. Anything is allowed: revoke, sweep, top up.
//! * **Session mode.** The transaction also consumes a cell locked by the
//!   session key's lock. The spend must stay inside the scope in the args.
//!
//! Signatures are *delegated*, not verified here: if an input locked by
//! `owner_lock_hash` is in the transaction, that lock already ran and verified
//! the owner's signature over the whole transaction. The same holds for the
//! session key. This is the pattern sUDT's owner mode uses, and it keeps this
//! script free of cryptography.
//!
//! Args (80 or 112 bytes; a token session, 128 or 160):
//!
//! | bytes  | field               | meaning                                          |
//! |--------|---------------------|--------------------------------------------------|
//! | 0..32  | owner_lock_hash     | lock hash whose presence grants owner mode       |
//! | 32..64 | session_lock_hash   | lock hash whose presence grants session mode     |
//! | 64..72 | max_per_tx (u64 LE) | most shannons one session spend may move out     |
//! | 72..80 | min_interval (u64)  | blocks each session-locked input must have aged  |
//! | 80..112| recipient_lock_hash | optional: the only lock session spends may pay   |
//!
//! A token session (xUDT, RFC 0052) puts the token between the CKB limits and
//! the recipient:
//!
//! | bytes   | field                    | meaning                                     |
//! |---------|--------------------------|---------------------------------------------|
//! | 80..112 | token_type_hash          | the one type script this session may hold   |
//! | 112..128| max_per_tx_token (u128)  | most token units one session spend may move |
//! | 128..160| recipient_lock_hash      | optional, as above                          |
//!
//! Session-mode rules:
//!
//! 1. **Outflow.** Capacity of this group's inputs minus capacity returned to
//!    this exact lock (change) must not exceed `max_per_tx`. Fees count as
//!    outflow, so they cannot be used to drain the cell.
//! 2. **Rate limit.** If `min_interval > 0`, every input in this group must carry
//!    a relative block-number `since` of at least `min_interval`, so a session
//!    can spend at most once per `min_interval` blocks per cell.
//! 3. **No splitting.** At most one output may go back to this exact lock. A
//!    session spend can merge cells but never multiply them, so the key cannot
//!    split a cell into many and then spend each one in the same interval: the
//!    number of session cells is fixed by the owner.
//! 4. **Recipient.** If a recipient is set, every output must be locked by this
//!    lock (change), the session key lock (its key cell), the owner lock, or the
//!    recipient. Nothing else, and those payments carry no type script (in a
//!    token session, none but the token), so the key cannot pay in a cell it
//!    could later freeze. Outputs under the session key lock may hold no
//!    more than inputs under it brought in: the key cell can pay the fee but not
//!    grow, or the key could move `max_per_tx` into it each spend and then pay
//!    anyone from there, past the recipient rule.
//! 5. **No type scripts.** This group's inputs and the change must carry no type
//!    script. The limits count capacity only, so a typed session cell (a token)
//!    would let the key move the tokens at zero outflow; and a change cell given a
//!    type the key controls could later refuse every spend, the owner's sweep too,
//!    freezing the whole balance in one transaction.
//!
//! In a token session, rule 5 becomes: a cell may carry no type, or exactly
//! `token_type_hash`. A cell's token amount is the u128 LE in its first 16 data
//! bytes if its type is the token, and 0 otherwise. It is never read from an
//! untyped cell, or the key could make the change "hold" more than came in. Then:
//!
//! 6. **Token outflow.** Tokens in this group's inputs minus tokens in the change
//!    must not exceed `max_per_tx_token`. A token input with under 16 data bytes
//!    is refused; token change must have exactly 16 (no xUDT extension data).
//! 7. **Key cell gets no tokens.** With a recipient set, outputs under the key
//!    lock may hold no more tokens than inputs under it brought in (rule 4 for
//!    tokens).
//!
//! The xUDT script still runs and keeps the token's total in check; this lock
//! only bounds how much leaves the session.
//!
//! What it cannot do: enforce an expiry time. A CKB script can prove time has
//! passed (`since` is a lower bound) but never that it has not. Expiry is
//! enforced off-chain; the owner can revoke on-chain at any moment, and the
//! cell's balance caps the total at risk.
//!
//! What it can do instead (docs/design/deadline-revoke.md): args 8 bytes longer
//! (88, 120, 136 or 168) carry a **deadline** D, stored as the exact absolute
//! `since` a return must carry (RFC 0017: flags in the top byte, value in the low
//! 56 bits; block number or timestamp in seconds, never epoch). After D anyone,
//! with no signature, may send the session's cells back to the owner:
//!
//! * **Return mode.** Neither the owner nor the key has an input, and the
//!   deadline is well formed (absolute, block or timestamp metric, reserved bits
//!   zero, value non-zero, a timestamp at most 2^35 s). Then:
//!   - R1: every input of the transaction is in this script group (error 22);
//!   - R2: every input carries a since with D's exact flag byte and a value of at
//!     least D's (error 21): consensus has then checked that D has passed;
//!   - R4: group inputs carry no type (token session: none or the token, with at
//!     least 16 data bytes) (errors 18, 19, 15 on overflow);
//!   - R3: exactly one output, under `owner_lock_hash`, untyped with empty data,
//!     or in a token session typed with the token and exactly 16 data bytes
//!     holding at least the group's tokens (untyped allowed only when the group
//!     holds none) (error 23);
//!   - R5: inputs minus the output's capacity is at most `REVOKE_FEE_CAP`
//!     (error 24).
//!
//! Owner mode keeps priority and session mode is unchanged, before and after D.
//! The deadline field is read by length only: a malformed one disables return
//! mode (error 11) and nothing else, so it can never stop an owner sweep.

#![no_std]
#![no_main]

// No allocator, no atomics: every read below goes into a fixed stack buffer
// through the raw syscalls, so the script needs neither heap nor C support code.
use ckb_std::{
    ckb_constants::{CellField, InputField, Source},
    error::SysError,
    syscalls,
};

ckb_std::entry!(program_entry);

/// ckb-std links `alloc`, so an allocator must exist — but this script never
/// allocates. Any attempt fails, which aborts the script rather than misbehaving.
struct NoAlloc;
unsafe impl core::alloc::GlobalAlloc for NoAlloc {
    unsafe fn alloc(&self, _: core::alloc::Layout) -> *mut u8 {
        core::ptr::null_mut()
    }
    unsafe fn dealloc(&self, _: *mut u8, _: core::alloc::Layout) {}
}
#[global_allocator]
static ALLOCATOR: NoAlloc = NoAlloc;

#[repr(i8)]
enum Error {
    IndexOutOfBound = 1,
    ItemMissing = 2,
    LengthNotEnough = 3,
    Encoding = 4,
    BadArgs = 10,
    NotAuthorized = 11,
    OutflowExceeded = 12,
    RecipientNotAllowed = 13,
    RateLimited = 14,
    CapacityOverflow = 15,
    TooManyChangeCells = 16,
    KeyCellGrew = 17,
    TypedCell = 18,
    TokenData = 19,
    TokenOutflowExceeded = 20,
    DeadlineNotReached = 21,
    ReturnForeignInput = 22,
    ReturnBadOutput = 23,
    ReturnFeeExceeded = 24,
}

impl From<SysError> for Error {
    fn from(err: SysError) -> Self {
        match err {
            SysError::IndexOutOfBound => Error::IndexOutOfBound,
            SysError::ItemMissing => Error::ItemMissing,
            SysError::LengthNotEnough(_) => Error::LengthNotEnough,
            _ => Error::Encoding,
        }
    }
}

struct Token {
    type_hash: [u8; 32],
    max_per_tx: u128,
}

struct Args {
    owner_lock_hash: [u8; 32],
    session_lock_hash: [u8; 32],
    max_per_tx: u64,
    min_interval: u64,
    token: Option<Token>,
    recipient_lock_hash: Option<[u8; 32]>,
    /// The last 8 bytes of an 88/120/136/168-byte layout, unchecked: only its
    /// length is part of parsing, so a malformed deadline can never fail here
    /// (this runs before the owner-mode return).
    deadline: Option<u64>,
}

fn parse_args(raw: &[u8]) -> Result<Args, Error> {
    // Each layout may carry 8 more bytes at the end: the deadline.
    let (token, recipient_at, deadline_at) = match raw.len() {
        80 => (false, None, None),
        88 => (false, None, Some(80)),
        112 => (false, Some(80), None),
        120 => (false, Some(80), Some(112)),
        128 => (true, None, None),
        136 => (true, None, Some(128)),
        160 => (true, Some(128), None),
        168 => (true, Some(128), Some(160)),
        _ => return Err(Error::BadArgs),
    };
    let hash = |at: usize| -> [u8; 32] { raw[at..at + 32].try_into().unwrap() };
    let u64_at = |at: usize| u64::from_le_bytes(raw[at..at + 8].try_into().unwrap());
    Ok(Args {
        owner_lock_hash: hash(0),
        session_lock_hash: hash(32),
        max_per_tx: u64_at(64),
        min_interval: u64_at(72),
        token: token.then(|| Token {
            type_hash: hash(80),
            max_per_tx: u128::from_le_bytes(raw[112..128].try_into().unwrap()),
        }),
        recipient_lock_hash: recipient_at.map(hash),
        deadline: deadline_at.map(u64_at),
    })
}

/// The `args` field of a molecule-encoded Script table:
/// `total_size u32 | 3 field offsets u32 | code_hash | hash_type | args (u32 len + bytes)`.
fn script_args(script: &[u8]) -> Result<&[u8], Error> {
    let u32_at = |at: usize| -> Result<usize, Error> {
        let b = script.get(at..at + 4).ok_or(Error::Encoding)?;
        Ok(u32::from_le_bytes(b.try_into().unwrap()) as usize)
    };
    let total = u32_at(0)?;
    if total != script.len() || u32_at(4)? != 16 {
        return Err(Error::Encoding); // not a 3-field table of the length we read
    }
    let args_at = u32_at(12)?;
    let len = u32_at(args_at)?;
    if args_at + 4 + len != total {
        return Err(Error::Encoding);
    }
    Ok(&script[args_at + 4..total])
}

fn lock_hash(index: usize, source: Source) -> Result<[u8; 32], SysError> {
    let mut buf = [0u8; 32];
    syscalls::load_cell_by_field(&mut buf, 0, index, source, CellField::LockHash)?;
    Ok(buf)
}

fn capacity(index: usize, source: Source) -> Result<u64, SysError> {
    let mut buf = [0u8; 8];
    syscalls::load_cell_by_field(&mut buf, 0, index, source, CellField::Capacity)?;
    Ok(u64::from_le_bytes(buf))
}

fn has_type(index: usize, source: Source) -> Result<bool, SysError> {
    let mut buf = [0u8; 32];
    match syscalls::load_cell_by_field(&mut buf, 0, index, source, CellField::TypeHash) {
        Ok(_) => Ok(true),
        Err(SysError::ItemMissing) => Ok(false),
        Err(e) => Err(e),
    }
}

/// What a cell is to a token session.
enum Held {
    Untyped,
    /// Typed with the session's token: its amount (None if under 16 data bytes) and data length.
    Token { amount: Option<u128>, len: usize },
    /// Any other type script.
    Other,
}

fn held(token: &Token, index: usize, source: Source) -> Result<Held, SysError> {
    let mut hash = [0u8; 32];
    match syscalls::load_cell_by_field(&mut hash, 0, index, source, CellField::TypeHash) {
        Ok(_) => {}
        Err(SysError::ItemMissing) => return Ok(Held::Untyped),
        Err(e) => return Err(e),
    }
    if hash != token.type_hash {
        return Ok(Held::Other);
    }
    let mut data = [0u8; 16];
    let len = match syscalls::load_cell_data(&mut data, 0, index, source) {
        Ok(n) => n,
        Err(SysError::LengthNotEnough(n)) => n,
        Err(e) => return Err(e),
    };
    let amount = (len >= 16).then(|| u128::from_le_bytes(data));
    Ok(Held::Token { amount, len })
}

fn since(index: usize, source: Source) -> Result<u64, SysError> {
    let mut buf = [0u8; 8];
    syscalls::load_input_by_field(&mut buf, 0, index, source, InputField::Since)?;
    Ok(u64::from_le_bytes(buf))
}

/// Calls `f(i, value)` for i = 0, 1, … until the syscall reports the end of the source.
fn each<T>(
    mut load: impl FnMut(usize) -> Result<T, SysError>,
    mut f: impl FnMut(usize, T) -> Result<(), Error>,
) -> Result<(), Error> {
    let mut i = 0;
    loop {
        match load(i) {
            Ok(v) => f(i, v)?,
            Err(SysError::IndexOutOfBound) => return Ok(()),
            Err(e) => return Err(e.into()),
        }
        i += 1;
    }
}

/// `since` flag bits (RFC 0017): bit 63 = relative, bits 61..62 = metric (00 = block number).
const SINCE_FLAGS_MASK: u64 = 0b111 << 61;
const SINCE_RELATIVE_BLOCKS: u64 = 0b100 << 61;
const SINCE_VALUE_MASK: u64 = (1 << 56) - 1;
const SINCE_RELATIVE: u64 = 1 << 63;
const SINCE_METRIC_MASK: u64 = 0b11 << 61;
const SINCE_METRIC_BLOCK: u64 = 0b00 << 61;
const SINCE_METRIC_TIMESTAMP: u64 = 0b10 << 61;
const SINCE_RESERVED_MASK: u64 = 0b11111 << 56;
/// A timestamp since is in seconds and the node multiplies it by 1000: above
/// this (year ~3058) it is either milliseconds written as seconds or a value the
/// node's `checked_mul` refuses. Either way never reachable: not well formed.
const MAX_DEADLINE_SECONDS: u64 = 1 << 35;

/// Most shannons a return may leave to the miner (0.001 CKB), per transaction.
const REVOKE_FEE_CAP: u64 = 100_000;

/// Whether `d` is a deadline return mode may use: absolute, block number or
/// timestamp metric (never epoch), reserved bits zero, value non-zero, and a
/// timestamp of at most 2^35 seconds. Anything else disables return mode only.
fn deadline_well_formed(d: u64) -> bool {
    let value = d & SINCE_VALUE_MASK;
    if d & SINCE_RELATIVE != 0 || d & SINCE_RESERVED_MASK != 0 || value == 0 {
        return false;
    }
    match d & SINCE_METRIC_MASK {
        SINCE_METRIC_BLOCK => true,
        SINCE_METRIC_TIMESTAMP => value <= MAX_DEADLINE_SECONDS,
        _ => false, // epoch (01) and the invalid metric (11)
    }
}

/// Bytes of cell data, without reading more than nothing.
fn data_len(index: usize, source: Source) -> Result<usize, SysError> {
    let mut buf = [0u8; 0];
    match syscalls::load_cell_data(&mut buf, 0, index, source) {
        Ok(n) => Ok(n),
        Err(SysError::LengthNotEnough(n)) => Ok(n),
        Err(e) => Err(e),
    }
}

/// Rule 5 (and R4) over this group's inputs: no type, or in a token session none
/// but the token with at least 16 data bytes. Returns the group's token total.
fn group_tokens(args: &Args) -> Result<u128, Error> {
    let mut token_in: u128 = 0;
    match &args.token {
        None => each(
            |i| has_type(i, Source::GroupInput),
            |_, typed| if typed { Err(Error::TypedCell) } else { Ok(()) },
        )?,
        Some(token) => each(
            |i| held(token, i, Source::GroupInput),
            |_, cell| match cell {
                Held::Untyped => Ok(()),
                Held::Token { amount: Some(a), .. } => {
                    token_in = token_in.checked_add(a).ok_or(Error::CapacityOverflow)?;
                    Ok(())
                }
                Held::Token { amount: None, .. } => Err(Error::TokenData),
                Held::Other => Err(Error::TypedCell),
            },
        )?,
    }
    Ok(token_in)
}

/// Return mode: no owner and no key input, a well-formed deadline `d` in args.
/// Rules R1-R5 of docs/design/deadline-revoke.md.
fn return_mode(args: &Args, d: u64, inputs: usize) -> Result<(), Error> {
    // R1 and R2 in one pass over the group; R1's error comes first.
    let mut group = 0usize;
    let mut reached = true;
    each(
        |i| since(i, Source::GroupInput),
        |_, s| {
            group += 1;
            // Same flag byte as D (so absolute, same metric, reserved zero), value at least D's.
            reached &= s >> 56 == d >> 56 && s & SINCE_VALUE_MASK >= d & SINCE_VALUE_MASK;
            Ok(())
        },
    )?;
    if group != inputs {
        return Err(Error::ReturnForeignInput); // R1
    }
    if !reached {
        return Err(Error::DeadlineNotReached); // R2
    }

    // R4: the group's cells carry nothing foreign; their token total.
    let tokens = group_tokens(args)?;

    // R5 input side: the group's capacity, checked.
    let mut spent: u64 = 0;
    each(
        |i| capacity(i, Source::GroupInput),
        |_, c| {
            spent = spent.checked_add(c).ok_or(Error::CapacityOverflow)?;
            Ok(())
        },
    )?;

    // R3: exactly one output, the owner's, holding nothing a stranger chose.
    let lock = match lock_hash(0, Source::Output) {
        Ok(l) => l,
        Err(SysError::IndexOutOfBound) => return Err(Error::ReturnBadOutput),
        Err(e) => return Err(e.into()),
    };
    match lock_hash(1, Source::Output) {
        Ok(_) => return Err(Error::ReturnBadOutput),
        Err(SysError::IndexOutOfBound) => {}
        Err(e) => return Err(e.into()),
    }
    if lock != args.owner_lock_hash {
        return Err(Error::ReturnBadOutput);
    }
    let plain_ok = || -> Result<bool, Error> { Ok(!has_type(0, Source::Output)? && data_len(0, Source::Output)? == 0) };
    let output_ok = match &args.token {
        None => plain_ok()?,
        Some(token) => match held(token, 0, Source::Output)? {
            Held::Untyped => tokens == 0 && data_len(0, Source::Output)? == 0,
            Held::Token { amount: Some(a), len: 16 } => a >= tokens,
            Held::Token { .. } | Held::Other => false,
        },
    };
    if !output_ok {
        return Err(Error::ReturnBadOutput);
    }

    // R5: the fee. Outputs above inputs cannot occur on chain (R1: all inputs are ours).
    if spent.saturating_sub(capacity(0, Source::Output)?) > REVOKE_FEE_CAP {
        return Err(Error::ReturnFeeExceeded);
    }
    Ok(())
}

fn program_entry() -> i8 {
    match run() {
        Ok(()) => 0,
        Err(e) => e as i8,
    }
}

fn run() -> Result<(), Error> {
    // A Script with 168-byte args is 221 bytes; anything that does not fit is not ours.
    let mut script = [0u8; 256];
    let len = match syscalls::load_script(&mut script, 0) {
        Ok(n) => n,
        Err(SysError::LengthNotEnough(_)) => return Err(Error::BadArgs),
        Err(e) => return Err(e.into()),
    };
    let args = parse_args(script_args(&script[..len])?)?;

    let mut owner_present = false;
    let mut session_present = false;
    let mut key_in: u64 = 0;
    let mut inputs: usize = 0;
    each(
        |i| lock_hash(i, Source::Input),
        |i, lock| {
            inputs = i + 1;
            owner_present |= lock == args.owner_lock_hash;
            if lock == args.session_lock_hash {
                session_present = true;
                if args.recipient_lock_hash.is_some() {
                    // Saturating: this runs before the owner-mode return, which nothing may fail.
                    key_in = key_in.saturating_add(capacity(i, Source::Input)?);
                }
            }
            Ok(())
        },
    )?;
    if owner_present {
        return Ok(()); // owner mode: the owner's own lock has authorised everything
    }
    if !session_present {
        // Neither owner nor key: only a well-formed deadline can authorise, and
        // only a return to the owner.
        let d = args.deadline.filter(|d| deadline_well_formed(*d)).ok_or(Error::NotAuthorized)?;
        return return_mode(&args, d, inputs);
    }

    // Session mode from here on. No rule below reads the deadline.

    // Tokens entering from this group (rule 6); with no token, rule 5 refuses any type.
    let token_in = group_tokens(&args)?;

    if args.min_interval > 0 {
        each(
            |i| since(i, Source::GroupInput),
            |_, since| {
                let relative_blocks = since & SINCE_FLAGS_MASK == SINCE_RELATIVE_BLOCKS;
                if !relative_blocks || since & SINCE_VALUE_MASK < args.min_interval {
                    return Err(Error::RateLimited);
                }
                Ok(())
            },
        )?;
    }

    let mut own_hash = [0u8; 32];
    syscalls::load_script_hash(&mut own_hash, 0)?;

    let mut spent: u64 = 0;
    each(
        |i| capacity(i, Source::GroupInput),
        |_, c| {
            spent = spent.checked_add(c).ok_or(Error::CapacityOverflow)?;
            Ok(())
        },
    )?;
    let mut change: u64 = 0;
    let mut change_cells = 0;
    let mut key_out: u64 = 0;
    let mut token_change: u128 = 0;
    let mut key_token_out: u128 = 0;
    each(
        |i| lock_hash(i, Source::Output),
        |i, lock| {
            if lock == own_hash {
                change_cells += 1;
                if change_cells > 1 {
                    return Err(Error::TooManyChangeCells);
                }
                match &args.token {
                    None if has_type(i, Source::Output)? => return Err(Error::TypedCell),
                    None => {}
                    Some(token) => match held(token, i, Source::Output)? {
                        Held::Untyped => {}
                        // Exactly the amount: no xUDT extension data in the change.
                        Held::Token { amount: Some(a), len: 16 } => token_change = a,
                        Held::Token { .. } => return Err(Error::TokenData),
                        Held::Other => return Err(Error::TypedCell),
                    },
                }
                change = change
                    .checked_add(capacity(i, Source::Output)?)
                    .ok_or(Error::CapacityOverflow)?;
            } else if let Some(recipient) = args.recipient_lock_hash {
                if lock == args.session_lock_hash {
                    key_out = key_out
                        .checked_add(capacity(i, Source::Output)?)
                        .ok_or(Error::CapacityOverflow)?;
                    if let Some(token) = &args.token {
                        match held(token, i, Source::Output)? {
                            Held::Token { amount: Some(a), .. } => {
                                key_token_out = key_token_out.checked_add(a).ok_or(Error::CapacityOverflow)?;
                            }
                            Held::Token { amount: None, .. } => return Err(Error::TokenData),
                            Held::Untyped | Held::Other => {}
                        }
                    }
                } else if lock != recipient && lock != args.owner_lock_hash {
                    return Err(Error::RecipientNotAllowed);
                } else {
                    // Paid plainly or in the token, never in a cell typed by a script the key controls.
                    let foreign = match &args.token {
                        None => has_type(i, Source::Output)?,
                        Some(token) => matches!(held(token, i, Source::Output)?, Held::Other),
                    };
                    if foreign {
                        return Err(Error::TypedCell);
                    }
                }
            }
            Ok(())
        },
    )?;
    if key_out > key_in {
        return Err(Error::KeyCellGrew);
    }
    // Topping the cell up (change > spent) is an outflow of zero.
    if spent.saturating_sub(change) > args.max_per_tx {
        return Err(Error::OutflowExceeded);
    }

    if let Some(token) = &args.token {
        if args.recipient_lock_hash.is_some() {
            // Tokens the key's own cells brought in, read only now, in session mode.
            // A malformed key-locked input counts as 0, which can only make this stricter.
            let mut key_token_in: u128 = 0;
            each(
                |i| lock_hash(i, Source::Input),
                |i, lock| {
                    if lock == args.session_lock_hash {
                        if let Held::Token { amount: Some(a), .. } = held(token, i, Source::Input)? {
                            key_token_in = key_token_in.checked_add(a).ok_or(Error::CapacityOverflow)?;
                        }
                    }
                    Ok(())
                },
            )?;
            if key_token_out > key_token_in {
                return Err(Error::KeyCellGrew);
            }
        }
        // As with capacity, a top-up (change > in) is an outflow of zero.
        if token_in.saturating_sub(token_change) > token.max_per_tx {
            return Err(Error::TokenOutflowExceeded);
        }
    }
    Ok(())
}
