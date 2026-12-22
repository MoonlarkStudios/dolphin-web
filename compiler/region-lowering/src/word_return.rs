// SPDX-License-Identifier: GPL-2.0-or-later
//! Verify two adjacent integer blocks ending in a conditional bclr and a blr.

use crate::decode::{Instructions, Op, instructions};
use crate::dispatch::Dispatch;
use crate::paired::return_protocol;

#[cfg(test)]
#[path = "word_return_tests.rs"]
mod tests;

/// Publish two (PC, cycles) pairs in body order. The caller must verify
/// the original analysis, source words, layout, relocations and ownership.
/// This checks the control flow and writeback, not the prefix arithmetic.
pub fn word_return_slot(code: &[u8], out: &mut [u32]) -> Option<usize> {
    let head = Dispatch::parse(code)?;
    let &[first, second] = head.entries() else {
        return None;
    };
    head.integer_frame(code)?;
    if first.checked_add(16)? != second {
        return None;
    }
    let mut input = Input {
        code,
        ops: instructions(code)?,
        at: 19,
    };
    input.advance(head.body_start())?;
    input.block(second, true)?;
    input.block(second.checked_add(8)?, false)?;
    return_protocol(&code[input.at..])?;
    input.advance(code.len())?;
    out.get_mut(..4)?.copy_from_slice(&[first, 4, second, 2]);
    Some(2)
}

struct Input<'a> {
    code: &'a [u8],
    ops: Instructions<'a>,
    at: usize,
}

impl Input<'_> {
    fn take(&mut self) -> Option<Op> {
        let op = self.ops.next()?.ok()?;
        self.at = op.end;
        Some(op)
    }

    fn advance(&mut self, end: usize) -> Option<()> {
        while self.at < end {
            self.take()?;
        }
        (self.at == end).then_some(())
    }

    fn exact(&mut self, bytes: &[u8]) -> Option<()> {
        self.code[self.at..].strip_prefix(bytes)?;
        self.advance(self.at + bytes.len())
    }

    fn pc(&mut self, pc: u32) -> Option<()> {
        let op = self.take()?;
        (op.opcode == 0x41 && op.argument == pc).then_some(())
    }

    // The GPR prologue consists of ascending copies from state. Every
    // subsequent GPR assignment must reach a matching dirty flush.
    fn prefix(&mut self, conditional: bool) -> Option<u32> {
        let mut minimum = 8;
        while self.code[self.at..].starts_with(&[0x20, 0, 0x28, 2]) {
            self.exact(&[0x20, 0])?;
            let load = self.take()?;
            let set = self.take()?;
            if set.opcode != 0x21
                || !(minimum..40).contains(&set.argument)
                || load.argument != 20 + 4 * (set.argument - 8)
            {
                return None;
            }
            minimum = set.argument + 1;
        }

        let mut dirty = 0;
        let mut depth = 0usize;
        loop {
            if depth == 0
                && let Some(width) = self.condition(conditional)
            {
                self.advance(self.at + width)?;
                return (dirty != 0).then_some(dirty);
            }
            let op = self.take()?;
            match op.opcode {
                4 => depth += 1,
                0x0b => depth = depth.checked_sub(1)?,
                0x00 | 2 | 3 | 0x0c..=0x0f | 0x12 => return None,
                0x21 | 0x22 => match op.argument {
                    8..=39 if depth == 0 => dirty |= 1 << (op.argument - 8),
                    58 if depth > 0
                        && self.code[..op.end].ends_with(&[
                            0x20, 0, 0x28, 2, 0xf0, 5, 0x21, 58, // helper reload
                        ]) => {}
                    0 | 8..=39 | 56..=58 | 63 | 64 => return None,
                    _ => {}
                },
                _ => {}
            }
        }
    }

    fn condition(&self, conditional: bool) -> Option<usize> {
        let bytes = &self.code[self.at..];
        if !conditional {
            return bytes
                .starts_with(&[0x41, 1, 0x41, 1, 0x71, 4, 0x40])
                .then_some(5);
        }
        // BO 4 or 12 tests EQ, the zero low word of CR field 0..7.
        matches!(bytes,
            [0x41, 1, 0x20, 0, 0x28, 2, field @ 0xa0..=0xd8, 5,
             0x45, 0x41, 0 | 1, 0x46, 0x71, 4, 0x40, ..] if field % 8 == 0
        )
        .then_some(13)
    }

    fn block(&mut self, next: u32, conditional: bool) -> Option<()> {
        let mut dirty = self.prefix(conditional)?;
        self.exact(&[
            4, 0x40, 0x20, 0, 0x20, 0, 0x28, 2, 0xe0, 6, // if taken, load LR
            0x41, 0x7c, 0x71, 0x21, 57, 0x1a, // NPC = LR & ~3, no link
            5, 0x20, 0,
        ])?;
        self.pc(next)?;
        self.exact(&[0x21, 57, 0x1a, 0x0b])?;
        while dirty != 0 {
            let r = dirty.trailing_zeros();
            dirty &= dirty - 1;
            self.exact(&[0x20, 0, 0x20, 8 + r as u8])?;
            let store = self.take()?;
            if store.opcode != 0x36
                || self.code[store.start + 1] != 2
                || store.argument != 20 + 4 * r
            {
                return None;
            }
        }

        let (cycles, depth) = if conditional { (4, 2) } else { (2, 1) };
        // PC = NPC, charge cycles, branch to $X if downcount <= 0.
        self.exact(&[0x20, 57, 0x21, 56, 0x20, 58, 0x41, cycles])?;
        self.exact(&[0x6b, 0x22, 58, 0x41, 0, 0x4c, 0x0d, depth + 1])?;
        if conditional {
            // A direct forward edge takes priority even if LR names B.
            self.exact(&[0x20, 56])?;
            self.pc(next)?;
            self.exact(&[0x46, 0x0d, 0, 0x20, 56])?;
            self.pc(next)?;
            self.exact(&[0x47])?;
        } else {
            self.exact(&[0x41, 1])?;
        }
        self.exact(&[0x21, 63, 0x0c, depth, 0x0b])
    }
}
