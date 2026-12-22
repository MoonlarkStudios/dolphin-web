// SPDX-License-Identifier: GPL-2.0-or-later
//! Normalize a cached word address in the addition that forms it.
//! Only the slow arm needs the original effective address.

use crate::Summary;
use crate::access::{Access, access};
use crate::decode::{Instructions, Op, instructions};
use crate::dispatch::Dispatch;
use crate::labels::relocatable;
use crate::scratch;
use crate::writer::{MAX_SITES, Writer};

#[cfg(test)]
#[path = "word_tests.rs"]
mod tests;

/// Fold the MEM1 sign-bit flip into cached D-form word displacements.
///
/// The input contract of [`crate::lower`] applies. Each changed access
/// must have heap and import relocations. An if hint is optional. Output
/// can use the original capacity and must be discarded on refusal.
pub fn lower_word(code: &[u8], offsets: &mut [u32], output: &mut [u8]) -> Option<Summary> {
    if !offsets.is_sorted() {
        return None;
    }
    let head = Dispatch::parse(code)?;
    scratch::independent(code, &head)?;
    let mut staged = [0; MAX_SITES];
    let mapped = staged.get_mut(..offsets.len())?;
    let mut sites = offsets.iter().zip(mapped.iter_mut()).peekable();
    let mut out = Writer::new(output);
    let mut summary = Summary::default();
    let mut ops = instructions(code)?;
    let mut copied = 0;
    let mut depth = 0usize;
    let mut blocks = 0;
    while let Some(item) = ops.next() {
        let op = item.ok()?;
        if op.start < copied {
            continue; // A complete matched access is balanced.
        }
        let body = op.start >= head.body_start() && blocks < head.len();
        if body
            && depth == 0
            && op.opcode == 0x20
            && (9..40).contains(&op.argument)
            && let Some(edit) = Edit::read(code, op, ops.clone())
        {
            let word = edit.word;
            out.push(code.get(copied..word.start)?)?;
            if summary.words == 0 {
                summary.probe_offset = out.len();
            }
            let before = word.start.checked_sub(out.len())?;
            edit.write(code, &mut out)?;
            copied = word.end;
            if copied.checked_sub(out.len())? != before + if word.load { 7 } else { 4 } {
                return None;
            }
            summary.words += 1;

            // The shortened prefix moves both the hint and the heap.
            // Rebuilding EA in the else arm costs 2 + k bytes before
            // the import. A load also drops one byte after that call.
            let mut heap = false;
            let mut import = false;
            while let Some((&site, new)) = sites.next_if(|pair| (*pair.0 as usize) < word.end) {
                let at = site as usize;
                let shift = if at == word.guard || at == edit.heap {
                    heap |= at == edit.heap;
                    before + edit.k + if word.load { 8 } else { 6 }
                } else if at == edit.import {
                    import = true;
                    before + if word.load { 6 } else { 4 }
                } else {
                    return None;
                };
                *new = at.checked_sub(shift)? as u32;
            }
            if !heap || !import {
                return None;
            }
            continue;
        }
        while let Some((&site, new)) = sites.next_if(|pair| (*pair.0 as usize) < op.end) {
            if !relocatable(op, site as usize) || (op.start < head.body_start() && op.opcode != 4) {
                return None;
            }
            *new = site.checked_sub((copied - out.len()) as u32)?;
        }
        if body {
            match op.opcode {
                2..=4 => depth += 1,
                0x0b if depth == 0 => blocks += 1,
                0x0b => depth -= 1,
                _ => {}
            }
        }
    }
    if summary.words == 0 || sites.next().is_some() || blocks != head.len() {
        return None;
    }
    out.push(code.get(copied..)?)?;
    summary.output_bytes = out.len();
    offsets.copy_from_slice(mapped);
    Some(summary)
}

struct Edit {
    word: Access,
    k: usize, // signed LEB length of the original displacement
    mask: usize,
    heap: usize,
    fallback: usize,
    import: usize,
}

impl Edit {
    fn read(code: &[u8], first: Op, mut rest: Instructions<'_>) -> Option<Self> {
        let word = access(code, first, rest.clone())?;
        let displacement = rest.next()?.ok()?;
        let k = displacement.end - displacement.start - 1;
        // Require two-byte local instructions and the ordinary i16
        // constant encoding. The original mask through le_u is 15 bytes.
        let mask = word.guard.checked_sub(15)?;
        let d = word.displacement;
        let bits = 33 - d.leading_zeros().max(d.leading_ones());
        if first.end - first.start != 2
            || k != bits.div_ceil(7) as usize
            || mask != word.start + k + if word.load { 17 } else { 19 }
        {
            return None;
        }
        // The five-byte heap immediate precedes get 3, add and, for
        // stores, get 2. The access matcher has checked this sequence.
        let heap = word.memarg.checked_sub(if word.load { 8 } else { 10 })?;
        let mut fallback = None;
        let mut import = None;
        let mut end = displacement.end;
        while end < word.end {
            let op = rest.next()?.ok()?;
            if op.start > word.guard {
                match op.opcode {
                    0x05 => fallback = Some(op.end + 2), // after else and local.get 0
                    0x10 => import = Some(op.start + 1),
                    _ => {}
                }
            }
            end = op.end;
        }
        // If a later matched word kills this value and is itself
        // rewritten, all its own reads of local 1 also disappear.
        if end != word.end || !scratch::dead(rest) {
            return None;
        }
        Some(Self {
            word,
            k,
            mask,
            heap,
            fallback: fallback?,
            import: import?,
        })
    }

    fn write(&self, code: &[u8], out: &mut Writer<'_>) -> Option<()> {
        // Addition modulo 2^32 flips bit 31 when adding 0x80000000.
        // The biased displacement always needs five signed LEB bytes.
        let word = self.word;
        let mut d = word.displacement ^ i32::MIN;
        let mut add = [0x20, word.base as u8, 0x41, 0, 0, 0, 0, 0, 0x6a];
        for byte in &mut add[3..7] {
            *byte = d as u8 | 0x80;
            d >>= 7;
        }
        add[7] = d as u8 & 0x7f;
        out.push(&add)?;
        if !word.load {
            // Preserve local 2 on both arms, including a store of RA.
            out.push(&[0x20, word.register as u8, 0x21, 2])?;
        }
        // Keep the exact unsigned range check, normalized local 3, swap
        // and width. No instruction before the helper changes the base.
        out.push(code.get(self.mask..self.fallback)?)?;
        out.push(code.get(word.start..word.start + 4 + self.k)?)?;
        // A cached load no longer needs the unused state pointer or drop.
        let end = word.end - usize::from(word.load);
        out.push(code.get(self.fallback + 2..end)?)?;
        Some(())
    }
}
