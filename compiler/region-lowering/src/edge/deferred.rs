// SPDX-License-Identifier: GPL-2.0-or-later
//! Defer an integer compare's lazy CR store until an edge needs it.

use super::{Edit, constant, remap};
use crate::Summary;
use crate::decode::instructions;
use crate::dispatch::Dispatch;
use crate::expression::{first_overwrite, fused_store};
use crate::paths::{self, Block, Tail};
use crate::writer::{MAX_SITES, Writer};

/// Bypass CR materialization on a proven, non-expiring forward edge.
///
/// Use the original pinned fragment and every sorted relocation and hint
/// as in [`crate::lower`]. The destination must overwrite the same CR
/// field and the temporary i64 before either can be observed. Its public
/// entry and all incoming edges are unchanged. Discard output on refusal.
/// Neither input is changed on refusal.
pub fn lower_deferred(code: &[u8], offsets: &mut [u32], output: &mut [u8]) -> Option<Summary> {
    if offsets.len() > MAX_SITES || !offsets.is_sorted() {
        return None;
    }
    let head = Dispatch::parse(code)?;
    let blocks = paths::analyze(code, &head)?;
    let mut overwrite = [None; 64];
    for (i, &block) in blocks[..head.len()].iter().enumerate() {
        if !head.requires_fp(i)
            && let Some((field, end)) = first_overwrite(code, block)
        {
            let slot = offsets.partition_point(|&at| (at as usize) < block.start);
            if offsets.get(slot).is_none_or(|&at| at as usize >= end) {
                overwrite[i] = Some(field);
            }
        }
    }

    let mut edits = [Edit::default(); 64];
    let mut summary = Summary::default();
    let mut out = Writer::new(output);
    let mut copied = 0;
    let mut protected = 0u64;
    for (i, &block) in blocks[..head.len()].iter().enumerate() {
        if protected & (1 << i) != 0 {
            continue;
        }
        let Some(tail) = block.tail else { continue };
        let Some(second) = tail.second else { continue };
        if tail.first.pc == second.pc || tail.direct == 0 || tail.gated != 0 {
            continue;
        }
        let Some((start, end, field)) = fused_store(code, block) else {
            continue;
        };
        let Some(target) = (i + 1..head.len())
            .find(|&j| tail.direct & (1 << j) != 0 && overwrite[j] == Some(field))
        else {
            continue;
        };
        // A later rewrite must never remove the store that made this
        // transfer safe. Multiple predecessors can share the same proof.
        protected |= 1 << target;
        let hot = head.entries()[target];
        out.push(code.get(copied..start)?)?;
        let (probe, budget) = emit(code, block, tail, start..end, hot, &mut out)?;
        copied = block.end;
        if summary.deferred == 0 {
            summary.probe_offset = probe;
        }
        let saved = copied.checked_sub(out.len())?;
        if saved != 5 * (summary.deferred as usize + 1) {
            return None;
        }
        edits[summary.deferred as usize] = Edit {
            start,
            end: copied,
            budget: tail.budget,
            new_budget: budget,
            saved,
        };
        summary.deferred += 1;
    }
    if summary.deferred == 0 {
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
        &edits[..summary.deferred as usize],
    )?;
    offsets.copy_from_slice(mapped);
    summary.output_bytes = result.len();
    Some(summary)
}

fn emit(
    code: &[u8],
    block: Block,
    tail: Tail,
    store: core::ops::Range<usize>,
    hot: u32,
    out: &mut Writer<'_>,
) -> Option<(usize, usize)> {
    let second = tail.second?;
    let a = constant(code, tail.first)?;
    let b = constant(code, second)?;
    // Replace the if and its two state-pointer/drop pairs with select.
    // The verified predicate reads only GPR locals and leaves a boolean.
    out.push(a)?;
    out.push(b)?;
    out.push(code.get(store.end..tail.first.at.checked_sub(2)?)?)?;
    out.push(&[0x1b, 0x21, 57])?;
    // Copy every GPR flush, the PC copy, and the wrapping charge through
    // "tee budget, const 0". None can change the saved compare operands.
    let flush = second.at + b.len() + 6;
    out.push(code.get(flush..tail.budget.checked_sub(1)?)?)?;
    out.push(&[0x4a])?; // signed budget > 0

    // paths::analyze proved the exact ungated direct clauses. Move just
    // the chosen test and its br_if, preserving its original label depth.
    let pc = if hot == tail.first.pc { a } else { b };
    let direct = tail.budget + 2;
    let at = if code.get(direct + 2..)?.starts_with(pc) {
        direct
    } else {
        direct
            + 5
            + if hot == tail.first.pc {
                b.len()
            } else {
                a.len()
            }
    };
    let branch = at + pc.len() + 3;
    if branch + 2 > tail.resume || !code.get(at + 2..)?.starts_with(pc) {
        return None;
    }
    out.push(code.get(at..branch)?)?;
    out.push(&[0x71])?; // both budget and target match
    let probe = out.len();
    out.push(code.get(branch..branch + 2)?)?;

    // Every other path, including exact expiry at the chosen PC, sees
    // the original 64-bit difference, SO mask and equality sentinel.
    out.push(code.get(store)?)?;
    out.push(&[0x20, 58, 0x41, 0, 0x4c])?;
    let budget = out.len();
    out.push(code.get(tail.budget..at)?)?;
    out.push(code.get(branch + 2..block.end)?)?;
    Some((probe, budget))
}
