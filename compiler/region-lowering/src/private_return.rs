// SPDX-License-Identifier: GPL-2.0-or-later
//! Verify the positive-budget return path of a single-entry callee.

use super::scan;
use crate::decode::instructions;
use crate::exits::FLUSH;
use crate::paired::return_protocol;

#[cfg(test)]
#[path = "private_return_tests.rs"]
mod tests;

// Dispatch::parse checks the first eight local groups and the FP dispatch
// map. Pin the final group and every state offset read by the FP frame.
const FP_FRAME: &[u8] = &[
    2, 0x7f, // returning and FP off, no saved MSR
    0x20, 0, 0x2d, 0, 0xf5, 5, 0x41, 2, 0x71, 4, 0x40, 0x41, 1, 0x0f, 0x0b, // SO
    0x20, 0, 0x28, 2, 0, 0x21, 56, 0x20, 0, 0x28, 2, 0, 0x21, 57, // PC and NPC
    0x20, 0, 0x28, 2, 0xf0, 5, 0x21, 58, // downcount
    0x20, 0, 0x28, 2, 0xe0, 5, 0x41, 0x80, 0xc0, 0, 0x71, 0x45, 0x21, 64, // MSR.FP off
];

/// Return the byte offset immediately after the signed budget branch of
/// an unconditional, unlinked LR return. Helper halts and exhausted calls
/// leave the function before this point.
///
/// The host must bind this exact unassembled body, its relocations and the
/// sole entry to the callee. The inserted path must compare the actual PC
/// with the continuation and preserve the original return on a mismatch.
/// A matching continuation necessarily misses the callee's dispatch map.
#[must_use]
pub fn private_return_slot(code: &[u8], entry: u32, continuation: u32) -> Option<usize> {
    if entry == 0 || continuation == 0 || entry == continuation || (entry | continuation) & 3 != 0 {
        return None;
    }
    let protocol = scan(code)?;
    let head = &protocol.head;
    if head.entries() != [entry] {
        return None;
    }
    if head.requires_fp(0) {
        code.get(17..)?.strip_prefix(FP_FRAME)?;
        code.get(..head.main_start())?
            .strip_suffix(&[0x41, 1, 0x0f, 0x0b, 0x0b])?
            .strip_suffix(FLUSH)?;
    } else {
        head.integer_frame(code)?;
    }
    return_protocol(code.get(protocol.miss..)?)?;

    // Input::indirect proves the masked LR target, ordered dirty stores,
    // PC = NPC and the signed charge. Class 6 also covers conditional
    // bclr. Only blr sets returning to one without a fallthrough test.
    let exit = protocol.exits[0];
    if exit.bin != 6
        || exit.call.is_some()
        || code.get(exit.budget..protocol.blocks[0].end)? != [0x0d, 2, 0x41, 1, 0x21, 63, 0x0c, 1]
    {
        return None;
    }
    check_early_exits(code, protocol.blocks[0].start, exit.budget)?;
    Some(exit.budget + 2)
}

// A private caller can distinguish its successful resume from ordinary
// statuses only if no earlier path can return an arbitrary i32. The head,
// budget and miss paths are proven separately by the frame and tail checks.
fn check_early_exits(code: &[u8], start: usize, budget: usize) -> Option<()> {
    let mut depth = 0usize;
    let mut previous = [start; 2];
    for item in instructions(code)? {
        let op = item.ok()?;
        if op.start < start {
            continue;
        }
        if op.start >= budget {
            return (op.start == budget && depth == 0).then_some(());
        }
        match op.opcode {
            2..=4 => depth += 1,
            0x0b => depth = depth.checked_sub(1)?,
            0x0c | 0x0d => {
                // Only local control flow may branch before the charge.
                // Beyond these labels lie $D, $L, $X and the function.
                let [_, label] = code[op.start..op.end] else {
                    return None;
                };
                if usize::from(label) >= depth {
                    return None;
                }
            }
            0x0e | 0x12 => return None, // br_table or return_call
            // EmitImportedHaltCheck: if void, i32.const 2, return, end.
            // Start two decoded instructions back to exclude bytes
            // embedded in an immediate that merely resemble this test.
            0x0f if code.get(previous[0]..=op.end)? != [4, 0x40, 0x41, 2, 0x0f, 0x0b] => {
                return None;
            }
            _ => {}
        }
        previous = [previous[1], op.start];
    }
    None
}
