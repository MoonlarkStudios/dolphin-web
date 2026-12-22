// SPDX-License-Identifier: GPL-2.0-or-later
//! A complete direct body and return inside Dolphin's one-entry dispatch loop.

use dolphin_web_compiler::CapacityError;
use powerpc_ir::{PairedAccess, PairedAccessKind};
use region_optimizer::PairedPath;

use crate::body::Body;
use crate::word_state::finish_return;
use crate::{paired_guard, paired_math, paired_memory};

#[cfg(test)]
#[path = "paired_body_tests.rs"]
mod tests;

#[path = "paired_split.rs"]
mod split;
pub use split::{PairedSplit, emit_paired_split};

#[path = "paired_inline.rs"]
mod inline;
pub use inline::{PairedInlineCode, PairedInlineSite, emit_paired_inline};

type Result = core::result::Result<(), CapacityError>;
const RAM: u8 = 65;
const GQR: u8 = 2;
const BASE: u8 = 98;
const SLOW: u8 = 7;
const FP: u8 = 66;
const GPR: u8 = 8;
const PAD: &[u8] = &[0x80, 0x80, 0x80, 0x80, 0];

#[derive(Clone, Copy)]
struct EntryLocals {
    address: u8,
    gqr: u8,
    ram: u8,
    forwarded: u32,
}

const DIRECT: EntryLocals = EntryLocals {
    address: 1,
    gqr: GQR,
    ram: RAM,
    forwarded: 0,
};

/// Relative offsets in a direct prefix. A failed entry predicate falls
/// through to the untouched original body. A late numerical exception
/// selects the FP helper for the remaining arithmetic in this activation.
pub struct PairedCode {
    /// Number of bytes to insert before the original expression.
    pub length: usize,
    /// Five-byte signed immediate for the current RAM base.
    pub heap: usize,
    /// Completed without entering the slow arithmetic mode.
    pub hot: usize,
    /// Completed in slow mode, after a non-finite load or a failed lane test.
    pub cold: usize,
    /// Interpreter arm for a cache-inhibited write with unusual width or alignment.
    pub interpreted: usize,
}

/// Compile a verified, unit-cycle block for the pinned FPRF-off, fused
/// player. The host supplies a matching guarded single-entry shell and
/// one `interpret` relocation per non-branch operation, followed by one
/// padded `fp` relocation per arithmetic operation. Append
/// i32 local 65, v128 locals 66..97 and i32 locals 98..127. Discard both
/// buffers on refusal.
pub fn emit_paired_body(
    path: &PairedPath<'_>,
    pc: u32,
    scratch: &mut [u8],
    calls: &mut [u32],
) -> Option<PairedCode> {
    validate(path, pc, calls)?;
    let mut body = Body::new(scratch);
    let (interpreter, fp) = calls.split_at_mut(path.words().len() - 1);
    let interpreted = uncached(&mut body, path, pc, interpreter).ok()?;
    body.bytes(&[2, 0x40]).ok()?; // $original
    let (heap, hot, cold) = write(&mut body, path, pc, fp).ok()?;
    finish_return(&mut body, path.words().len() as i32).ok()?;
    Some(PairedCode {
        length: body.len(),
        heap,
        hot,
        cold,
        interpreted,
    })
}

fn validate(path: &PairedPath<'_>, pc: u32, calls: &[u32]) -> Option<()> {
    if calls.len() != path.words().len() - 1 + path.region().arithmetic_count() {
        return None;
    }
    validate_path(path, pc)
}

fn validate_path(path: &PairedPath<'_>, pc: u32) -> Option<()> {
    // Keep all local indices within one unsigned LEB byte.
    if pc & 3 != 0
        || path.region().ranges().len() > usize::from(128 - BASE)
        || !paired_guard::supported(path.region())
    {
        return None;
    }
    pc.checked_add(4 * path.words().len() as u32)?;
    Some(())
}

// MMU::WriteToHardware duplicates the data and raises a PI interrupt
// for a narrow or misaligned cache-inhibited write. The pinned C++ RAM
// path cannot handle this case either. Route the whole block through
// Dolphin before it can have effects. The LR return is still direct.
fn uncached(
    body: &mut Body<'_>,
    path: &PairedPath<'_>,
    pc: u32,
    calls: &mut [u32],
) -> core::result::Result<usize, CapacityError> {
    state_word(body, paired_guard::GQR0)?;
    body.bytes(&[0x21, GQR])?;
    body.bytes(&[2, 0x40, 2, 0x40])?; // $ordinary, $interpret
    // A pre-existing DSI, alignment or program fault must reach the
    // original block. An added helper might consume it at an earlier PC.
    state_word(body, 748)?;
    body.constant(0xa8)?;
    body.bytes(&[0x71, 0x0d, 1])?; // br_if $ordinary, whose guard rejects it
    check_stores(body, path)?;
    body.bytes(&[0x0c, 1, 0x0b])?;
    let start = body.len();
    for (i, call) in calls.iter_mut().enumerate() {
        crate::word_state::interpret(body, pc + 4 * i as u32, path.words()[i], i as i32 + 1, call)?;
    }
    finish_return(body, path.words().len() as i32)?;
    Ok(start)
}

// Branch to the innermost label before any guest effect on a suspect
// store. The split body delegates to the same checked interpreter path.
fn check_stores(body: &mut Body<'_>, path: &PairedPath<'_>) -> Result {
    guard_stores(body, path, DIRECT)
}

fn guard_stores(body: &mut Body<'_>, path: &PairedPath<'_>, locals: EntryLocals) -> Result {
    for access in path.region().accesses() {
        if !matches!(
            access.kind,
            PairedAccessKind::PsqStore | PairedAccessKind::StoreWordUpdate
        ) {
            continue;
        }
        effective(body, access, locals.forwarded)?;
        body.bytes(&[0x22, locals.address])?;
        body.constant(0x4000_0000)?;
        body.bytes(&[0x6a])?;
        body.constant(24 << 20)?;
        body.bytes(&[0x49, 0x20, locals.address, 0x41, 3, 0x71])?;
        if access.kind == PairedAccessKind::PsqStore {
            body.bytes(&[0x20, locals.gqr])?;
            body.bytes(&[0x41, 7, 0x71, 0x72])?;
        }
        body.bytes(&[0x45, 0x45, 0x71, 0x0d, 0])?;
    }
    Ok(())
}

fn write(
    body: &mut Body<'_>,
    path: &PairedPath<'_>,
    pc: u32,
    calls: &mut [u32],
) -> core::result::Result<(usize, usize, usize), CapacityError> {
    write_with_locals(body, path, pc, calls, DIRECT)
}

fn write_with_locals(
    body: &mut Body<'_>,
    path: &PairedPath<'_>,
    pc: u32,
    calls: &mut [u32],
    locals: EntryLocals,
) -> core::result::Result<(usize, usize, usize), CapacityError> {
    body.bytes(&[0x20, locals.gqr, 0x45])?;
    paired_guard::ranges(body, path.region(), Some(BASE), locals.forwarded)?;
    body.bytes(&[0x45, 0x0d, 0])?;
    // Dolphin's outer dispatch owns MMU, IR/DR, FE/trap and XER gates.
    // Check FP, endian mode, LSQE, rounding and any pre-existing fault
    // that an additional arithmetic helper could otherwise consume.
    for (offset, mask, expected) in [
        (736, 0x2001, 0x2000),
        (4512, i32::MIN, i32::MIN),
        (740, 3, 0),
        (748, 0xa8, 0),
    ] {
        state_word(body, offset)?;
        body.constant(mask)?;
        body.bytes(&[0x71])?;
        body.constant(expected)?;
        body.bytes(&[0x47, 0x0d, 0])?;
    }
    body.bytes(&[0x41])?;
    let heap = body.len();
    body.bytes(PAD)?;
    body.bytes(&[0x21, locals.ram, 0x41, 0, 0x21, SLOW])?;
    for r in registers(path.gpr_inputs() & !locals.forwarded) {
        state_word(body, 20 + 4 * u32::from(r))?;
        body.bytes(&[0x21, GPR + r])?;
    }
    // Read full pairs before any store, including PS1 for a partial lfd.
    for r in registers(path.fpr_outputs()) {
        reload(body, r)?;
    }
    body.bytes(&[2, 0x40, 2, 0x40])?; // $finish, $halt
    operations(body, path, pc, calls, locals.ram)?;
    body.bytes(&[0x0c, 1, 0x0b])?; // br $finish, end $halt
    // A halting helper has set the exception PC and charged the prefix.
    flush(body, path)?;
    body.bytes(&[0x41, 2, 0x0f, 0x0b])?; // return 2, end $finish
    body.bytes(&[0x20, SLOW, 4, 0x40])?;
    let cold = body.len();
    body.bytes(&[0x05])?;
    let hot = body.len();
    body.bytes(&[0x0b])?;
    flush(body, path)?;
    Ok((heap, hot, cold))
}

fn operations(
    body: &mut Body<'_>,
    path: &PairedPath<'_>,
    pc: u32,
    calls: &mut [u32],
    ram: u8,
) -> Result {
    let mut accesses = path.region().accesses().iter();
    let mut imports = calls.iter_mut();
    for (i, &word) in path.words().iter().enumerate() {
        let dst = ((word >> 21) & 31) as u8;
        let base = ((word >> 16) & 31) as u8;
        let opcode = word >> 26;
        match opcode {
            4 => {
                let at = imports.next().ok_or(CapacityError::Workspace)?;
                math(body, word, pc + 4 * i as u32, i as i32 + 1, at)?;
            }
            14 | 15 => {
                let delta = if opcode == 14 {
                    i32::from(word as i16)
                } else {
                    (word << 16) as i32
                };
                update(body, base, dst, delta)?;
            }
            19 => break,
            _ => {
                let access = accesses.next().ok_or(CapacityError::Workspace)?;
                address(body, path, access, ram)?;
                match opcode {
                    37 => {
                        paired_memory::store_word(body, GPR + dst)?;
                        update(body, base, base, i32::from(word as i16))?;
                    }
                    50 => paired_memory::load_double(body, FP + dst)?,
                    54 => {
                        if path.fpr_outputs() & (1 << dst) == 0 {
                            reload(body, dst)?;
                        }
                        paired_memory::store_double(body, FP + dst)?;
                    }
                    56 => {
                        body.bytes(&[0x21, 1, 2, 0x40, 2, 0x40, 0x20, 1])?;
                        paired_memory::load_pair(body, FP + dst)?;
                        body.bytes(&[0x0c, 1, 0x0b, 0x41, 1, 0x21, SLOW, 0x0b])?;
                    }
                    60 => paired_memory::store_pair(body, FP + dst)?,
                    _ => return Err(CapacityError::Workspace),
                }
            }
        }
    }
    Ok(())
}

fn update(body: &mut Body<'_>, base: u8, dst: u8, delta: i32) -> Result {
    if base != 0 {
        body.bytes(&[0x20, GPR + base])?;
    }
    body.constant(delta)?;
    if base != 0 {
        body.bytes(&[0x6a])?;
    }
    body.bytes(&[0x21, GPR + dst])
}

// The range check proves that all bytes stay inside one MEM1 alias.
// Use the same normalized base even after local updates or FP helpers.
fn address(body: &mut Body<'_>, path: &PairedPath<'_>, access: &PairedAccess, ram: u8) -> Result {
    let (index, range) = path
        .region()
        .ranges()
        .iter()
        .enumerate()
        .find(|(_, range)| range.root == access.root)
        .ok_or(CapacityError::Workspace)?;
    body.bytes(&[0x20, ram, 0x20, BASE + index as u8, 0x6a])?;
    let delta = access.offset.wrapping_sub(range.minimum);
    if delta != 0 {
        body.constant(delta)?;
        body.bytes(&[0x6a])?;
    }
    Ok(())
}

fn effective(body: &mut Body<'_>, access: &PairedAccess, forwarded: u32) -> Result {
    if access.root.is_some() {
        paired_guard::root(body, access.root, forwarded)?;
        if access.offset != 0 {
            body.constant(access.offset)?;
            body.bytes(&[0x6a])?;
        }
    } else {
        body.constant(access.offset)?;
    }
    Ok(())
}

fn math(body: &mut Body<'_>, word: u32, pc: u32, cycles: i32, call: &mut u32) -> Result {
    body.bytes(&[2, 0x40, 2, 0x40, 0x20, SLOW, 0x0d, 0])?; // $done, $helper
    paired_math::arithmetic(body, word)?;
    body.bytes(&[0x0c, 1, 0x0b, 0x41, 1, 0x21, SLOW])?;
    // The helper can preserve D on an exception. Materialize all of its
    // inputs and D once, even if D aliases an input. It never changes GPRs.
    let reg = |shift: u32| 1u32 << ((word >> shift) & 31);
    let inputs = reg(16) | reg(6) | if word & 4 != 0 { reg(11) } else { 0 };
    for r in registers(inputs | reg(21)) {
        spill(body, r)?;
    }
    body.bytes(&[0x20, 0, 0x20, 58])?;
    body.memory(0x36, 2, 752)?;
    body.bytes(&[0x20, 0])?;
    body.constant(word as i32)?;
    body.constant(pc as i32)?;
    body.constant(cycles)?;
    body.bytes(&[0x41, 0, 0x10])?;
    *call = body.len() as u32;
    body.bytes(PAD)?;
    state_word(body, 752)?;
    body.bytes(&[0x21, 58])?;
    reload(body, ((word >> 21) & 31) as u8)?;
    body.bytes(&[0x0d, 1, 0x0b]) // br_if $halt, end $done
}

fn registers(mask: u32) -> impl Iterator<Item = u8> {
    (0..32).filter(move |&r| mask & (1 << r) != 0)
}

fn state_word(body: &mut Body<'_>, offset: u32) -> Result {
    body.bytes(&[0x20, 0])?;
    body.load_word(offset)
}

fn reload(body: &mut Body<'_>, r: u8) -> Result {
    body.bytes(&[0x20, 0, 0xfd])?;
    body.memory(0, 3, 160 + 16 * u32::from(r))?;
    body.bytes(&[0x21, FP + r])
}

fn spill(body: &mut Body<'_>, r: u8) -> Result {
    body.bytes(&[0x20, 0, 0x20, FP + r, 0xfd])?;
    body.memory(0x0b, 3, 160 + 16 * u32::from(r))
}

fn flush(body: &mut Body<'_>, path: &PairedPath<'_>) -> Result {
    for r in registers(path.gpr_outputs()) {
        body.bytes(&[0x20, 0, 0x20, GPR + r])?;
        body.memory(0x36, 2, 20 + 4 * u32::from(r))?;
    }
    for r in registers(path.fpr_outputs()) {
        spill(body, r)?;
    }
    Ok(())
}
