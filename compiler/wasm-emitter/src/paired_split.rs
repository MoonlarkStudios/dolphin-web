// SPDX-License-Identifier: GPL-2.0-or-later
//! A standalone returning function with a private C++ fallback.

use dolphin_web_compiler::CapacityError;
use region_optimizer::PairedPath;

use super::{GQR, PAD, PairedCode, Result, check_stores, state_word, uncached, validate, write};
use crate::body::Body;
use crate::paired_guard;

const CALL_DEPTH: u32 = 84128;
const PC: u32 = 0;
const NPC: u32 = 4;
const DOWNCOUNT: u32 = 752;
const XER_SO_OV: u32 = 757;
const LR: u32 = 864;

/// Two pieces emitted consecutively in the same workspace.
pub struct PairedSplit {
    /// Length of the interpreter prefix to insert in the private C++ body.
    pub prefix: usize,
    /// Five-byte tail-call index in the standalone function.
    pub delegate: usize,
    /// Total output length. The interpreter site is relative to the private
    /// prefix. All remaining offsets are relative to the standalone function.
    pub code: PairedCode,
}

/// Emit a complete public function after the private entry prefix.
/// The host must verify the original return protocol and layout. Bind the
/// interpreter calls relative to the prefix and the FP calls relative to
/// the public body. The private function has no entry or public table slot.
/// Discard both output buffers on failure.
pub fn emit_paired_split(
    path: &PairedPath<'_>,
    pc: u32,
    scratch: &mut [u8],
    calls: &mut [u32],
) -> Option<PairedSplit> {
    validate(path, pc, calls)?;
    let (interpreter, fp) = calls.split_at_mut(path.words().len() - 1);
    let mut prefix = Body::new(scratch);
    let interpreted = uncached(&mut prefix, path, pc, interpreter).ok()?;
    let prefix = prefix.len();
    let mut body = Body::new(&mut scratch[prefix..]);
    enter(&mut body, pc).ok()?;
    check_stores(&mut body, path).ok()?;
    let (heap, hot, cold) = write(&mut body, path, pc, fp).ok()?;
    let delegate = leave(&mut body, pc, path.words().len() as i32).ok()?;
    Some(PairedSplit {
        prefix,
        delegate,
        code: PairedCode {
            length: prefix + body.len(),
            heap,
            hot,
            cold,
            interpreted,
        },
    })
}

fn enter(body: &mut Body<'_>, pc: u32) -> Result {
    // i32s through the budget in 58, SIMD scratch, i32s through RAM
    // in 65, FPRs in 66..97 and checked offsets in 98..127.
    body.bytes(&[5, 58, 0x7f, 4, 0x7b, 3, 0x7f, 32, 0x7b, 30, 0x7f])?;
    body.bytes(&[3, 0x40, 2, 0x40])?; // loop $repeat, block $delegate
    state_word(body, PC)?;
    body.constant(pc as i32)?;
    body.bytes(&[0x47, 0x0d, 0, 0x20, 0])?;
    body.memory(0x2d, 0, XER_SO_OV)?;
    body.bytes(&[0x41, 2, 0x71, 0x0d, 0])?;
    state_word(body, DOWNCOUNT)?;
    body.bytes(&[0x21, 58])?;
    state_word(body, paired_guard::GQR0)?;
    body.bytes(&[0x21, GQR])
}

fn leave(body: &mut Body<'_>, pc: u32, cycles: i32) -> core::result::Result<usize, CapacityError> {
    // Publish even on self-return. The next iteration can delegate, and
    // the private body must see the updated budget and both PCs.
    state_word(body, LR)?;
    body.bytes(&[0x41, 0x7c, 0x71, 0x21, 56])?;
    for offset in [PC, NPC] {
        body.bytes(&[0x20, 0, 0x20, 56])?;
        body.memory(0x36, 2, offset)?;
    }
    body.bytes(&[0x20, 0, 0x20, 58])?;
    body.constant(cycles)?;
    body.bytes(&[0x6b, 0x22, 58])?;
    body.memory(0x36, 2, DOWNCOUNT)?;
    body.bytes(&[0x20, 58, 0x41, 0, 0x4c, 4, 0x40, 0x41, 0, 0x0f, 0x0b])?;
    body.bytes(&[0x20, 56])?;
    body.constant(pc as i32)?;
    body.bytes(&[0x46, 0x0d, 1])?; // br_if $repeat
    state_word(body, CALL_DEPTH)?;
    body.bytes(&[4, 0x40, 0x41, 3, 0x0f, 0x0b, 0x0b])?; // nested return, end $delegate
    // A guard miss enters the original function at its original PC.
    // A completed depth-zero return necessarily misses its sole entry,
    // so its normal dispatch tail continues without replaying the guest.
    body.bytes(&[0x20, 0, 0x12])?;
    let delegate = body.len();
    body.bytes(PAD)?;
    body.bytes(&[0x0b, 0, 0x0b])?; // end $repeat, unreachable, end
    Ok(delegate)
}
