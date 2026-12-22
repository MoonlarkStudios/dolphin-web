// SPDX-License-Identifier: GPL-2.0-or-later
//! Prove which block entries can receive stale PC and NPC locals.

use crate::decode::instructions;
use crate::paths::Block;

#[cfg(test)]
#[path = "frame_tests.rs"]
mod tests;

/// Return one bit per independent entry, in dispatch order. Supply the
/// live slice from `paths::analyze` on this exact body.
///
/// A recognized tail rules out transfers escaping the prefix. Its nested
/// branches stay inside the prefix, and a nested return leaves the function
/// without running a frame epilogue. Calls cannot observe private locals.
/// Every continuing path sets NPC in either arm, then copies it to PC.
/// A replacement tail must likewise overwrite both before any observable
/// exit, or transfer directly to another proven independent entry.
pub(crate) fn independent(code: &[u8], blocks: &[Block]) -> Option<u64> {
    if blocks.is_empty() || blocks.len() > 64 {
        return None;
    }
    let mut ops = instructions(code)?;
    let mut mask = 0;
    for (index, block) in blocks.iter().enumerate() {
        let Some(tail) = block.tail else {
            continue;
        };
        // Include the condition computation. The pinned if is two bytes
        // immediately before the first arm's state-pointer push.
        let start = if tail.second.is_some() {
            tail.first.at.checked_sub(2)?
        } else {
            tail.first.at
        };
        if !(block.start..block.end).contains(&start) {
            return None;
        }
        loop {
            let op = ops.next()?.ok()?;
            if op.start < block.start {
                continue;
            }
            if op.start == start {
                mask |= 1u64 << index;
                break;
            }
            if op.start > start {
                return None;
            }
            if op.opcode == 0x20 && matches!(op.argument, 56 | 57) {
                break;
            }
        }
    }
    Some(mask)
}
