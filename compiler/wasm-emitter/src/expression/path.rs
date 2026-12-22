// SPDX-License-Identifier: GPL-2.0-or-later
//! Inline one integer successor without changing its ordinary dispatch entry.

use dolphin_web_compiler::CapacityError;
use powerpc_ir::{IntegerBlock, IntegerExit, Operand};

use super::{evaluate, flush, select_npc};
use crate::body::Body;

/// Return the numbers of GPR reloads and intermediate stores avoided when
/// the first expression flows into the second. A register read and then
/// overwritten can contribute to both counts. Reachability is independent.
#[must_use]
pub fn expression_overlap(first: &IntegerBlock, second: &IntegerBlock) -> (u32, u32) {
    let (inputs, writes) = usage(first);
    let (needed, overwritten) = usage(second);
    (
        ((inputs | writes) & needed).count_ones(),
        (writes & overwritten).count_ones(),
    )
}

// Read operands before the destination, including for an in-place update.
// A comparison can make an otherwise unused GPR available to the next block.
fn usage(block: &IntegerBlock) -> (u32, u32) {
    let mask = |operand| match operand {
        Operand::Register(reg) => 1u32 << reg.index(),
        Operand::Constant(_) => 0,
    };
    let mut inputs = 0;
    let mut writes = 0;
    for op in block.operations() {
        inputs |= (mask(op.left) | mask(op.right)) & !writes;
        writes |= 1 << op.destination.index();
    }
    if let Some(cmp) = block.comparison() {
        inputs |= (mask(Operand::Register(cmp.left)) | mask(cmp.right)) & !writes;
    }
    (inputs, writes)
}

/// Replace only the first expression in the pinned Dolphin region frame.
/// Return the byte length and the offset of the first instruction inside
/// the inlined arm. On an unrelated or self edge, or insufficient scratch,
/// return `None` and discard any partial output.
///
/// The caller must verify both blocks and the ungated direct transfer.
/// Keep the second block's cold entry. The first block's original suffix
/// must still copy NPC to PC, charge the first block once, check for expiry,
/// and dispatch any selected PC through the original guards.
pub fn emit_expression_path(
    first: &IntegerBlock,
    second: &IntegerBlock,
    scratch: &mut [u8],
) -> Option<(usize, usize)> {
    let target = second.start();
    if first.start() == target {
        return None;
    }
    let check_pc = match first.exit() {
        IntegerExit::Jump(pc) if pc == target => false,
        IntegerExit::Conditional {
            taken, fallthrough, ..
        } if taken == target || fallthrough == target => taken != fallthrough,
        _ => return None,
    };
    let mut body = Body::new(scratch);
    let inline = write_path(&mut body, first, second, check_pc).ok()?;
    Some((body.len(), inline))
}

fn write_path(
    body: &mut Body<'_>,
    first: &IntegerBlock,
    second: &IntegerBlock,
    check_pc: bool,
) -> Result<usize, CapacityError> {
    let mut ready = 0;
    let dirty = evaluate(body, first, &mut ready)?;
    select_npc(body, first)?;

    // Test the original wrapping subtraction without committing it.
    // Comparing the input budget directly would differ on signed overflow.
    body.bytes(&[0x20, 58])?;
    body.constant(first.cycles() as i32)?;
    body.bytes(&[0x6b, 0x41, 0, 0x4a])?; // i32.sub, i32.const 0, i32.gt_s
    if check_pc {
        body.bytes(&[0x20, 57])?;
        body.constant(second.start() as i32)?;
        body.bytes(&[0x46, 0x71])?; // i32.eq, i32.and
    }
    body.bytes(&[0x04, 0x40])?;
    let inline = body.len();

    // No helpers or early exits can observe the order of the two charges.
    // The surrounding suffix still subtracts the first block's cycles.
    body.bytes(&[0x20, 58])?;
    body.constant(second.cycles() as i32)?;
    body.bytes(&[0x6b, 0x21, 58])?;
    let mut extra = evaluate(body, second, &mut ready)?;
    select_npc(body, second)?;

    // The shared stores read the latest locals on either path. Only
    // registers first dirtied in the successor need conditional stores.
    for (slot, prior) in extra.iter_mut().zip(dirty) {
        if prior.is_some() {
            *slot = None;
        }
    }
    flush(body, extra)?;
    body.bytes(&[0x0b])?;
    flush(body, dirty)?;
    Ok(inline)
}
