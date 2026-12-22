// SPDX-License-Identifier: GPL-2.0-or-later
//! Guarded reads from the offline probe's private MEM1 snapshot.
//!
//! The host supplies guest addresses, never a Wasm pointer. The state,
//! counters and window descriptor live below the fixed payload offset.
use dolphin_web_compiler::CapacityError;

use crate::body::Body;

const MEM1_START: i32 = 0x8000_0000_u32 as i32;
const MEM1_BYTES: i32 = 24 << 20;
const BASE_SLOT: i32 = 252 * 4;
const LENGTH_SLOT: i32 = 253 * 4;
const PAYLOAD: u32 = 1024;
const CAPACITY: i32 = (65536 - PAYLOAD) as i32;
const WIDTH: i32 = 4;

// Local 0 belongs to A and must survive a guard exit.
const ADDRESS: u8 = 1;
const BASE: u8 = 2;
const LENGTH: u8 = 3;
const OFFSET: u8 = 4;
const WORD: u8 = 5;
pub(crate) const FROM_A: u8 = WORD + 1;
pub(crate) const LOCAL_COUNT: u8 = FROM_A + 1;

/// Consume the effective address and leave a nonzero value on a miss.
/// Use unsigned differences so neither end of a range can wrap past a guard.
pub(crate) fn outside_window(body: &mut Body<'_>) -> Result<(), CapacityError> {
    body.bytes(&[0x21, ADDRESS])?;
    for (slot, local) in [(BASE_SLOT, BASE), (LENGTH_SLOT, LENGTH)] {
        body.constant(slot)?;
        body.load_word(0)?;
        body.bytes(&[0x21, local])?; // local.set
    }

    // Both the snapshot base and the effective address must be aligned.
    body.bytes(&[0x20, BASE, 0x20, ADDRESS, 0x72])?; // i32.or
    body.constant(WIDTH - 1)?;
    body.bytes(&[0x71])?; // i32.and

    // length - 4 > capacity - 4 also rejects lengths below four.
    body.bytes(&[0x20, LENGTH])?;
    body.constant(WIDTH)?;
    body.bytes(&[0x6b])?; // i32.sub
    body.constant(CAPACITY - WIDTH)?;
    body.bytes(&[0x4b, 0x72])?; // i32.gt_u, i32.or

    // base - MEM1_START > MEM1_BYTES - length rejects other mappings.
    body.bytes(&[0x20, BASE])?;
    body.constant(MEM1_START)?;
    body.bytes(&[0x6b])?;
    body.constant(MEM1_BYTES)?;
    body.bytes(&[0x20, LENGTH, 0x6b, 0x4b, 0x72])?;

    // Guard the entire word, including the final byte of an odd-sized window.
    body.bytes(&[0x20, ADDRESS, 0x20, BASE, 0x6b, 0x22, OFFSET])?; // local.tee
    body.bytes(&[0x20, LENGTH])?;
    body.constant(WIDTH)?;
    body.bytes(&[0x6b, 0x4b, 0x72])
}

/// Read the checked offset once, then swap the two pairs of alternating
/// bytes using opposite eight-bit rotations. Wasm loads are little-endian.
pub(crate) fn read_big_endian(body: &mut Body<'_>) -> Result<(), CapacityError> {
    body.bytes(&[0x20, OFFSET])?;
    body.load_word(PAYLOAD)?;
    body.bytes(&[0x22, WORD])?; // local.tee
    body.constant(8)?;
    body.bytes(&[0x77])?; // i32.rotl
    body.constant(0x00ff_00ff)?;
    body.bytes(&[0x71, 0x20, WORD])?;
    body.constant(8)?;
    body.bytes(&[0x78])?; // i32.rotr
    body.constant(0xff00_ff00_u32 as i32)?;
    body.bytes(&[0x71, 0x72]) // i32.and, i32.or
}
