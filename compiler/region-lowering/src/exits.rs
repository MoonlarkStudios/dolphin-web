// SPDX-License-Identifier: GPL-2.0-or-later
//! Distinguish pinned, unassembled fragment exits.
//! A helper, conditional branch or budget check can prevent the transfer.
//! These signatures identify candidates. A lowering pass must separately
//! prove that changing an exit preserves guest state and control flow.

use crate::decode::{Instructions, instructions};
use crate::dispatch::Dispatch;
use crate::paths;

#[path = "calls.rs"]
pub(crate) mod calls;
pub use calls::{
    calls, register_save_slot, register_step_slot, return_inline, return_leaf, transfers,
};

#[cfg(test)]
#[path = "exit_tests.rs"]
mod tests;

// PowerPCState on wasm32 has spr at 832. LR and CTR are SPRs 8 and 9.
const LR: u32 = 864;
const CTR: u32 = 868;
pub(crate) const JUMP: &[u8] = &[0x20, 0, 0x12, 0x80, 0x80, 0x80, 0x80, 0];
// flush_frame on wasm32: pc, npc and downcount.
pub(crate) const FLUSH: &[u8] = &[
    0x20, 0, 0x20, 56, 0x36, 2, 0, 0x20, 0, 0x20, 56, 0x36, 2, 4, 0x20, 0, 0x20, 58, 0x36, 2, 0xf0,
    5,
];

#[derive(Clone, Copy)]
struct Call {
    target: u32,
    lr: u32,
    depth: u32,
    cap: usize,
    invoke: usize,
    propagate: usize,
    mismatch: usize,
    resume: usize,
    redispatch: Option<usize>,
}

#[derive(Clone, Copy, Default)]
struct Exit {
    bin: u32,
    budget: usize,
    call: Option<Call>,
}

/// Bins 1–7 are other, known static tail, direct guest call, direct
/// external jump, unconditional linked register branch, unlinked bclr
/// and other register branches. Unused slots are zero. Supply exactly
/// the live prefix from paths::analyze on the same code and dispatch.
pub(crate) fn classify(code: &[u8], head: &Dispatch, blocks: &[paths::Block]) -> Option<[u32; 64]> {
    Some(inspect(code, head, blocks)?.map(|exit| exit.bin))
}

fn inspect(code: &[u8], head: &Dispatch, blocks: &[paths::Block]) -> Option<[Exit; 64]> {
    if blocks.len() != head.len() {
        return None;
    }
    let mut exits = [Exit::default(); 64];
    let mut ops = instructions(code)?;
    let mut start = head.body_start();
    for (i, block) in blocks.iter().enumerate() {
        if block.start != start || start > block.end {
            return None;
        }
        let body = code.get(..block.end)?;
        let mut depth = 0usize;
        let mut previous = [start; 3];
        exits[i].bin = if block.tail.is_some() { 2 } else { 1 };
        loop {
            let op = ops.next()?.ok()?;
            if op.start < start {
                continue;
            }
            if op.start == block.end && op.opcode == 0x0b && depth == 0 {
                start = op.end;
                break;
            }
            let bytes = body.get(op.start..)?;
            if depth == 0 && exits[i].bin == 1 {
                // Only look ahead from a decoded top-level assignment
                // or the if of EmitBranchToRegister.
                let input = || Input {
                    code: body,
                    ops: ops.clone(),
                    at: op.end,
                };
                if bytes.starts_with(&[0x20, 0, 0x41]) {
                    if let Some(exit) = input().direct(head, i) {
                        exits[i] = exit;
                    }
                } else if bytes.starts_with(&[4, 0x40, 0x20, 0, 0x20, 0, 0x28, 2]) {
                    let last = &body[previous[2]..op.start];
                    let three = &body[previous[0]..op.start];
                    if let Some(exit) = input().indirect(head, i, last, three) {
                        exits[i] = exit;
                    }
                }
            }
            previous = [previous[1], previous[2], op.start];
            match op.opcode {
                2..=4 => depth += 1,
                0x0b => depth = depth.checked_sub(1)?,
                _ => {}
            }
        }
    }
    Some(exits)
}

struct Input<'a> {
    code: &'a [u8], // truncated at the end of this body
    ops: Instructions<'a>,
    at: usize,
}

impl Input<'_> {
    fn exact(&mut self, bytes: &[u8]) -> Option<()> {
        if !self.code.get(self.at..)?.starts_with(bytes) {
            return None;
        }
        let end = self.at + bytes.len();
        while self.at < end {
            self.at = self.ops.next()?.ok()?.end;
        }
        (self.at == end).then_some(())
    }

    fn argument(&mut self, opcode: u8) -> Option<u32> {
        let op = self.ops.next()?.ok()?;
        self.at = op.end;
        (op.end <= self.code.len() && op.opcode == opcode).then_some(op.argument)
    }

    fn pc(&mut self) -> Option<u32> {
        let pc = self.argument(0x41)?;
        (pc & 3 == 0).then_some(pc)
    }

    fn memory(&mut self, opcode: u8) -> Option<u32> {
        let aligned = self.code.get(self.at + 1) == Some(&2);
        let offset = self.argument(opcode)?;
        (aligned && offset & 3 == 0).then_some(offset)
    }

    fn charge(&mut self, depth: u8) -> Option<usize> {
        // Ordered dirty GPR stores, then pc = npc and the signed $X test.
        let mut minimum = 8;
        while self.code[self.at..].starts_with(&[0x20, 0]) {
            self.exact(&[0x20, 0])?;
            let local = self.argument(0x20)?;
            if !(minimum..40).contains(&local) || self.memory(0x36)? != 20 + 4 * (local - 8) {
                return None;
            }
            minimum = local + 1;
        }
        self.exact(&[0x20, 57, 0x21, 56, 0x20, 58])?;
        if self.argument(0x41)? as i32 <= 0 {
            return None;
        }
        self.exact(&[0x6b, 0x22, 58, 0x41, 0, 0x4c])?;
        let budget = self.at;
        self.exact(&[0x0d, depth + 1])?;
        Some(budget)
    }

    fn indirect(mut self, head: &Dispatch, i: usize, last: &[u8], three: &[u8]) -> Option<Exit> {
        // bclr ANDs the CTR and CR conditions. bcctr only tests CR.
        self.exact(&[0x20, 0, 0x20, 0])?;
        let target = self.memory(0x28)?;
        let unconditional = match target {
            LR if last == [0x71] => three == [0x41, 1, 0x41, 1, 0x71],
            CTR if last == [0x41, 1] => true,
            CTR if last == [0x46] => false,
            _ => return None,
        };
        self.exact(&[0x41, 0x7c, 0x71, 0x21, 57, 0x1a])?; // NPC = SPR & ~3
        let link = if self.code[self.at..].starts_with(&[0x20, 0]) {
            self.exact(&[0x20, 0])?;
            let lr = self.pc()?;
            if self.memory(0x36)? != LR {
                return None;
            }
            Some(lr)
        } else {
            None
        };
        self.exact(&[5, 0x20, 0])?;
        let next = self.pc()?;
        if link.is_some_and(|lr| lr != next) {
            return None;
        }
        self.exact(&[0x21, 57, 0x1a, 0x0b])?;
        let depth = (head.len() - i) as u8;
        let budget = self.charge(depth)?;
        // Only a conditional transfer or a link names a successor.
        if (!unconditional || link.is_some())
            && let Some(j) = head.index(next)
            && j > i
        {
            self.exact(&[0x20, 56])?;
            if self.pc()? != next {
                return None;
            }
            self.exact(&[0x46])?;
            if !head.requires_fp(i) && head.requires_fp(j) {
                self.exact(&[0x20, 64, 0x45, 0x71])?;
            }
            self.exact(&[0x0d, (j - i - 1) as u8])?;
        }
        let returning = target == LR && link.is_none();
        if returning && !unconditional {
            self.exact(&[0x20, 56])?;
            if self.pc()? != next {
                return None;
            }
            self.exact(&[0x47])?;
        } else {
            self.exact(&[0x41, u8::from(returning)])?;
        }
        self.exact(&[0x21, 63, 0x0c, depth])?;
        let bin = match (link, unconditional, returning) {
            (Some(_), true, _) => 5,
            (_, _, true) => 6,
            _ => 7,
        };
        (self.at == self.code.len()).then_some(Exit {
            bin,
            budget,
            call: None,
        })
    }

    fn direct(mut self, head: &Dispatch, i: usize) -> Option<Exit> {
        let first = self.pc()?;
        let linked = self.code[self.at..].starts_with(&[0x36, 2]);
        let target = if linked {
            if self.memory(0x36)? != LR {
                return None;
            }
            self.exact(&[0x20, 0])?;
            self.pc()?
        } else {
            first
        };
        self.exact(&[0x21, 57, 0x1a])?;
        let budget = self.charge((head.len() - i) as u8)?;
        self.exact(FLUSH)?;
        if head.index(target).is_some() {
            return None;
        }
        let call = if linked {
            Some(self.call(head, i, first, target)?)
        } else {
            self.exact(JUMP)?;
            None
        };
        (self.at == self.code.len()).then_some(Exit {
            bin: if linked { 3 } else { 4 },
            budget,
            call,
        })
    }

    fn load(&mut self, offset: u32) -> Option<()> {
        self.exact(&[0x20, 0])?;
        (self.memory(0x28)? == offset).then_some(())
    }

    fn add(&mut self, offset: u32, delta: u8) -> Option<()> {
        self.exact(&[0x20, 0])?;
        self.load(offset)?;
        self.exact(&[0x41, delta, 0x6a])?;
        (self.memory(0x36)? == offset).then_some(())
    }

    fn call(&mut self, head: &Dispatch, i: usize, lr: u32, target: u32) -> Option<Call> {
        // BuildRegionFragment's depth cap, tail-call fallback and stats.
        // region_call_depth is followed by stats_on and six counters.
        self.exact(&[0x20, 0])?;
        let depth = self.memory(0x28)?;
        let peak = depth.checked_add(28)?;
        self.exact(&[0x41, 0xc0, 0, 0x4f, 4, 0x40])?;
        self.add(depth + 24, 1)?;
        let cap = self.at + 2; // after local.get 0
        self.exact(JUMP)?;
        self.exact(&[0x0b])?;
        self.add(depth, 1)?;
        self.load(depth + 4)?;
        self.exact(&[4, 0x40])?;
        self.add(depth + 8, 1)?;
        self.exact(&[0x20, 0])?;
        for offset in [depth, peak, depth, peak] {
            self.load(offset)?;
        }
        self.exact(&[0x4b, 0x1b])?;
        if self.memory(0x36)? != peak {
            return None;
        }
        self.exact(&[0x0b, 0x20, 0])?;
        let invoke = self.at;
        self.exact(&[0x10, 0x80, 0x80, 0x80, 0x80, 0])?;
        self.add(depth, 0x7f)?;
        // Propagate every status except 3 at the exact continuation PC.
        self.exact(&[0x22, 3, 0x41, 3, 0x47, 4, 0x40])?;
        let propagate = self.at;
        self.exact(&[0x20, 3, 0x0f, 0x0b])?;
        self.load(0)?;
        if self.pc()? != lr {
            return None;
        }
        self.exact(&[0x47, 4, 0x40])?;
        self.add(depth + 16, 1)?;
        let mismatch = self.at;
        self.exact(&[0x41, 3, 0x0f, 0x0b])?;
        let resume = self.at;
        for local in [56, 57] {
            if self.pc()? != lr {
                return None;
            }
            self.exact(&[0x21, local])?;
        }
        self.load(752)?;
        self.exact(&[0x21, 58])?;
        let mut call = Call {
            target,
            lr,
            depth,
            cap,
            invoke,
            propagate,
            mismatch,
            resume,
            redispatch: None,
        };
        if let Some(j) = head.index(lr)
            && j > i
        {
            let label = (j - i - 1) as u8;
            if head.requires_fp(i) || !head.requires_fp(j) {
                self.exact(&[0x0c, label])?;
                return Some(call);
            }
            self.exact(&[0x20, 64, 0x45, 0x0d, label])?;
        }
        call.redispatch = Some(self.at);
        self.exact(&[0x41, 0, 0x21, 63, 0x0c, (head.len() - i) as u8])?;
        Some(call)
    }
}
