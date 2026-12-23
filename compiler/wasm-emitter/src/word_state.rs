// SPDX-License-Identifier: GPL-2.0-or-later
//! Publish exceptions and return through the original Dolphin shell.

use crate::body::Body;
use dolphin_web_compiler::CapacityError;

type Result = core::result::Result<(), CapacityError>;

pub(super) const DOWNCOUNT: u32 = 752;
pub(super) const LR: u32 = 864;
pub(super) const PAD: &[u8] = &[0x80, 0x80, 0x80, 0x80, 0];

pub(super) fn load(body: &mut Body<'_>, offset: u32) -> Result {
    body.bytes(&[0x20, 0])?;
    body.load_word(offset)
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
