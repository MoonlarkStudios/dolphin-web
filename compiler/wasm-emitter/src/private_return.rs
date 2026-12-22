// SPDX-License-Identifier: GPL-2.0-or-later
//! Pass the remaining budget directly to one verified local caller.

use crate::body::Body;
use crate::word_state::{CALL_DEPTH, DOWNCOUNT, NPC, PC, load};
use dolphin_web_compiler::CapacityError;

#[cfg(test)]
#[path = "private_return_tests.rs"]
mod tests;

/// Emit paired insertions for a private callee and its ordinary call site.
///
/// The host must prove the continuation misses every internal callee label,
/// normal statuses are nonnegative, and only the selected call can enter
/// this copy. Keep the public callee for the depth cap and all other calls.
///
/// Insert the callee bytes after an unconditional return's signed budget
/// check, before setting the returning flag. Insert the caller bytes after
/// the depth decrement and `local.tee 3`, with the status still on the stack.
/// These bytes open an else arm for the original status checks and frame
/// reload. Close it just after `local.set 58`, before the continuation.
///
/// Return the callee and caller byte counts. Discard both buffers on refusal.
pub fn emit_private_return(
    continuation: u32,
    callee: &mut [u8],
    caller: &mut [u8],
) -> Option<(usize, usize)> {
    if continuation == 0 || continuation & 3 != 0 {
        return None;
    }
    let mut callee = Body::new(callee);
    let mut caller = Body::new(caller);
    finish(&mut callee, continuation).ok()?;
    resume(&mut caller, continuation).ok()?;
    Some((callee.len(), caller.len()))
}

fn finish(body: &mut Body<'_>, continuation: u32) -> Result<(), CapacityError> {
    body.bytes(&[0x20, 56])?;
    body.constant(continuation as i32)?;
    body.bytes(&[0x46])?; // pc == continuation
    load(body, CALL_DEPTH)?;
    body.bytes(&[0x41, 0, 0x47, 0x71, 0x04, 0x40])?; // and depth != 0
    // The original signed budget check guarantees local 58 is positive.
    body.bytes(&[0x41, 0, 0x20, 58, 0x6b, 0x0f, 0x0b]) // return -downcount
}

fn resume(body: &mut Body<'_>, continuation: u32) -> Result<(), CapacityError> {
    body.bytes(&[0x41, 0, 0x48, 0x04, 0x40])?; // if status < 0 (signed)
    body.bytes(&[0x41, 0, 0x20, 3, 0x6b, 0x21, 58])?; // downcount = -status
    body.bytes(&[0x41, 3, 0x21, 3])?; // restore matched return status
    body.constant(continuation as i32)?;
    body.bytes(&[0x22, 56, 0x21, 57])?;
    // Reproduce flush_frame before any guest instruction can run.
    for (local, offset) in [(56, PC), (56, NPC), (58, DOWNCOUNT)] {
        body.bytes(&[0x20, 0, 0x20, local])?;
        body.memory(0x36, 2, offset)?;
    }
    body.bytes(&[0x05, 0x20, 3]) // else, original status on stack
}
