// SPDX-License-Identifier: GPL-2.0-or-later
//! Fuse adjacent single-word transfers and their terminal block through blr.

use dolphin_web_compiler::CapacityError;
use region_optimizer::RegisterRun;

use crate::body::Body;
use crate::word_state::{LR, PAD, finish_return, guards, load, swap_word};

#[cfg(test)]
#[path = "register_run_tests.rs"]
mod tests;

type Result = core::result::Result<(), CapacityError>;

const MEM1_BYTES: u32 = 24 << 20;
const VECTOR: u8 = 59;
const BASE: u8 = 65;
const RAW: u8 = 66;

/// Offsets relative to the inserted prefix, excluding local declarations.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct RegisterRunCode {
    /// Number of initialized bytes. Refusal falls through at this offset.
    pub length: usize,
    /// Start of the five-byte padded immediate for the RAM base relocation.
    pub heap: usize,
    /// First instruction after the last refusal branch.
    pub hot: usize,
    /// Number of i32 scratch locals to append to the original frame.
    pub locals: u32,
}

/// Emit a guarded prefix at the first owner's sole body entry.
///
/// The host must verify consecutive, claimed single-entry integer owners
/// in one installed module with a common lifetime, heap and mode guards.
/// Each of the first `singles` owners transfers one word in one cycle and
/// falls through. The last owner charges the remaining transfers and blr
/// as a single block. Verify these boundaries, instructions and charges
/// against Dolphin before installation.
///
/// Insert inside the pinned $X, $L, $D shell after entry dispatch, with
/// locals 0 through 64 intact. Append the two i32 locals, relocate the
/// RAM constant and retain all original bodies, including the first one
/// immediately after this prefix. The host must verify the complete code
/// interval is in cached MEM1. The runtime must supply the standard MEM1
/// mapping and keep guest RAM separate from CPU state.
///
/// Returns `None` for invalid input or insufficient output space. Discard
/// any partial output on failure.
pub fn emit_register_run(
    words: &[u32],
    pc: u32,
    singles: usize,
    scratch: &mut [u8],
) -> Option<RegisterRunCode> {
    emit(words, pc, singles, scratch, false)
}

/// Emit the same guarded run as [`emit_register_run`] with SIMD byte swaps.
///
/// All scalar host requirements apply. The pinned frame also supplies
/// v128 scratch local 59. Only four adjacent private GPR slots may use
/// a vector access. Guest RAM retains one ordered 32-bit access per word.
pub fn emit_register_run_lanes(
    words: &[u32],
    pc: u32,
    singles: usize,
    scratch: &mut [u8],
) -> Option<RegisterRunCode> {
    emit(words, pc, singles, scratch, true)
}

fn emit(
    words: &[u32],
    pc: u32,
    singles: usize,
    scratch: &mut [u8],
    lanes: bool,
) -> Option<RegisterRunCode> {
    let run = RegisterRun::plan(words, singles)?;
    let size = 4 * words.len() as u32;
    pc.checked_add(size)?;
    if !pc.is_multiple_of(4) {
        return None;
    }

    let mut body = Body::new(scratch);
    body.bytes(&[2, 0x40]).ok()?; // block $original
    admission(&mut body, &run, pc, size).ok()?;
    let hot = body.len();
    body.bytes(&[0x41]).ok()?;
    let heap = body.len();
    body.bytes(PAD).ok()?;
    body.bytes(&[0x20, BASE, 0x6a, 0x21, BASE]).ok()?;
    transfers(&mut body, &run, lanes).ok()?;
    // Expiry takes $X before any return handling. Otherwise overwrite
    // local 63 and go through the original nested-return test on a miss.
    finish_return(&mut body, run.cycles() as i32).ok()?;
    Some(RegisterRunCode {
        length: body.len(),
        heap,
        hot,
        locals: 2,
    })
}

fn admission(body: &mut Body<'_>, run: &RegisterRun, pc: u32, size: u32) -> Result {
    // Every intermediate budget check must pass. Only the final original
    // block can exhaust the slice, after it has completed its blr.
    body.bytes(&[0x20, 58])?;
    body.constant(i32::from(run.singles()))?;
    body.bytes(&[0x4c, 0x0d, 0])?; // i32.le_s, br_if $original
    guards(body)?;

    // The terminal return must miss both its own fragment and this one.
    // Reject any return into the run before touching guest state.
    load(body, LR)?;
    body.bytes(&[0x41, 0x7c, 0x71])?; // LR & ~3
    body.constant(pc as i32)?;
    body.bytes(&[0x6b])?; // i32.sub
    body.constant(size as i32)?;
    body.bytes(&[0x49, 0x0d, 0])?; // i32.lt_u, br_if $original

    // Normalize the lowest guest EA to the cached view. A misaligned
    // offset rotates a set bit above the entire valid word range.
    load(body, gpr(11))?;
    body.constant(run.displacement() ^ i32::MIN)?;
    body.bytes(&[0x6a, 0x22, BASE, 0x41, 2, 0x78])?;
    body.constant((MEM1_BYTES / 4 - u32::from(run.words())) as i32)?;
    body.bytes(&[0x4b, 0x0d, 0])?; // i32.gt_u, br_if $original
    if run.stores() {
        // Exclude a write into any instruction, including the final blr.
        let (first, count) = overlapping_starts(pc, size, 4 * u32::from(run.words()));
        body.bytes(&[0x20, BASE])?;
        body.constant(first as i32)?;
        body.bytes(&[0x6b])?; // i32.sub
        body.constant(count as i32)?;
        body.bytes(&[0x49, 0x0d, 0])?; // i32.lt_u, br_if $original
    }
    Ok(())
}

// A store interval overlaps the code if its first byte lies in
// [code_start - (span - 1), code_end). Fold the views as Dolphin does
// for invalidation. Unsigned subtraction in Wasm handles a lower bound
// below zero because the checked RAM interval itself cannot wrap.
fn overlapping_starts(pc: u32, size: u32, span: u32) -> (u32, u32) {
    let start = pc & 0x01ff_ffff;
    (start.wrapping_sub(span - 1), size + span - 1)
}

fn gpr(register: u8) -> u32 {
    20 + 4 * u32::from(register)
}

fn transfers(body: &mut Body<'_>, run: &RegisterRun, lanes: bool) -> Result {
    // The plan excludes r11 as a destination. Keep one 32-bit transfer
    // per instruction in guest order. No helper or exit can intervene.
    let packed = if lanes { run.words() / 4 * 4 } else { 0 };
    for i in (0..packed).step_by(4) {
        let slot = gpr(run.first() + i);
        let offset = 4 * u32::from(i);
        if run.stores() {
            store_four(body, slot, offset)?;
        } else {
            load_four(body, slot, offset)?;
        }
    }
    for i in packed..run.words() {
        let slot = gpr(run.first() + i);
        let offset = 4 * u32::from(i);
        if run.stores() {
            body.bytes(&[0x20, BASE])?;
            load(body, slot)?;
            swap_word(body, RAW)?;
            body.memory(0x36, 2, offset)?;
        } else {
            body.bytes(&[0x20, 0, 0x20, BASE])?;
            body.load_word(offset)?;
            swap_word(body, RAW)?;
            body.memory(0x36, 2, slot)?;
        }
    }
    Ok(())
}

// Local 59 is first written after admission. Neither the budget exit
// nor the verified head miss and nested-return check read this scratch.
// Duplicate the vector for shuffle and reverse bytes within each word.
fn swap_four(body: &mut Body<'_>) -> Result {
    body.bytes(&[0x22, VECTOR, 0x20, VECTOR])?;
    body.bytes(&[
        0xfd, 0x0d, 3, 2, 1, 0, 7, 6, 5, 4, 11, 10, 9, 8, 15, 14, 13, 12,
    ])
}

fn store_four(body: &mut Body<'_>, slot: u32, offset: u32) -> Result {
    body.bytes(&[0x20, 0, 0xfd])?;
    body.memory(0x00, 2, slot)?; // v128.load from private GPR state
    swap_four(body)?;
    body.bytes(&[0x21, VECTOR])?;
    for lane in 0..4 {
        body.bytes(&[0x20, BASE, 0x20, VECTOR, 0xfd])?;
        body.memory(0x5a, 2, offset + 4 * u32::from(lane))?; // v128.store32_lane
        body.bytes(&[lane])?;
    }
    Ok(())
}

fn load_four(body: &mut Body<'_>, slot: u32, offset: u32) -> Result {
    // Each lane load pops the previous vector and one address, leaving
    // the new vector on top. Keep the state pointer below all four.
    body.bytes(&[0x20, 0])?;
    for _ in 0..4 {
        body.bytes(&[0x20, BASE])?;
    }
    body.bytes(&[0xfd])?;
    body.memory(0x5c, 2, offset)?; // v128.load32_zero
    for lane in 1..4 {
        body.bytes(&[0xfd])?;
        body.memory(0x56, 2, offset + 4 * u32::from(lane))?; // v128.load32_lane
        body.bytes(&[lane])?;
    }
    swap_four(body)?;
    body.bytes(&[0xfd])?;
    body.memory(0x0b, 2, slot) // v128.store to private GPR state
}
