// SPDX-License-Identifier: GPL-2.0-or-later
//! Recognize the pinned multiple-register restore before or after the batch.

use crate::access::access;
use crate::decode::{block_instructions, instructions};
use crate::dispatch::Dispatch;
use crate::paired::return_protocol;
use crate::paths;
use crate::writer::Writer;

#[cfg(test)]
#[path = "register_restore_tests.rs"]
mod tests;

const CYCLES: u8 = 41;
const GPRS: u32 = 0xffff_e000; // r13..r31
const PRELOAD: u32 = GPRS | (1 << 3) | (1 << 4);
const DIRTY: u32 = GPRS | (1 << 4);
const FRAME: &[u8] = &[
    0x20, 0, 0x2d, 0, 0xf5, 5, 0x41, 2, 0x71, 4, 0x40, 0x41, 1, 0x0f, 0x0b, // XER.SO
    0x20, 0, 0x28, 2, 0, 0x21, 56, 0x20, 0, 0x28, 2, 0, 0x21, 57, // PC and NPC
    0x20, 0, 0x28, 2, 0xf0, 5, 0x21, 58, // downcount
];

/// Return [entry start, exclusive end after dirty stores, cycles].
///
/// The host authenticates the complete original source, analysis, layout,
/// owner and relocation records, and checks the lowered copy separately.
/// Keep the original expression as a fallback inside one new void block.
/// Only the existing NPC assignment and budget trailer may follow the join.
pub fn register_restore_slot(code: &[u8], pc: u32, words: &[u32; 22]) -> Option<[u32; 3]> {
    let head = Dispatch::parse(code).or_else(|| Dispatch::parse_compact(code))?;
    let blocks = paths::analyze(code, &head)?;
    let index = head.index(pc)?;
    let next_pc = pc.checked_add(88)?;
    let successor = head.index(next_pc)?;
    head.index(pc + 4)?; // separate entry into the scalar suffix
    if pc == 0 || successor <= index || !code.get(19..)?.starts_with(FRAME) {
        return None;
    }
    // Dispatch::parse accepts both integer frames (with or without a
    // saved MSR local). Exclude any additional FP gate or altered head.
    if head.labels_end() != 19 + FRAME.len() + 6 + 2 * head.len() {
        return None;
    }
    let miss = blocks[head.len() - 1].end + 1;
    return_protocol(code.get(miss..)?)?;
    independent(code, &head, miss)?;

    let block = blocks[index];
    let mut cursor = Cursor {
        code,
        at: block.start,
    };
    cursor.gprs(PRELOAD, true)?;
    let heap = cursor.multiple(words[0], pc)?;
    cursor.scalar(&words[1..], heap)?;
    cursor.gprs(DIRTY, false)?;
    let end = cursor.at;
    cursor.tail(
        next_pc,
        (head.len() - index) as u8,
        (successor - index - 1) as u8,
    )?;
    (cursor.at == block.end).then_some([block.start as u32, end as u32, u32::from(CYCLES)])
}

// No dispatch entry may inherit a scratch or GPR local whose value differs
// between the two arms. Count writes inside a nested control construct
// only while still in the same arm. A branch can skip the entire arm.
fn independent(code: &[u8], head: &Dispatch, miss: usize) -> Option<()> {
    const CHANGED: u64 = 0b1110 | (1 << 59) | ((PRELOAD as u64) << 8);
    let mut stack = [0_u64; 128];
    let mut depth: usize = 0;
    let mut defined = 0;
    for op in instructions(code)? {
        let op = op.ok()?;
        if op.start < head.body_start() || op.start >= miss {
            continue;
        }
        match op.opcode {
            2..=4 => {
                *stack.get_mut(depth)? = defined;
                depth += 1;
            }
            5 => defined = stack[depth.checked_sub(1)?],
            11 if depth == 0 => defined = 0,
            11 => {
                depth -= 1;
                defined = stack[depth];
            }
            0x20..=0x22 if op.argument < 64 => {
                let bit = 1_u64 << op.argument;
                if op.opcode != 0x20 {
                    defined |= bit;
                } else if bit & CHANGED & !defined != 0 {
                    return None;
                }
            }
            _ => {}
        }
    }
    (depth == 0).then_some(())
}

// Every match starts and ends on a decoded instruction boundary. The only
// permitted early exit is the system helper's nested halt return. No branch
// in the wrapped interval can acquire a different target at the new depth.
struct Cursor<'a> {
    code: &'a [u8],
    at: usize,
}

impl<'a> Cursor<'a> {
    fn exact(&mut self, bytes: &[u8]) -> Option<()> {
        self.code.get(self.at..)?.strip_prefix(bytes)?;
        self.at += bytes.len();
        Some(())
    }

    fn constant(&mut self, value: i32) -> Option<()> {
        let mut bytes = [0; 6];
        let mut expected = Writer::new(&mut bytes);
        expected.i32_const(value)?;
        self.exact(expected.finish())
    }

    fn gprs(&mut self, mut mask: u32, load: bool) -> Option<()> {
        while mask != 0 {
            let reg = mask.trailing_zeros() as u8;
            mask &= mask - 1;
            let offset = 20 + 4 * reg;
            self.exact(&[0x20, 0])?;
            if load {
                self.exact(&[0x28, 2, offset])?;
            } else {
                self.exact(&[0x20, 8 + reg, 0x36, 2, offset])?;
            }
            if offset >= 128 {
                self.exact(&[1])?;
            }
            if load {
                self.exact(&[0x21, 8 + reg])?;
            }
        }
        Some(())
    }

    fn multiple(&mut self, word: u32, pc: u32) -> Option<&'a [u8]> {
        if word & 0xffff_0003 != 0xb9a3_0000 {
            return None; // lmw r13,d(r3)
        }
        self.exact(&[0x20, 11])?;
        self.constant(i32::from(word as i16))?;
        self.exact(&[
            0x6a, 0x21, 1, 0x20, 0, 0x28, 2, 0xe0, 5, 0x41, 1, 0x71, 0x45,
        ])?;
        // Accept precisely the original guard or its aligned rotate form.
        const ALIGN: &[u8] = &[0x20, 1, 0x41, 3, 0x71, 0x45, 0x71];
        let raw = self.exact(ALIGN).is_some();
        self.exact(&[0x20, 1])?;
        self.constant(i32::MIN)?;
        self.exact(&[0x73])?;
        self.constant(0xbfff_ffff_u32 as i32)?;
        self.exact(&[0x71])?;
        let limit = (24 << 20) - 19 * 4;
        if raw {
            self.constant(limit)?;
        } else {
            self.exact(&[0x41, 2, 0x78])?;
            self.constant(limit / 4)?;
        }
        self.exact(&[0x4d, 0x71, 4, 0x40])?;
        let heap = self.code.get(self.at + 3..self.at + 8)?;
        if heap[..4].iter().any(|b| *b < 128) || heap[4] >= 128 {
            return None;
        }
        for i in 0..19 {
            self.exact(&[0x20, 0, 0x41])?;
            self.exact(heap)?;
            self.exact(&[0x20, 1])?;
            self.constant(0x3fff_ffff)?;
            self.exact(&[0x71, 0x6a, 0x28, 0, i * 4, 0x21, 2])?;
            self.exact(&[
                0x20,
                2,
                0x41,
                8,
                0x77,
                0x41,
                0xff,
                0x81,
                0xfc,
                7,
                0x71,
                0x20,
                2,
                0x41,
                8,
                0x78,
                0x41,
                0x80,
                0xfe,
                0x83,
                0x78,
                0x71,
                0x72,
                0x21,
                21 + i,
                0x1a,
            ])?;
        }
        self.exact(&[5])?;
        self.gprs(GPRS, false)?;
        self.exact(&[0x20, 0])?;
        self.constant(word as i32)?;
        self.constant(pc as i32)?;
        self.exact(&[
            0x41, 11, 0x41, 0, // cumulative lmw charge, unused argument
            0x20, 0, 0x20, 58, 0x36, 2, 0xf0, 5, // budget
            0x20, 0, 0x20, 56, 0x36, 2, 0, 0x20, 0, 0x20, 57, 0x36, 2, 4, // PC, NPC
            0x10, 0x80, 0x80, 0x80, 0x80, 0, // system
            0x20, 0, 0x28, 2, 0xf0, 5, 0x21, 58, 0x20, 0, 0x28, 2, 4, 0x21, 57, 4, 0x40, 0x41, 2,
            0x0f, 11,
        ])?;
        self.gprs(PRELOAD, true)?;
        self.exact(&[11])?;
        Some(heap)
    }

    fn scalar(&mut self, words: &[u32], heap: &[u8]) -> Option<()> {
        for (i, pair) in words.chunks(2).enumerate() {
            let mut ops = block_instructions(self.code, self.at)?;
            let load = access(self.code, ops.next()?.ok()?, ops)?;
            let word = 0x8083_0000 | (load.displacement as u32 & 0xffff); // lwz r4,d(r3)
            if !load.load
                || load.base != 11
                || load.register != 12
                || pair[0] != word
                || word & 3 != 0
                || self.code.get(load.guard + 3..load.guard + 8)? != heap
                || !self.code[..load.helper].ends_with(&[0x36, 2, 0xf0, 5, 0x10])
                || !self.code[load.helper + 5..].starts_with(&[0x20, 0, 0x28, 2, 0xf0, 5, 0x21, 58])
            {
                return None;
            }
            self.at = load.end;
            match i {
                0..=6 => self.mtspr(pair[1], 913 + i as u32)?,
                7 if pair[1] == 0x7c8f_f120 => self.mtcr()?,
                8 => self.mtspr(pair[1], 8)?,
                9 => self.mtspr(pair[1], 9)?,
                10 => {}
                _ => return None,
            }
        }
        Some(())
    }

    fn mtspr(&mut self, word: u32, spr: u32) -> Option<()> {
        if word != 0x7c80_03a6 | ((spr & 31) << 16) | ((spr >> 5) << 11) {
            return None;
        }
        let slot = 832 + 4 * spr;
        self.exact(&[
            0x20,
            12,
            0x21,
            3,
            0x20,
            0,
            0x20,
            3,
            0x36,
            2,
            slot as u8 | 128,
            (slot >> 7) as u8,
        ])
    }

    fn mtcr(&mut self) -> Option<()> {
        // Pinned mtcrf 0xff,r4 expands every nibble into the raw CR fields.
        for i in 0..8 {
            self.exact(&[
                0x20,
                12,
                0x41,
                28 - 4 * i,
                0x76,
                0x41,
                15,
                0x71,
                0x21,
                2,
                0x20,
                0,
                0x20,
                2,
                0x41,
                2,
                0x71,
                0x45,
                0x36,
                2,
                0xa0 + 8 * i,
                5,
                0x20,
                0,
                0x41,
                1,
                0x20,
                2,
                0x41,
                1,
                0x71,
                0x41,
                27,
                0x74,
                0x72,
                0x20,
                2,
                0x41,
                4,
                0x71,
                0x45,
                0x41,
                31,
                0x74,
                0x72,
                0x20,
                2,
                0x41,
                8,
                0x71,
                0x41,
                27,
                0x74,
                0x72,
                0x36,
                2,
                0xa4 + 8 * i,
                5,
            ])?;
        }
        Some(())
    }

    fn tail(&mut self, pc: u32, depth: u8, label: u8) -> Option<()> {
        self.exact(&[0x20, 0])?;
        self.constant(pc as i32)?;
        self.exact(&[
            0x21,
            57,
            0x1a,
            0x20,
            57,
            0x21,
            56, // NPC and PC
            0x20,
            58,
            0x41,
            CYCLES,
            0x6b,
            0x22,
            58,
            0x41,
            0,
            0x4c,
            0x0d,
            depth + 1,
            0x20,
            56,
        ])?;
        self.constant(pc as i32)?;
        self.exact(&[0x46, 0x0d, label, 0x41, 0, 0x21, 63, 0x0c, depth])
    }
}
