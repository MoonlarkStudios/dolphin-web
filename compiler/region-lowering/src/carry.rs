// SPDX-License-Identifier: GPL-2.0-or-later
//! Measure register traffic and potential savings on direct forward edges.
//! This is a count of candidates, not a proof that a store can move.

use crate::decode::{Instructions, Op, instructions};
use crate::dispatch::Dispatch;
use crate::{forward, paths};

#[cfg(test)]
mod register_copies_tests;
#[cfg(test)]
#[path = "carry_tests.rs"]
mod tests;

const EDGE: u32 = 65;

#[derive(Clone, Copy, Default)]
struct Body {
    flushed: u32,
    tier: u32,
}

/// Write ordered (offset, bin) pairs for original fragments of at least
/// 4 KiB. Bin 0 counts activations. Bins 1–32 count runs of that many
/// canonical GPR reloads, 33–64 runs of 1–32 stores, including transfers
/// inside helper arms. Discard all scratch records on refusal.
///
/// Bins `65 + (tier * 33 + stores) * 33 + loads` mark a direct br or
/// br_if. Increment only when taken. Count prologue loads whose cached
/// values are known equal at the source, including potentially dead loads.
/// For stores, also require that both static tails flush those registers.
/// Tier 0 is a static target without calls or early returns, 1 has either,
/// 2 lacks a recognized static tail. A helper, halt, alias or competing
/// predecessor can prevent a saving even when we counted the edge.
pub fn carry(code: &[u8], records: &mut [u32]) -> Option<usize> {
    if code.len() < 4096 {
        return None;
    }
    let head = Dispatch::parse(code)?;
    let blocks = paths::analyze(code, &head)?;
    let facts = forward::analyze(code, &head)?;
    let mut bodies = [Body::default(); 64];
    let mut ops = instructions(code)?;
    let mut slots = records.chunks_exact_mut(2);
    let mut previous = 0;
    let mut count = 0;
    let mut push = |at: usize, bin: u32| {
        if at <= previous {
            return None;
        }
        slots.next()?.copy_from_slice(&[at as u32, bin]);
        previous = at;
        count += 1;
        Some(())
    };
    push(ops.next()?.ok()?.start, 0)?;
    for (i, block) in blocks[..head.len()].iter().enumerate() {
        let mut depth = 0usize;
        let body = &mut bodies[i];
        if block.tail.is_none() {
            body.tier = 2;
        }
        loop {
            let op = ops.next()?.ok()?;
            if op.start < block.start {
                continue;
            }
            if op.start >= block.end {
                if op.start != block.end || depth != 0 || op.opcode != 0x0b {
                    return None;
                }
                break;
            }
            match op.opcode {
                2..=4 => depth += 1,
                0x0b => depth = depth.checked_sub(1)?,
                0x0f | 0x10 | 0x12 if block.tail.is_some() => body.tier = 1,
                0x20 if op.argument == 0 => {
                    let Some(run) = copies(code, op, &mut ops) else {
                        continue;
                    };
                    push(
                        op.start,
                        run.mask.count_ones() + if run.load { 0 } else { 32 },
                    )?;
                    // A straight block can flush before assigning NPC.
                    // A conditional block flushes after the arms join.
                    if !run.load
                        && let Some(tail) = block.tail
                        && (run.end == tail.charge
                            || (tail.second.is_none() && run.end == tail.first.at))
                    {
                        body.flushed |= run.mask;
                    }
                }
                0x0c | 0x0d if depth == 0 => {
                    let [label] = code[op.start + 1..op.end] else {
                        return None;
                    };
                    let target = i + 1 + usize::from(label);
                    if target < head.len() && facts[i].available & facts[target].loaded != 0 {
                        // The destination comes later. Keep its index and
                        // the source in scratch until both masks are known.
                        push(op.start, EDGE + (i * 64 + target) as u32)?;
                    }
                }
                _ => {}
            }
        }
    }
    for pair in records[..2 * count].chunks_exact_mut(2) {
        let Some(edge) = pair[1].checked_sub(EDGE) else {
            continue;
        };
        let (i, j) = (edge as usize / 64, edge as usize % 64);
        let loads = facts[i].available & facts[j].loaded;
        let stores = loads & bodies[i].flushed & bodies[j].flushed;
        pair[1] = EDGE + (bodies[j].tier * 33 + stores.count_ones()) * 33 + loads.count_ones();
    }
    Some(count)
}

/// Locate canonical GPR copies throughout one linked function body.
///
/// Write one pair per consecutive run in instruction order. The first
/// word is the byte offset of the first local.get 0, with bit 31 set for
/// loads only. The second is a register mask, including r31 in bit 31.
/// A direction change or repeated register starts a new run. The host
/// identifies block boundaries and excludes nested arms as appropriate.
///
/// Discard scratch records on refusal, including when no runs were found.
pub fn register_copies(code: &[u8], records: &mut [u32]) -> Option<usize> {
    let mut ops = instructions(code)?;
    let mut pairs = records.chunks_exact_mut(2);
    let mut count = 0;
    while let Some(op) = ops.next() {
        let op = op.ok()?;
        match (op.opcode, op.argument) {
            (0x21 | 0x22, 0) => return None, // state pointer reassigned
            (0x20, 0) => {
                let Some(run) = copies(code, op, &mut ops) else {
                    continue;
                };
                // The decoder limits the whole body to 1 MiB.
                let start = op.start as u32 | (u32::from(run.load) << 31);
                pairs.next()?.copy_from_slice(&[start, run.mask]);
                count += 1;
            }
            _ => {}
        }
    }
    (count != 0).then_some(count)
}

struct Run {
    end: usize,
    mask: u32,
    load: bool,
}

// Each consecutive run has no branch or helper. One increment at its
// first get 0 measures all copies, even on a nested or halting arm.
fn copies(code: &[u8], mut base: Op, ops: &mut Instructions<'_>) -> Option<Run> {
    let mut look = ops.clone();
    let mut run = Run {
        end: base.start,
        mask: 0,
        load: false,
    };
    while base.opcode == 0x20 && base.argument == 0 {
        let middle = look.next()?.ok()?;
        // A trailing local.get 0 can be the function result. When the
        // middle instruction is the final end, keep the complete prefix.
        let Some(last) = look.next() else {
            break;
        };
        let last = last.ok()?;
        let (local, memory, load) = match (middle.opcode, last.opcode) {
            (0x28, 0x21) => (last, middle, true),
            (0x20, 0x36) => (middle, last, false),
            _ => break,
        };
        if !(8..40).contains(&local.argument) {
            break;
        }
        let register = local.argument - 8;
        let offset = 20 + 4 * register;
        let bit = 1 << register;
        if memory.argument != offset
            || code[memory.start + 1] != 2
            || last.end - base.start != 7 + usize::from(offset >= 128)
            || (run.mask != 0 && run.load != load)
            || run.mask & bit != 0
        {
            break;
        }
        run.mask |= bit;
        run.end = last.end;
        run.load = load;
        *ops = look.clone();
        base = look.next()?.ok()?;
    }
    (run.mask != 0).then_some(run)
}
