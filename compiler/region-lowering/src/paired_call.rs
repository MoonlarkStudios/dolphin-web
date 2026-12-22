// SPDX-License-Identifier: GPL-2.0-or-later
//! Locate a direct call after the caller flush and the depth cap.

use super::scan;
use crate::exits::FLUSH;
use crate::paired::return_protocol;

#[cfg(test)]
#[path = "paired_call_tests.rs"]
mod tests;

// Dispatch::parse checked the group types and the control flow. Pin the
// fields used by the inline code. Local 65, if present, is a saved MSR.
const FRAME: &[u8] = &[
    0x20, 0, 0x2d, 0, 0xf5, 5, 0x41, 2, 0x71, 4, 0x40, 0x41, 1, 0x0f, 0x0b, // SO
    0x20, 0, 0x28, 2, 0, 0x21, 56, 0x20, 0, 0x28, 2, 0, 0x21, 57, // PC and NPC
    0x20, 0, 0x28, 2, 0xf0, 5, 0x21, 58, // downcount
];
const FP_OFF: &[u8] = &[
    0x20, 0, 0x28, 2, 0xe0, 5, 0x41, 0x80, 0xc0, 0, 0x71, 0x45, 0x21, 64,
];

/// Publish five pairs for a direct bl with a forward resume.
///
/// The normal call may gate that branch on local 64 being zero. The
/// inlined path must test the same predicate before any side effects
/// and must leave local 64 untouched through the continuation.
///
/// The pairs are (insertion, call immediate), ($L depth, resume label),
/// (depth-cap tail-call immediate, exclusive block end), (budget br_if,
/// block start), (forwardable GPR mask, original last local group count).
/// Offsets refer to this exact input, before adding any locals. Nothing
/// is written on refusal. Rescan after changing the body or dispatcher.
///
/// The host must bind both call relocations to the expected target, verify
/// the source, hints, layout and joint ownership, and retain the original
/// path on any guard failure. The inserted code still needs the callee's
/// entry and memory checks. It must defer to the original when counting.
pub fn paired_call_slot(
    code: &[u8],
    block_pc: u32,
    target_pc: u32,
    continuation_pc: u32,
    out: &mut [u32],
) -> Option<usize> {
    let protocol = scan(code)?;
    let head = &protocol.head;
    let i = head.index(block_pc)?;
    let j = head.index(continuation_pc)?;
    let exit = protocol.exits[i];
    let call = exit.call?;
    if block_pc == 0
        || target_pc == 0
        || continuation_pc == 0
        || j <= i
        || call.target != target_pc
        || call.lr != continuation_pc
        // Input::call proved the exact br_if and loop fallback when
        // only the destination needs FP. Never accept a loop-only exit.
        || call.redispatch.is_some() != (!head.requires_fp(i) && head.requires_fp(j))
    {
        return None;
    }

    let frame = code.get(19..)?.strip_prefix(FRAME)?;
    if head.labels_end() != head.main_start() {
        frame.strip_prefix(FP_OFF)?;
        code.get(..head.main_start())?
            .strip_suffix(&[0x41, 1, 0x0f, 0x0b, 0x0b])?
            .strip_suffix(FLUSH)?;
    }
    // scan matched every depth access to the field in the miss handler.
    return_protocol(code.get(protocol.miss..)?)?;

    // The only path to this point paid the block charge, published the
    // caller frame and passed the depth cap. Skip the verified return_call,
    // its padded immediate and the closing end. A refusal falls directly
    // into the original depth increment, stats and call.
    let insert = call.cap + 7;
    let block = protocol.blocks[i];
    let mask = spilled(code.get(block.start..exit.budget)?)?;
    out.get_mut(..10)?.copy_from_slice(&[
        insert as u32,
        (call.invoke + 1) as u32,
        (head.len() - i) as u32,
        (j - i - 1) as u32,
        (call.cap + 1) as u32,
        block.end as u32,
        exit.budget as u32,
        block.start as u32,
        mask,
        u32::from(code[17]),
    ]);
    Some(5)
}

// Input::direct already verified the terminal NPC assignment, ascending
// dirty stores and signed charge on instruction boundaries. Only those
// contiguous stores establish equality. The charge and frame flush touch
// no GPRs, and the cap arm cannot reach the insertion.
fn spilled(prefix: &[u8]) -> Option<u32> {
    let charge = prefix.strip_suffix(&[0x6b, 0x22, 58, 0x41, 0, 0x4c])?;
    // Step past the final byte and any preceding LEB continuation bytes.
    let (_, mut before) = charge.split_last()?;
    while before.last()? & 0x80 != 0 {
        before = before.split_last()?.1;
    }
    let mut stores = before.strip_suffix(&[0x20, 57, 0x21, 56, 0x20, 58, 0x41])?;
    let mut mask = 0;
    for r in (0..32).rev() {
        let offset = 20 + 4 * r;
        let store = [0x20, 0, 0x20, 8 + r, 0x36, 2, offset, 1];
        if let Some(rest) = stores.strip_suffix(&store[..7 + usize::from(offset >= 128)]) {
            mask |= 1 << r;
            stores = rest;
        }
    }
    // An unfamiliar encoding of a verified store disables forwarding.
    Some(if stores.ends_with(&[0x21, 57, 0x1a]) {
        mask
    } else {
        0
    })
}
