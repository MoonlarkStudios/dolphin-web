// SPDX-License-Identifier: GPL-2.0-or-later
//! Replace a sparse PC comparison chain with a compact table, optionally
//! keeping a few distant targets as direct tests. Leave the FP gate and
//! every label in place, including entries internal to this fragment.
use crate::decode::instructions;
use crate::dispatch::Dispatch;
use crate::edits::Edits;
use crate::lower::Summary;

#[cfg(test)]
#[path = "table_tests.rs"]
mod tests;

const MAX_BLOCKS: usize = 64;
const MIN_ENTRIES: usize = 6;
const MAX_OUTLIERS: usize = 4;
// local.get 56, i32.const, i32.eq, br_if, then a final br to $D.
const MAX_BYTES: usize = MAX_BLOCKS * (2 + 6 + 1 + 2) + 2;

pub(crate) fn lower(code: &mut [u8], offsets: &mut [u32], scratch: &mut [u8]) -> Option<Summary> {
    let head = Dispatch::parse(code)?;
    // Count internal labels, including entries the assembler does not export.
    if head.len() < MIN_ENTRIES {
        return None;
    }
    let start = head.main_start();
    let end = head.body_start() - 1; // retain the end of $b0
    let mut rows = [&[][..]; MAX_BLOCKS];
    let mut used = 0;
    let mut from = start;
    let mut sites = offsets.iter().copied().peekable();
    let mut ops = instructions(code)?;
    for item in ops.by_ref() {
        let op = item.ok()?;
        // Only XER.SO and FP-off hints can precede the bodies. This
        // excludes a relocated PC even in a comparison we would retain.
        while let Some(site) = sites.next_if(|&at| (at as usize) < op.end) {
            if op.opcode != 0x04 || site as usize != op.start {
                return None;
            }
        }
        if op.start >= start && op.opcode == 0x0d {
            *rows.get_mut(used)? = &code[from..op.end];
            from = op.end;
            used += 1;
        }
        if op.end == head.body_start() {
            break;
        }
    }
    if used != head.len() || from + 2 != end {
        return None; // already a br_table
    }
    let rows = &rows[..used];
    let table = Table::choose(head.entries(), rows)?;
    let mut bytes = [used as u8; MAX_BYTES]; // holes and default go to $D
    let (len, probe) = table.emit(head.entries(), rows, &mut bytes);
    if len + table.count > end - start {
        return None;
    }
    // Only a profitable table needs the bodies. Resume the same decoder so
    // nested labels and local indices are checked before we change any bytes.
    if !ops.all(|op| op.is_ok()) {
        return None;
    }
    let mut edits = Edits::new(scratch, code.len())?;
    edits.remove(start + len..end);
    let output_bytes = edits.apply(code, offsets, |out| {
        out[start..start + len].copy_from_slice(&bytes[..len]);
    })?;
    Some(Summary {
        tables: table.count as u32,
        probe_offset: start + probe,
        output_bytes,
        ..Summary::default()
    })
}

struct Table {
    base: u32,
    span: usize,
    count: usize,
}

impl Table {
    // Dispatch verified distinct word-aligned PCs. Subtraction wraps
    // exactly as i32.sub, so lower PCs are out of range. At execution
    // rotr by two also sends any misaligned PC to the default label.
    fn index(&self, pc: u32) -> Option<usize> {
        let word = (pc.wrapping_sub(self.base) / 4) as usize;
        (word < self.span).then_some(word)
    }

    fn choose(pcs: &[u32], rows: &[&[u8]]) -> Option<Self> {
        let mut sorted = [0; MAX_BLOCKS];
        let sorted = &mut sorted[..pcs.len()];
        sorted.copy_from_slice(pcs);
        sorted.sort_unstable();
        // Try the largest groups first. Splitting up to four outliers
        // between the two extremes gives at most 15 candidate intervals.
        for skipped in 0..=MAX_OUTLIERS {
            let count = pcs.len().checked_sub(skipped)?;
            if count < MIN_ENTRIES {
                break;
            }
            let mut best: Option<Self> = None;
            for group in sorted.windows(count) {
                let base = group[0];
                let span = ((group[count - 1] - base) / 4 + 1) as usize;
                if span > MAX_BYTES {
                    continue;
                }
                let table = Self { base, span, count };
                // Reuse local.get and the original signed LEB for the
                // lowest PC. The other rows and the final br disappear.
                let mut freed = 2;
                for (&pc, row) in pcs.iter().zip(rows) {
                    if table.index(pc).is_some() {
                        freed += if pc == base { 3 } else { row.len() };
                    }
                }
                // sub, const 2, rotr, br_table, unsigned span, labels, default
                let needed = 5 + 1 + usize::from(span >= 128) + span + 1;
                if freed >= needed + count && best.as_ref().is_none_or(|b| span < b.span) {
                    best = Some(table);
                }
            }
            if best.is_some() {
                return best;
            }
        }
        None
    }

    fn emit(&self, pcs: &[u32], rows: &[&[u8]], out: &mut [u8]) -> (usize, usize) {
        let mut pos = 0;
        let mut base = &[][..];
        for (&pc, &row) in pcs.iter().zip(rows) {
            if pc == self.base {
                base = &row[..row.len() - 3];
            } else if self.index(pc).is_none() {
                out[pos..pos + row.len()].copy_from_slice(row);
                pos += row.len();
            }
        }
        out[pos..pos + base.len()].copy_from_slice(base);
        pos += base.len();
        out[pos..pos + 5].copy_from_slice(&[0x6b, 0x41, 2, 0x78, 0x0e]);
        let probe = pos + 4;
        pos += 5;
        if self.span >= 128 {
            out[pos] = self.span as u8 | 0x80;
            pos += 1;
            out[pos] = (self.span >> 7) as u8;
        } else {
            out[pos] = self.span as u8;
        }
        pos += 1;
        for (label, &pc) in pcs.iter().enumerate() {
            if let Some(index) = self.index(pc) {
                out[pos + index] = label as u8;
            }
        }
        (pos + self.span + 1, probe)
    }
}
