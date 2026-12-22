// SPDX-License-Identifier: GPL-2.0-or-later
//! Carry a conditional branch's raw predicate through the budget test.
//! A direct successor that overwrites PC and NPC can ignore both values.
//! Every other transfer still receives the selected PC in both locals.

use crate::Summary;
use crate::decode::instructions;
use crate::dispatch::Dispatch;
use crate::frame;
use crate::labels::relocatable;
use crate::paths::{self, Arm, Tail};
use crate::writer::{MAX_SITES, Writer};

#[cfg(feature = "research")]
mod deferred;
#[cfg(feature = "research")]
pub use deferred::lower_deferred;

#[cfg(test)]
#[path = "edge_tests.rs"]
mod tests;

// At most 32 eight-byte GPR stores, 14 bytes of charging, two six-byte
// PC constants, a 16-byte cold transfer and 21 other control bytes.
const MAX_TAIL: usize = 32 * 8 + 64;

/// Defer PC and NPC materialization on proven conditional forward edges.
///
/// Supply an original pinned fragment and sorted sites as in [`crate::lower`].
/// Each changed tail must carry its budget hint and no other relocation.
/// The output fits in the original capacity. Discard it on refusal. The
/// original code and offsets remain unchanged on every refusal.
pub fn lower_edge(code: &[u8], offsets: &mut [u32], output: &mut [u8]) -> Option<Summary> {
    if offsets.len() > MAX_SITES || !offsets.is_sorted() {
        return None;
    }
    let head = Dispatch::parse(code)?;
    let blocks = paths::analyze(code, &head)?;
    let blocks = &blocks[..head.len()];
    let independent = frame::independent(code, blocks)?;
    let mut edits = [Edit::default(); 64];
    let mut summary = Summary::default();
    let mut out = Writer::new(output);
    let mut copied = 0;
    for (i, block) in blocks.iter().enumerate() {
        let Some(tail) = block.tail else {
            continue;
        };
        let Some(edge) = Edge::choose(&head, i, tail, independent) else {
            continue;
        };
        let start = tail.first.at.checked_sub(2)?; // replace the original if
        let mut bytes = [0; MAX_TAIL];
        let mut candidate = Writer::new(&mut bytes);
        let (budget, probe) = edge.write(code, tail, &mut candidate)?;
        if candidate.len() > block.end.checked_sub(start)? {
            continue; // a short PC and a long cold alternate can grow
        }
        out.push(code.get(copied..start)?)?;
        if summary.edges == 0 {
            summary.probe_offset = out.len() + probe;
        }
        let new_budget = out.len() + budget;
        out.push(candidate.finish())?;
        copied = block.end;
        edits[summary.edges as usize] = Edit {
            start,
            end: copied,
            budget: tail.budget,
            new_budget,
            saved: copied.checked_sub(out.len())?,
        };
        summary.edges += 1;
    }
    if summary.edges == 0 {
        return None;
    }
    out.push(code.get(copied..)?)?;
    let result = out.finish();
    if !instructions(result)?.all(|op| op.is_ok()) {
        return None;
    }
    let mut staged = [0; MAX_SITES];
    let mapped = &mut staged[..offsets.len()];
    mapped.copy_from_slice(offsets);
    remap(
        code,
        mapped,
        head.body_start(),
        &edits[..summary.edges as usize],
    )?;
    offsets.copy_from_slice(mapped);
    summary.output_bytes = result.len();
    Some(summary)
}

struct Edge {
    hot: u8,
    inverted: bool,
    alternate: Option<u8>,
    both_hot: bool,
    exit: u8,
}

impl Edge {
    fn choose(head: &Dispatch, index: usize, tail: Tail, independent: u64) -> Option<Self> {
        let second = tail.second?;
        let hot = tail.direct & independent;
        if second.pc == tail.first.pc || tail.gated != 0 || hot == 0 {
            return None;
        }
        // The original direct tests can appear in either order. Prefer
        // the first NPC arm so that a nonzero predicate branches as is.
        let direct = |pc| head.index(pc).filter(|&j| tail.direct & (1u64 << j) != 0);
        let first = direct(tail.first.pc);
        let second = direct(second.pc);
        let inverted = first.is_none_or(|j| hot & (1u64 << j) == 0);
        let (target, other) = if inverted {
            (second?, first)
        } else {
            (first?, second)
        };
        // The new block increases each direct label depth by one.
        Some(Self {
            hot: (target - index) as u8,
            inverted,
            alternate: other.map(|j| (j - index) as u8),
            both_hot: hot.count_ones() == 2,
            exit: (head.len() - index + 1) as u8,
        })
    }

    fn write(&self, code: &[u8], tail: Tail, out: &mut Writer<'_>) -> Option<(usize, usize)> {
        let second = tail.second?;
        let a = constant(code, tail.first)?;
        let b = constant(code, second)?;
        // Skip the second arm's get 0, constant, set 57, drop and end.
        let flush = second.at + b.len() + 6;
        out.push(&[0x21, 57])?; // save the condition before the flushes
        out.push(code.get(flush..tail.charge)?)?;
        out.push(&[2, 0x40])?; // block $expired
        out.push(code.get(tail.charge + 4..tail.budget)?)?; // omit pc = npc
        let budget = out.len();
        out.push(&[0x0d, 0, 0x20, 57])?;
        if self.inverted {
            out.push(&[0x45])?;
        }
        let probe = out.len();
        out.push(&[0x0d, self.hot])?;
        if !self.both_hot {
            out.push(if self.inverted { a } else { b })?;
            out.push(&[0x22, 57, 0x21, 56])?;
        }
        if let Some(label) = self.alternate {
            out.push(&[0x0c, label])?;
        } else {
            // Clear the returning flag and reach $L one level deeper.
            out.push(code.get(tail.resume..tail.resume + 4)?)?;
            out.push(&[0x0c, self.exit])?;
        }
        out.push(&[0x0b])?;
        // Only the expired budget reaches this point. The original
        // condition is still in NPC. Select A on nonzero, B on zero.
        out.push(a)?;
        out.push(b)?;
        out.push(&[0x20, 57, 0x1b, 0x22, 57, 0x21, 56, 0x0c, self.exit])?;
        Some((budget, probe))
    }
}

// paths::analyze already checked the complete signed LEB encoding.
fn constant(code: &[u8], arm: Arm) -> Option<&[u8]> {
    let start = arm.at + 2;
    let mut end = start + 1;
    while *code.get(end)? >= 128 {
        end += 1;
    }
    code.get(start..=end)
}

#[derive(Clone, Copy, Default)]
struct Edit {
    start: usize,
    end: usize,
    budget: usize,
    new_budget: usize,
    saved: usize,
}

fn remap(code: &[u8], sites: &mut [u32], body_start: usize, mut edits: &[Edit]) -> Option<()> {
    let mut sites = sites.iter_mut().peekable();
    let mut saved = 0;
    let mut hinted = false;
    for item in instructions(code)? {
        let op = item.ok()?;
        if let Some((edit, rest)) = edits.split_first()
            && op.start >= edit.end
        {
            if !hinted {
                return None;
            }
            hinted = false;
            saved = edit.saved;
            edits = rest;
        }
        while let Some(site) = sites.next_if(|s| (**s as usize) < op.end) {
            let at = *site as usize;
            if !relocatable(op, at) || (op.start < body_start && op.opcode != 4) {
                return None;
            }
            let next = if let Some(edit) = edits.first().filter(|e| at >= e.start) {
                if at != edit.budget {
                    return None;
                }
                hinted = true;
                edit.new_budget
            } else {
                at.checked_sub(saved)?
            };
            *site = next as u32;
        }
    }
    (sites.next().is_none() && edits.is_empty()).then_some(())
}
