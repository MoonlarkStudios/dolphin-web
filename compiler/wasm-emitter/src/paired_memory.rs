// SPDX-License-Identifier: GPL-2.0-or-later
//! Direct memory operations for a guarded paired-single path. Each helper
//! consumes one checked absolute RAM address and leaves the stack empty.

use dolphin_web_compiler::CapacityError;

use crate::body::Body;

#[cfg(test)]
#[path = "paired_memory_tests.rs"]
mod tests;

const ADDRESS: u8 = 1;
const TEMP: u8 = 59;
const NONFINITE: u8 = 60;
const MAGNITUDE: u8 = 61;
const STORE_LOW: &[u8] = &[0xfd, 0x5b, 0, 0, 0]; // v128.store64_lane, unaligned

fn splat(body: &mut Body<'_>, bits: i32) -> Result<(), CapacityError> {
    body.constant(bits)?;
    body.bytes(&[0xfd, 0x11]) // i32x4.splat
}

// Reverse the bytes within each of the two low words, keeping lane order.
fn swap_pair(body: &mut Body<'_>) -> Result<(), CapacityError> {
    body.bytes(&[0x22, TEMP, 0x20, TEMP])?;
    body.bytes(&[
        0xfd, 0x0d, 3, 2, 1, 0, 7, 6, 5, 4, 8, 9, 10, 11, 12, 13, 14, 15,
    ])
}

/// Complete both lanes and exit to the enclosing cold suffix at depth zero
/// on either non-finite input. Only finite pairs continue into arithmetic.
pub(crate) fn load_pair(body: &mut Body<'_>, dst: u8) -> Result<(), CapacityError> {
    body.bytes(&[0x22, ADDRESS])?;
    body.bytes(&[0xfd, 0x5d, 0, 0])?; // v128.load64_zero, unaligned
    swap_pair(body)?;
    classify_pair(body)?;
    body.bytes(&[0x20, NONFINITE, 0xfd, 0x53, 0x04, 0x40])?; // any_true, if
    // EmitLoadPsqFloatPair rereads both words in order on NaN only.
    // They may have changed since the first load. Reclassify once.
    body.bytes(&[0x20, MAGNITUDE])?;
    splat(body, 0x7f80_0000)?;
    body.bytes(&[0xfd, 0x3b, 0xfd, 0x53, 0x04, 0x40])?;
    load_words(body, TEMP, 0, 4)?;
    classify_pair(body)?;
    body.bytes(&[0x0b])?;
    convert_nonfinite(body)?;
    body.bytes(&[0x21, dst, 0x0c, 1, 0x0b])?; // set destination, br to suffix, end
    body.bytes(&[0x20, TEMP, 0xfd, 0x5f, 0x21, dst]) // f64x2.promote_low_f32x4
}

// Inspect integer bits before promotion, which could quiet a signaling NaN.
fn classify_pair(body: &mut Body<'_>) -> Result<(), CapacityError> {
    body.bytes(&[0x22, TEMP])?;
    splat(body, i32::MAX)?;
    body.bytes(&[0xfd, 0x4e, 0x22, MAGNITUDE])?; // v128.and
    splat(body, 0x7f7f_ffff)?; // largest finite single
    body.bytes(&[0xfd, 0x3b, 0x21, NONFINITE]) // i32x4.gt_s
}

// Promote finite lanes normally, substituting +0 for exceptional lanes.
// In parallel, reconstruct infinities and NaNs as integers with their
// sign, quiet bit and entire payload intact. The two results are disjoint.
fn convert_nonfinite(body: &mut Body<'_>) -> Result<(), CapacityError> {
    body.bytes(&[0x20, TEMP, 0x20, NONFINITE, 0xfd, 0x4f, 0xfd, 0x5f])?;
    body.bytes(&[0x20, TEMP, 0x20, NONFINITE, 0xfd, 0x4e])?;
    // Put each exceptional word in the high half of a u64. The high
    // eight bytes of the original load64_zero and mask are still zero.
    body.bytes(&[0x22, TEMP, 0x20, TEMP])?;
    body.bytes(&[
        0xfd, 0x0d, 8, 9, 10, 11, 0, 1, 2, 3, 8, 9, 10, 11, 4, 5, 6, 7,
    ])?;
    // Shift the all-ones exponent and payload down three bits into their
    // double positions. The original high nibble supplies the sign and
    // the three extra exponent bits. The low word is zero before shifting.
    body.bytes(&[0x22, TEMP, 0x41, 3, 0xfd, 0xcd, 1, 0x20, TEMP])?;
    splat(body, 0xf000_0000_u32 as i32)?;
    body.bytes(&[0xfd, 0x4e, 0xfd, 0x50, 0xfd, 0x50])
}

// Extract a field from each raw f64 lane. Only the low word of each i64
// lane survives the final shuffle, so the upper word need not be masked.
fn field(body: &mut Body<'_>, src: u8, shift: u8, mask: i32) -> Result<(), CapacityError> {
    body.bytes(&[0x20, src, 0x41, shift, 0xfd, 0xcd, 1])?; // i64x2.shr_u
    splat(body, mask)?;
    body.bytes(&[0xfd, 0x4e])
}

/// Dolphin's ConvertToSingleFTZ truncates raw double bits, even for NaNs.
/// An exponent at most 896 leaves only the sign, including negative zero.
pub(crate) fn store_pair(body: &mut Body<'_>, src: u8) -> Result<(), CapacityError> {
    field(body, src, 32, 0xc000_0000_u32 as i32)?;
    field(body, src, 29, 0x3fff_ffff)?;
    body.bytes(&[0xfd, 0x50])?; // v128.or
    field(body, src, 32, i32::MIN)?;
    field(body, src, 52, 0x7ff)?;
    splat(body, 896)?;
    body.bytes(&[0xfd, 0x3b, 0xfd, 0x52])?; // i32x4.gt_s, v128.bitselect
    body.bytes(&[0x22, TEMP, 0x20, TEMP])?;
    body.bytes(&[0xfd, 0x0d, 3, 2, 1, 0, 11, 10, 9, 8, 0, 1, 2, 3, 4, 5, 6, 7])?;
    body.bytes(STORE_LOW)
}

// Read two big-endian words into the low half and retain the high half
// of the specified local. In a PSQ reread those high bytes are all zero.
fn load_words(body: &mut Body<'_>, keep: u8, first: u32, second: u32) -> Result<(), CapacityError> {
    body.bytes(&[0x20, ADDRESS])?;
    body.memory(0x28, 0, first)?;
    body.bytes(&[0xad, 0x20, ADDRESS])?; // i64.extend_i32_u, local.get
    body.memory(0x28, 0, second)?;
    body.bytes(&[0xad, 0x42, 32, 0x86, 0x84, 0xfd, 0x12])?; // combine and splat
    body.bytes(&[0x20, keep])?;
    body.bytes(&[
        0xfd, 0x0d, 3, 2, 1, 0, 7, 6, 5, 4, 24, 25, 26, 27, 28, 29, 30, 31,
    ])
}

/// Load PS0 without touching PS1. As in Dolphin's RAM path the low word
/// is read at EA+4 first and then the high word at EA.
pub(crate) fn load_double(body: &mut Body<'_>, dst: u8) -> Result<(), CapacityError> {
    body.bytes(&[0x21, ADDRESS])?;
    load_words(body, dst, 4, 0)?;
    body.bytes(&[0x21, dst])
}

/// Store PS0 as two words in Dolphin's order, high word first.
pub(crate) fn store_double(body: &mut Body<'_>, src: u8) -> Result<(), CapacityError> {
    body.bytes(&[0x22, ADDRESS, 0x20, src, 0x20, src])?;
    body.bytes(&[
        0xfd, 0x0d, 7, 6, 5, 4, 3, 2, 1, 0, 8, 9, 10, 11, 12, 13, 14, 15,
    ])?;
    body.bytes(&[0x22, TEMP, 0xfd, 0x1b, 0])?; // i32x4.extract_lane 0
    body.memory(0x36, 0, 0)?;
    body.bytes(&[0x20, ADDRESS, 0x20, TEMP, 0xfd, 0x1b, 1])?;
    body.memory(0x36, 0, 4)
}

/// Store the original value of GPR local 8..=39 before committing RA.
pub(crate) fn store_word(body: &mut Body<'_>, src: u8) -> Result<(), CapacityError> {
    body.bytes(&[0x20, src, 0x41, 8, 0x77])?; // i32.rotl
    body.constant(0x00ff_00ff)?;
    body.bytes(&[0x71, 0x20, src, 0x41, 8, 0x78])?; // i32.and, get source, i32.rotr
    body.constant(0xff00_ff00_u32 as i32)?;
    body.bytes(&[0x71, 0x72])?; // i32.and, i32.or
    body.memory(0x36, 0, 0)
}
