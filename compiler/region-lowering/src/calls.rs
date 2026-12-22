// SPDX-License-Identifier: GPL-2.0-or-later
//! Actual transfers through the region call and return protocol.

use super::{Exit, FLUSH, Input, JUMP, inspect};
use crate::decode::{Instructions, instructions};
use crate::dispatch::Dispatch;
use crate::paths;

#[path = "paired_call.rs"]
mod paired_call;
pub use paired_call::paired_call_slot;

#[cfg(feature = "research")]
#[path = "private_return.rs"]
mod private_return;
#[cfg(feature = "research")]
pub use private_return::private_return_slot;

#[path = "return_inline.rs"]
mod return_inline;
pub use return_inline::{register_save_slot, register_step_slot, return_inline, return_leaf};

#[cfg(test)]
#[path = "call_tests.rs"]
mod tests;

/// Write ordered (instruction offset, bin) pairs as in [`crate::census`].
/// The host must guard bins 1–3 with local 63 (returning). These sites
/// count marked head visits, FP refusals and misses. Bin 0 counts fragment
/// activations. Bin 4 counts the original status 3 from a nested miss.
///
/// Bins 5–10 count depth caps, calls, non-return propagation, unmatched
/// PCs, matched resumes and the subset of resumes that revisit the head.
/// Only the assembler knows whether a call targets a sibling or a stub.
/// It must verify the call relocation at each bin 6 offset plus one.
/// Discard all records on refusal.
pub fn calls(code: &[u8], records: &mut [u32]) -> Option<usize> {
    let protocol = scan(code)?;
    let head = &protocol.head;
    let mut count = 0;
    let mut previous = 0;
    let mut push = |at: usize, bin: u32| {
        if at <= previous || at >= code.len() {
            return None;
        }
        records
            .get_mut(2 * count..2 * count + 2)?
            .copy_from_slice(&[at as u32, bin]);
        previous = at;
        count += 1;
        Some(())
    };
    push(protocol.entry, 0)?;
    // Dispatch::parse verified $D and all n labels, each "block void",
    // and the FP refusal's final "return; end; end" when present.
    push(head.labels_end() - 2 * (head.len() + 1), 1)?;
    if head.labels_end() != head.main_start() {
        push(head.main_start() - 3, 2)?;
    }
    for call in protocol.exits.iter().filter_map(|exit| exit.call) {
        push(call.cap, 5)?;
        push(call.invoke, 6)?;
        push(call.propagate, 7)?;
        push(call.mismatch, 8)?;
        push(call.resume, 9)?;
        if let Some(at) = call.redispatch {
            push(at, 10)?;
        }
    }
    push(protocol.miss, 3)?;
    push(protocol.returned, 4)?;
    Some(count)
}

/// Write eight pairs per call site in body order. Return the pair count,
/// or `None` for an unknown frame, no sites or insufficient space.
///
/// The first two pairs give (block start, internal PC) and (signed budget
/// br_if, kind). For direct calls (kind 1), the remaining pairs are
/// (cap, depth field), (invoke, target PC), (propagate, LR), (mismatch, 0),
/// (resume, 0), and (redispatch or zero, 0). Check the host call relocation
/// at invoke + 1 against the target before attributing the transfer.
///
/// Unconditional linked CTR and LR branches (kind 2) give (loop br, 0)
/// followed by five zero pairs. A local continuation can bypass that br.
pub fn transfers(code: &[u8], records: &mut [u32]) -> Option<usize> {
    const PAIRS: usize = 8;
    let protocol = scan(code)?;
    let sites = protocol
        .exits
        .iter()
        .filter(|exit| matches!(exit.bin, 3 | 5))
        .count();
    if sites == 0 {
        return None;
    }
    let mut groups = records
        .get_mut(..sites * PAIRS * 2)?
        .chunks_exact_mut(PAIRS * 2);
    for (i, &pc) in protocol.head.entries().iter().enumerate() {
        let exit = protocol.exits[i];
        let block = protocol.blocks[i];
        let kind = match exit.bin {
            3 => 1,
            5 => 2,
            _ => continue,
        };
        let group = groups.next()?;
        group[..4].copy_from_slice(&[block.start as u32, pc, exit.budget as u32, kind]);
        if let Some(call) = exit.call {
            let outcomes = [
                [call.cap as u32, call.depth],
                [call.invoke as u32, call.target],
                [call.propagate as u32, call.lr],
                [call.mismatch as u32, 0],
                [call.resume as u32, 0],
                [call.redispatch.unwrap_or(0) as u32, 0],
            ];
            group[4..].copy_from_slice(outcomes.as_flattened());
        } else {
            // Input::indirect consumed precisely local.set 63 and a
            // two-byte br to the loop at the very end of this body.
            group[4] = block.end.checked_sub(2)? as u32;
            group[5..].fill(0);
        }
    }
    Some(sites * PAIRS)
}

struct Protocol {
    head: Dispatch,
    blocks: [paths::Block; 64],
    exits: [Exit; 64],
    entry: usize,
    miss: usize,
    returned: usize,
}

// All consumers depend on the same frame, every return flag assignment
// and the complete miss and budget suffix, even in uncounted blocks.
fn scan(code: &[u8]) -> Option<Protocol> {
    let head = Dispatch::parse(code)?;
    let blocks = paths::analyze(code, &head)?;
    let live = &blocks[..head.len()];
    let exits = inspect(code, &head, live)?;
    let mut ops = instructions(code)?;
    let entry = ops.next()?.ok()?.start;
    while ops.next()?.ok()?.end < head.body_start() {}
    for (index, block) in live.iter().enumerate() {
        check_block(code, &mut ops, block, head.len() - index, exits[index])?;
    }

    // Only a marked miss with nonzero nesting depth generates status 3.
    // A mismatched PC in a caller merely propagates it to the next frame.
    let miss = live.last()?.end + 1;
    let mut tail = Input {
        code,
        ops,
        at: miss,
    };
    tail.exact(FLUSH)?;
    tail.exact(&[0x20, 63, 0x20, 0])?;
    let depth = tail.memory(0x28)?;
    if exits
        .iter()
        .filter_map(|exit| exit.call)
        .any(|call| call.depth != depth)
    {
        return None;
    }
    tail.exact(&[0x41, 0, 0x47, 0x71, 4, 0x40])?;
    let returned = tail.at;
    tail.exact(&[0x41, 3, 0x0f, 0x0b])?;
    tail.exact(JUMP)?;
    tail.exact(&[0x0b, 0x0b])?; // close $L and $X
    tail.exact(FLUSH)?;
    tail.exact(&[0x41, 0, 0x0b])?;
    (tail.at == code.len()).then_some(Protocol {
        head,
        blocks,
        exits,
        entry,
        miss,
        returned,
    })
}

// A stale return flag may survive a direct branch to another block. Every
// path back to $L must first replace it, and only the head may miss to $D.
fn check_block(
    code: &[u8],
    ops: &mut Instructions<'_>,
    block: &paths::Block,
    loop_depth: usize,
    exit: Exit,
) -> Option<()> {
    let mut depth = 0usize;
    let mut previous = block.start;
    loop {
        let op = ops.next()?.ok()?;
        let last = &code[previous..op.start];
        if op.start == block.end {
            // Do not allow fallthrough into $D.
            return (depth == 0
                && op.opcode == 0x0b
                && matches!(last.first(), Some(0x0c | 0x0f | 0x12)))
            .then_some(());
        }
        match op.opcode {
            2..=4 => depth += 1,
            0x0b => depth = depth.checked_sub(1)?,
            0x0c | 0x0d => {
                let [_, label] = code[op.start..op.end] else {
                    return None;
                };
                let target = usize::from(label);
                let head = loop_depth + depth;
                if target == head - 1 || (target == head && last != [0x21, 63]) {
                    return None;
                }
            }
            0x0e => return None, // body tables could bypass the flag write
            0x12 if exit.call.is_none_or(|call| call.cap != op.start)
                && !(exit.bin == 4 && op.end == block.end) =>
            {
                return None;
            }
            0x20..=0x22 if op.argument == 63 => {
                if depth != 0
                    || (exit.bin != 6 && last != [0x41, 0])
                    || code[op.start..block.end] != [0x21, 63, 0x0c, loop_depth as u8]
                {
                    return None;
                }
            }
            _ => {}
        }
        previous = op.start;
    }
}
