// SPDX-License-Identifier: GPL-2.0-or-later
//! Guard one group of cached word loads in a Dolphin region.

use dolphin_web_compiler::CapacityError;
use powerpc_ir::LoadGroup;

use crate::body::Body;

#[cfg(test)]
#[path = "load_group_tests.rs"]
mod tests;

const MEM1_BYTES: i32 = 24 << 20;
const VIEW_MASK: i32 = 0xbfff_ffff_u32 as i32;
const WIDTH: i32 = 4;

/// Emit a prefix ending at `else` and return its length and the offset
/// of the first instruction inside the fast arm. On insufficient space
/// discard partial output and return `None`.
///
/// The caller must verify the cached GPR locals and original accesses,
/// relocate the padded RAM base constant at byte 1, then append the exact
/// original group and `end`. Both arms leave the operand stack unchanged.
/// The enclosing Dolphin block still owns GPR writeback and cycle charges.
pub fn emit_load_group(group: &LoadGroup, scratch: &mut [u8]) -> Option<(usize, usize)> {
    let mut body = Body::new(scratch);
    let hot = write(&mut body, group).ok()?;
    Some((body.len(), hot))
}

fn write(body: &mut Body<'_>, group: &LoadGroup) -> Result<usize, CapacityError> {
    let base = 8 + group.base().index();
    let low = i32::from(group.minimum());
    let span = i32::from(group.maximum()) - low;

    // Store the relocated RAM base in local 1. The first original access
    // overwrites locals 1 and 3 before use. A helper can leave 2 untouched.
    body.bytes(&[0x41, 0x80, 0x80, 0x80, 0x80, 0, 0x21, 1])?;
    body.bytes(&[0x20, base])?;
    body.constant(low)?;
    body.bytes(&[0x6a])?; // wrapping effective address of the lowest word
    body.constant(i32::MIN)?;
    body.bytes(&[0x73])?;
    body.constant(VIEW_MASK)?;
    body.bytes(&[0x71, 0x22, 3])?; // normalized offset for either MEM1 alias

    // A passing lowest address leaves room through the last byte of the
    // highest word. No displacement in this interval can change aliases.
    body.constant(MEM1_BYTES - span - WIDTH)?;
    body.bytes(&[0x4d, 0x04, 0x40])?; // i32.le_u, if
    let hot = body.len();
    body.bytes(&[0x20, 1, 0x20, 3, 0x6a, 0x21, 1])?;
    let mut last = low;
    for load in group.loads() {
        last = i32::from(load.displacement);
        body.bytes(&[0x20, 1])?;
        body.memory(0x28, 0, (last - low) as u32)?; // unaligned i32.load
        swap(body)?;
        body.bytes(&[0x21, 8 + load.destination.index()])?;
    }

    // Restore the scratch values of the last access in program order.
    // Its raw little-endian word is still in local 2.
    body.bytes(&[0x20, base])?;
    body.constant(last)?;
    body.bytes(&[0x6a, 0x21, 1])?;
    if last != low {
        body.bytes(&[0x20, 3])?;
        body.constant(last - low)?;
        body.bytes(&[0x6a, 0x21, 3])?;
    }
    body.bytes(&[0x05])?;
    Ok(hot)
}

// Keep the native word and leave the guest value on the operand stack.
fn swap(body: &mut Body<'_>) -> Result<(), CapacityError> {
    body.bytes(&[0x22, 2])?;
    body.constant(8)?;
    body.bytes(&[0x77])?; // i32.rotl
    body.constant(0x00ff_00ff)?;
    body.bytes(&[0x71, 0x20, 2])?;
    body.constant(8)?;
    body.bytes(&[0x78])?; // i32.rotr
    body.constant(0xff00_ff00_u32 as i32)?;
    body.bytes(&[0x71, 0x72])
}
