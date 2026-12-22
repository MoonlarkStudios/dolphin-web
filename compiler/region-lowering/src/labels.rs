// SPDX-License-Identifier: GPL-2.0-or-later
//! Give a block two entries. Ordinary dispatch reloads every GPR. A
//! direct edge with matching locals can skip a subset of the loads.

use crate::decode::{Op, instructions};
use crate::dispatch::Dispatch;
use crate::forward::{Block, analyze, load_bytes};
use crate::lower::Summary;

#[cfg(test)]
#[path = "label_tests.rs"]
mod tests;

/// Forward cached GPRs on proven direct branches in a pinned region body.
///
/// The caller and relocation assumptions of [`crate::lower`] apply.
/// The destination may need three extra bytes per later block (up to 189).
/// On refusal discard the destination. Neither the original code nor the
/// offsets change on refusal. Successful calls update offsets in place.
pub fn lower_forward(code: &[u8], offsets: &mut [u32], output: &mut [u8]) -> Option<Summary> {
    let head = Dispatch::parse(code)?;
    let blocks = analyze(code, &head)?;
    let plan = Plan::choose(&blocks[..head.len()]);
    if plan.count() == 0 || !offsets.is_sorted() {
        return None;
    }
    let length = code.len() + 3 * plan.count();
    let output = output.get_mut(..length)?;
    plan.copy(code, head.labels_end(), output)?;
    let probe = plan.retarget(code, head.labels_end(), offsets, output)?;
    plan.move_sites(head.labels_end(), offsets);
    Some(Summary {
        probe_offset: probe,
        output_bytes: length,
        forwarded: plan.skip.iter().map(|bits| bits.count_ones()).sum(),
        ..Summary::default()
    })
}

struct Plan<'a> {
    blocks: &'a [Block],
    // The largest subset shared with one direct predecessor. Other
    // predecessors may skip these loads only if they prove the entire set.
    skip: [u32; 64],
    // Number of extra labels for blocks with index strictly below i.
    before: [usize; 65],
}

impl<'a> Plan<'a> {
    fn choose(blocks: &'a [Block]) -> Self {
        let mut skip = [0u32; 64];
        for source in blocks {
            let mut targets = source.targets;
            while targets != 0 {
                let i = targets.trailing_zeros() as usize;
                targets &= targets - 1;
                let common = source.available & blocks[i].loaded;
                if common.count_ones() > skip[i].count_ones() {
                    skip[i] = common;
                }
            }
        }
        let mut before = [0; 65];
        for i in 0..blocks.len() {
            before[i + 1] = before[i] + usize::from(skip[i] != 0);
        }
        Self {
            blocks,
            skip,
            before,
        }
    }

    fn count(&self) -> usize {
        self.before[self.blocks.len()]
    }

    fn copy(&self, code: &[u8], start: usize, out: &mut [u8]) -> Option<()> {
        // All opening labels are consecutive identical void blocks. Only
        // their closing positions and the remapped depths identify them.
        out[..start].copy_from_slice(&code[..start]);
        let mut write = start;
        for _ in 0..self.count() {
            out[write..write + 2].copy_from_slice(&[2, 0x40]);
            write += 2;
        }
        let mut read = start;
        for (i, block) in self.blocks.iter().enumerate() {
            if self.skip[i] == 0 {
                continue;
            }
            let part = code.get(read..block.start)?;
            out.get_mut(write..write + part.len())?
                .copy_from_slice(part);
            write += part.len();
            // The end of $ready_i separates the bypassed and required loads.
            write += block.prologue(code, self.skip[i], &[0x0b], &mut out[write..])?;
            read = block.start + load_bytes(block.loaded);
        }
        out[write..].copy_from_slice(&code[read..]);
        Some(())
    }

    fn retarget(
        &self,
        code: &[u8],
        start: usize,
        offsets: &[u32],
        out: &mut [u8],
    ) -> Option<usize> {
        let mut sites = offsets.iter().copied().peekable();
        let mut first = 0; // innermost remaining original body label
        let mut nested = 0;
        let mut probe = None;
        let mut prologue_end = 0;
        for item in instructions(code)? {
            let op = item.ok()?;
            while let Some(site) = sites.next_if(|&at| (at as usize) < op.end) {
                if op.start < prologue_end || !relocatable(op, site as usize) {
                    return None;
                }
            }
            if op.start < start || first == self.blocks.len() {
                continue;
            }
            let shift = 2 * self.count() + self.before[first];
            match op.opcode {
                2..=4 => nested += 1,
                0x0b if nested > 0 => nested -= 1,
                0x0b => {
                    let block = &self.blocks[first];
                    if op.end != block.start {
                        return None;
                    }
                    if self.skip[first] != 0 {
                        prologue_end = op.end + load_bytes(block.loaded);
                    }
                    first += 1;
                }
                0x0c..=0x0e => {
                    let direct = first > 0 && nested == 0 && op.opcode != 0x0e;
                    for at in label_bytes(code, op)? {
                        let old = usize::from(code[at]);
                        let Some(relative) = old.checked_sub(nested) else {
                            continue; // internal to a helper or the FP guard
                        };
                        let target = first + relative;
                        let limit = target.min(self.blocks.len());
                        let mut depth = old + self.before[limit] - self.before[first];
                        if direct && self.can_skip(first - 1, target) {
                            depth += 1; // $ready immediately surrounds the original label
                            probe.get_or_insert(op.start + shift);
                        }
                        if depth >= 128 {
                            return None;
                        }
                        out[at + shift] = depth as u8;
                    }
                }
                _ => {}
            }
            // Account for the function, $X, $L and $D in the nesting bound.
            let remaining = self.blocks.len() - first + self.count() - self.before[first];
            if 4 + remaining + nested > 128 {
                return None;
            }
        }
        if sites.next().is_some() || first != self.blocks.len() {
            return None;
        }
        probe
    }

    fn can_skip(&self, from: usize, to: usize) -> bool {
        let source = self.blocks[from];
        to < self.blocks.len()
            && self.skip[to] != 0
            && source.targets & (1 << to) != 0
            && source.available & self.skip[to] == self.skip[to]
    }

    // All sites in moved prologues were rejected. The remaining sites
    // move by the two-byte openings and preceding one-byte ends only.
    fn move_sites(&self, start: usize, offsets: &mut [u32]) {
        let mut first = 0;
        for site in offsets {
            let old = *site as usize;
            if old < start {
                continue;
            }
            while first < self.blocks.len() && self.blocks[first].start <= old {
                first += 1;
            }
            *site += (2 * self.count() + self.before[first]) as u32;
        }
    }
}

// Only hints and padded helper, tail-call and heap sites occur in the
// pinned emitter. Never let a relocation change a label or GPR slot.
pub(crate) fn relocatable(op: Op, at: usize) -> bool {
    match op.opcode {
        0x04 | 0x0d => at == op.start,
        0x10 | 0x12 | 0x41 => at == op.start + 1 && at + 5 == op.end,
        0x28..=0x3e => at >= op.start + 2 && at + 5 == op.end,
        _ => false,
    }
}

fn label_bytes(code: &[u8], op: Op) -> Option<core::ops::Range<usize>> {
    let mut at = op.start + 1;
    if op.opcode == 0x0e {
        // The instruction decoder already checked the vector length.
        while *code.get(at)? >= 128 {
            at += 1;
        }
        at += 1;
    }
    let bytes = code.get(at..op.end)?;
    bytes.iter().all(|&label| label < 128).then_some(at..op.end)
}
