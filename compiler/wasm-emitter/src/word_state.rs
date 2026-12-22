// SPDX-License-Identifier: GPL-2.0-or-later
//! Shared state and instruction sequences for guarded word functions.

use crate::body::Body;
use crate::fragment::CR;
use dolphin_web_compiler::CapacityError;

type Result = core::result::Result<(), CapacityError>;

pub(super) const PC: u32 = 0;
pub(super) const NPC: u32 = 4;
pub(super) const MSR: u32 = 736;
pub(super) const EXCEPTIONS: u32 = 748;
pub(super) const DOWNCOUNT: u32 = 752;
pub(super) const XER_SO_OV: u32 = 757;
pub(super) const LR: u32 = 864;
pub(super) const CALL_DEPTH: u32 = 84128;
pub(super) const PAD: &[u8] = &[0x80, 0x80, 0x80, 0x80, 0];

pub(super) fn load(body: &mut Body<'_>, offset: u32) -> Result {
    body.bytes(&[0x20, 0])?;
    body.load_word(offset)
}

pub(super) fn guards(body: &mut Body<'_>) -> Result {
    // Lazy CR requires SO clear. Require translated big-endian memory and
    // let Dolphin own pending DSI, alignment and program faults. This path
    // cannot modify any mode bits or create new faults after both checks.
    body.bytes(&[0x20, 0])?;
    body.memory(0x2d, 0, XER_SO_OV)?;
    body.bytes(&[0x41, 2, 0x71, 0x0d, 0])?;
    load(body, MSR)?;
    body.bytes(&[0x41, 0x31, 0x71, 0x41, 0x30, 0x47, 0x0d, 0])?;
    load(body, EXCEPTIONS)?;
    body.constant(0xa8)?;
    body.bytes(&[0x71, 0x0d, 0])
}

// Swap a word at the top of the stack using one temporary local.
pub(super) fn swap_word(body: &mut Body<'_>, raw: u8) -> Result {
    body.bytes(&[0x22, raw, 0x41, 8, 0x77])?; // rotl 8
    body.constant(0x00ff_00ff)?;
    body.bytes(&[0x71, 0x20, raw, 0x41, 8, 0x78])?; // rotr 8
    body.constant(0xff00_ff00_u32 as i32)?;
    body.bytes(&[0x71, 0x72])
}

// Consume a state pointer and two extended operands, leaving their
// difference in the specified i64 local for the following branch.
pub(super) fn lazy_cr(body: &mut Body<'_>, diff: u8, field: u8) -> Result {
    // Same lazy field as EmitLazyCrFieldTail. Clear SO at bit 59 and
    // set bit 63 on equality so GT consumers cannot treat zero as positive.
    body.bytes(&[
        0x7d, 0x22, diff, // i64.sub, tee
        0x42, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x77, 0x83, 0x20, diff, 0x50, 0xad,
        0x42, 63, 0x86, 0x84,
    ])?;
    body.memory(0x37, 3, CR + 8 * u32::from(field))
}

// Make the current PC and remaining budget visible to Dolphin. A helper
// handling an exception charges the cumulative prefix including this op.
pub(super) fn interpret(
    body: &mut Body<'_>,
    pc: u32,
    word: u32,
    cycles: i32,
    call: &mut u32,
) -> Result {
    body.bytes(&[0x20, 0, 0x20, 58])?;
    body.memory(0x36, 2, DOWNCOUNT)?;
    body.bytes(&[0x20, 0])?;
    body.constant(pc as i32)?;
    body.constant(word as i32)?;
    body.constant(1)?; // publish the current PC before interpreting
    body.constant(cycles)?;
    body.bytes(&[0x10])?;
    *call = body.len() as u32;
    body.bytes(PAD)?;
    body.bytes(&[4, 0x40, 0x41, 2, 0x0f, 0x0b])?;
    load(body, DOWNCOUNT)?;
    body.bytes(&[0x21, 58])?;
    Ok(())
}

// Emit a plain blr from a guarded prefix inside a one-entry Dolphin shell.
pub(super) fn finish_return(body: &mut Body<'_>, cycles: i32) -> Result {
    load(body, LR)?;
    body.bytes(&[0x41, 0x7c, 0x71, 0x22, 57, 0x21, 56, 0x20, 58])?;
    body.constant(cycles)?;
    // One charge. From $original the existing $D, $L and $X are at
    // depths 1, 2 and 3. Budget exhaustion takes priority over return.
    body.bytes(&[
        0x6b, 0x22, 58, 0x41, 0, 0x4c, 0x0d, 3, 0x41, 1, 0x21, 63, 0x0c, 2, 0x0b,
    ])
}
