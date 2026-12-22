// SPDX-License-Identifier: GPL-2.0-or-later
//! Direct exits from a conditional branch with two constant next PCs.
//!
//! Preserve the predicate, both assignments, the dirty register flush,
//! the cycle charge and the original budget exit. Only the residual
//! dispatch after these effects is eligible for a different label.
use crate::decode::{Instructions, Op, instructions};
use crate::dispatch::Dispatch;
use crate::edits::Edits;
use crate::paths::SET_NPC;

#[cfg(test)]
#[path = "branch_tests.rs"]
mod tests;

const PC: u32 = 56;
const NPC: u32 = 57;
const BUDGET: u32 = 58;
const RETURNING: u32 = 63;

#[derive(Clone, Copy, Default)]
struct Patch {
    at: usize,
    label: u8,
}

/// One final branch per block. Patches apply to original instruction
/// offsets only after the complete input and all edits have been checked.
pub(crate) struct Branches {
    patches: [Patch; 64],
    count: usize,
    probe: usize,
    pub(crate) may_repeat: bool,
}

impl Branches {
    pub(crate) fn scan(code: &[u8], sites: &[u32], edits: &mut Edits<'_>) -> Option<Self> {
        let head = Dispatch::parse(code)?;
        let mut result = Self {
            patches: [Patch::default(); 64],
            count: 0,
            probe: 0,
            may_repeat: false,
        };
        let mut block = 0;
        let mut depth = 0;
        let mut head_sites = sites.iter().copied().peekable();
        let mut ops = instructions(code)?;
        while let Some(next) = ops.next() {
            let op = next.ok()?;
            if op.start < head.body_start() {
                // Neither the PCs nor the target table may change during
                // assembly. Only the entry checks carry branch hints here.
                while let Some(site) = head_sites.next_if(|&at| (at as usize) < op.end) {
                    if site as usize != op.start || op.opcode != 0x04 {
                        return None;
                    }
                }
                continue;
            }
            if block >= head.len() {
                continue;
            }
            if depth == 0
                && op.opcode == 0x04
                && code[op.start..].starts_with(&[4, 0x40, 0x20, 0, 0x41])
            {
                let mut tail = Tail {
                    code,
                    ops: ops.clone(),
                };
                if let Some(found) = tail.recognize(&head, block, sites) {
                    if result.count == 0 {
                        // Each original arm loses a local.get and a drop.
                        // Charge visits only at the actual new branch.
                        let shortened = found
                            .arms
                            .iter()
                            .map(|a| a.push.end - a.push.start + 1)
                            .sum::<usize>();
                        result.probe = found
                            .skip
                            .unwrap_or(found.patch.at - 1)
                            .checked_sub(shortened)?;
                    }
                    *result.patches.get_mut(result.count)? = found.patch;
                    result.count += 1;
                    found.mark(edits);
                }
            }
            match op.opcode {
                0x02..=0x04 => depth += 1,
                0x0b if depth == 0 => block += 1,
                0x0b => depth -= 1,
                // A repeat requires at least one static arm assigning this
                // body's own PC to NPC. Check both arms at any depth. A
                // match only requests the normal, complete repeat proof.
                0x41 if op.argument == head.entries()[block]
                    && code[op.end..].starts_with(SET_NPC) =>
                {
                    result.may_repeat = true;
                }
                _ => {}
            }
        }
        (block == head.len()).then_some(result)
    }

    pub(crate) fn count(&self) -> u32 {
        self.count as u32
    }

    pub(crate) fn probe(&self) -> usize {
        self.probe
    }

    pub(crate) fn redirect(&self, code: &mut [u8]) {
        for patch in &self.patches[..self.count] {
            code[patch.at] = patch.label;
        }
    }
}

struct Arm {
    push: Op,
    target: u32,
    drop: Op,
}

struct Found {
    arms: [Arm; 2],
    patch: Patch,
    skip: Option<usize>,
}

impl Found {
    fn mark(&self, edits: &mut Edits<'_>) {
        // Preserve the negative self-edge proof. Deletions follow an if
        // or else, an NPC set (leaving else or end), or a br_if before
        // the final br. None can create a new constant followed by SET_NPC.
        // Redirection changes only a label, preserving all block indices.
        // Both arms store NPC in a local. Remove the unused state pointer
        // and its matching drop from each arm.
        for arm in &self.arms {
            edits.remove(arm.push.start..arm.push.end);
            edits.remove(arm.drop.start..arm.drop.end);
        }
        if let Some(start) = self.skip {
            edits.remove(start..self.patch.at - 1);
        }
    }
}

struct Tail<'a> {
    code: &'a [u8],
    ops: Instructions<'a>,
}

impl Tail<'_> {
    fn take(&mut self, opcode: u8) -> Option<Op> {
        let op = self.ops.next()?.ok()?;
        (op.opcode == opcode).then_some(op)
    }

    fn expect(&mut self, opcode: u8, argument: u32) -> Option<Op> {
        self.take(opcode).filter(|op| op.argument == argument)
    }

    fn branch(&mut self, opcode: u8, label: usize) -> Option<Op> {
        let op = self.take(opcode)?;
        (op.end == op.start + 2 && usize::from(self.code[op.start + 1]) == label).then_some(op)
    }

    fn arm(&mut self) -> Option<Arm> {
        let push = self.expect(0x20, 0)?;
        let target = self.take(0x41)?.argument;
        if target & 3 != 0 {
            return None;
        }
        self.expect(0x21, NPC)?;
        let drop = self.take(0x1a)?;
        Some(Arm { push, target, drop })
    }

    fn charge(&mut self, loop_depth: usize) -> Option<usize> {
        // Only canonical unconditional GPR flushes may precede pc = npc.
        loop {
            let source = self.take(0x20)?.argument;
            if source == NPC {
                break;
            }
            if source != 0 {
                return None;
            }
            let register = self.take(0x20)?.argument.checked_sub(8)?;
            if register >= 32 {
                return None;
            }
            self.expect(0x36, 20 + 4 * register)?;
        }
        self.expect(0x21, PC)?;
        self.expect(0x20, BUDGET)?;
        self.take(0x41)?;
        self.take(0x6b)?;
        self.expect(0x22, BUDGET)?;
        self.expect(0x41, 0)?;
        self.take(0x4c)?;
        Some(self.branch(0x0d, loop_depth + 1)?.start)
    }

    fn recognize(&mut self, head: &Dispatch, block: usize, sites: &[u32]) -> Option<Found> {
        let taken = self.arm()?;
        self.take(0x05)?;
        let other = self.arm()?;
        self.take(0x0b)?;
        let loop_depth = head.len() - block;
        let hint = self.charge(loop_depth)?;
        let mut remaining = [Some(taken.target), Some(other.target)];
        let mut last = None;
        loop {
            let op = self.ops.next()?.ok()?;
            if op.opcode == 0x41 && op.argument == 0 {
                break;
            }
            if op.opcode != 0x20 || op.argument != PC {
                return None;
            }
            let target = self.take(0x41)?.argument;
            if !remaining.contains(&Some(target)) {
                return None;
            }
            let depth = head.index(target)?.checked_sub(block + 1)?;
            self.take(0x46)?;
            // A gated jump may fall through when FP is disabled. It must
            // retain the full head and its mode check.
            self.branch(0x0d, depth)?;
            for pc in &mut remaining {
                if *pc == Some(target) {
                    *pc = None;
                }
            }
            last = Some((op.start, depth));
        }
        self.expect(0x21, RETURNING)?;
        let jump = self.branch(0x0c, loop_depth)?;
        self.take(0x0b)?;
        let from = sites.partition_point(|&offset| (offset as usize) < taken.push.start);
        if sites[from..]
            .iter()
            .take_while(|&&offset| (offset as usize) < jump.end)
            .any(|&offset| offset as usize != hint)
        {
            return None;
        }

        let (skip, label) = if remaining == [None, None] {
            // Every outcome names a forward block. If all earlier tests
            // failed, jump directly to the last one, preserving local 63.
            let (start, depth) = last?;
            (Some(start), depth)
        } else {
            // Every residual PC misses the fragment. Keep returning = 0
            // and go straight to the original dispatcher exit ($D).
            if remaining
                .into_iter()
                .flatten()
                .any(|pc| head.index(pc).is_some())
            {
                return None;
            }
            (None, loop_depth - 1)
        };
        let patch = Patch {
            at: jump.start + 1,
            label: u8::try_from(label).ok()?,
        };
        Some(Found {
            arms: [taken, other],
            patch,
            skip,
        })
    }
}
