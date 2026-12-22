// SPDX-License-Identifier: GPL-2.0-or-later
//! Count entries and exits in an unmodified multi-block region fragment.

use crate::decode::{Instructions, instructions};
use crate::dispatch::Dispatch;
use crate::exits::{FLUSH, JUMP};

#[cfg(test)]
#[path = "multi_entry_tests.rs"]
mod tests;

/// Write strictly ordered (byte offset, tag) pairs as in [`crate::census`].
/// Tag 1 counts activations, 2 counts dispatch misses and 3 counts explicit
/// returns from entry gates or block bodies, including propagated statuses.
/// Tail calls, the status 3 return after a miss and the shared budget exit
/// receive no return marker.
///
/// An aligned tag is the internal dispatch PC of the block starting there.
/// It counts every way into the block, including direct forward transfers.
/// The assembler can expose fewer public entries than this internal map.
/// Discard all records on refusal or insufficient space.
pub fn multi_entry(code: &[u8], records: &mut [u32]) -> Option<usize> {
    let head = Dispatch::parse(code)?;
    if head.len() < 2 {
        return None;
    }
    let mut count = 0;
    let mut previous = 0;
    let mut push = |at: usize, tag: u32| {
        if at <= previous || at >= code.len() {
            return None;
        }
        records
            .get_mut(2 * count..2 * count + 2)?
            .copy_from_slice(&[at as u32, tag]);
        previous = at;
        count += 1;
        Some(())
    };

    let mut ops = instructions(code)?;
    push(ops.next()?.ok()?.start, 1)?;
    let mut start = head.body_start();
    for item in &mut ops {
        let op = item.ok()?;
        if op.opcode == 0x0f {
            push(op.start, 3)?; // XER.SO or unavailable FP
        }
        if op.end == start {
            break;
        }
    }

    for (i, &pc) in head.entries().iter().enumerate() {
        push(start, pc)?;
        let mut depth = 0usize;
        let mut last = 0;
        loop {
            let op = ops.next()?.ok()?;
            match op.opcode {
                2..=4 => depth += 1,
                0x0b if depth == 0 => {
                    // No implicit fallthrough into another body or the miss.
                    if !matches!(last, 0x0c | 0x0f | 0x12) {
                        return None;
                    }
                    start = op.end;
                    break;
                }
                0x0b => depth -= 1,
                0x0c | 0x0d => {
                    // Only the verified head may branch to $D. Within a
                    // body, $L and $X follow $D, then the function label.
                    let [_, label] = code[op.start..op.end] else {
                        return None;
                    };
                    let miss = depth + head.len() - i - 1;
                    if usize::from(label) == miss || usize::from(label) > miss + 2 {
                        return None;
                    }
                }
                0x0e => return None, // no body tables in the pinned translator
                0x0f => push(op.start, 3)?,
                _ => {}
            }
            last = op.opcode;
        }
    }
    push(start, 2)?;
    check_exits(code, start, ops)?;
    Some(count)
}

// BuildRegionFragment emits one status-3 return after flushing a miss.
// The other arm tail-dispatches. After $X the normal return is implicit.
fn check_exits(code: &[u8], miss: usize, mut ops: Instructions<'_>) -> Option<()> {
    let load = code[miss..]
        .strip_prefix(FLUSH)?
        .strip_prefix(&[0x20, 63, 0x20, 0])?;
    let at = code.len() - load.len();
    for item in &mut ops {
        let op = item.ok()?;
        if op.start != at {
            continue;
        }
        if !load.starts_with(&[0x28, 2]) || op.argument & 3 != 0 {
            return None;
        }
        let budget = code[op.end..]
            .strip_prefix(&[0x41, 0, 0x47, 0x71, 4, 0x40, 0x41, 3, 0x0f, 0x0b])?
            .strip_prefix(JUMP)?
            .strip_prefix(&[0x0b, 0x0b])?
            .strip_prefix(FLUSH)?;
        return (budget == [0x41, 0, 0x0b] && ops.all(|op| op.is_ok())).then_some(());
    }
    None
}
