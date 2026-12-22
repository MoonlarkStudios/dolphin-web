// SPDX-License-Identifier: GPL-2.0-or-later
//! Recognize the pinned C++ fragment's dispatch loop. On a miss the loop
//! head must reach $D without changing the frame or taking an FP exit.

use crate::decode::{Instructions, Op, instructions};

const MAX_BLOCKS: usize = 64;
const EMPTY: u32 = u32::MAX; // never a word-aligned guest PC
const PC: u8 = 56;
const NPC: u8 = 57;
const DOWNCOUNT: u8 = 58;
const FP_OFF: u8 = 64;

// Eight block-local groups. The ninth adds two i32s (returning, FP off)
// and optionally the saved MSR.
const LOCALS: &[u8] = &[
    9, 3, 0x7f, 2, 0x7e, 1, 0x7c, 1, 0x7f, 32, 0x7f, 16, 0x7c, 3, 0x7f, 4, 0x7b,
];

/// Dispatch labels in body order, including interior entries. Ownership
/// exported by the assembler can be narrower than this internal map.
pub(crate) struct Dispatch {
    entries: [u32; MAX_BLOCKS],
    count: usize,
    labels_end: usize,
    main_start: usize,
    body_start: usize,
    guarded: u64,
}

impl Dispatch {
    /// Recognize only a complete integer table from the batch pass. The
    /// C++ parser rejects tables spanning more than four words per label.
    /// Mixed tables with sparse outliers and FP gates remain unsupported.
    #[cfg(feature = "research")]
    pub(crate) fn parse_compact(code: &[u8]) -> Option<Self> {
        let [2 | 3, 0x7f, ..] = code.strip_prefix(LOCALS)? else {
            return None;
        };
        let mut head = Head {
            code,
            ops: instructions(code)?,
            at: LOCALS.len() + 2,
        };
        if head.frame()?.fp {
            return None;
        }
        head.exact(&[2, 0x40, 3, 0x40, 2, 0x40])?;
        let mut count = 0;
        while head.starts(&[2, 0x40]) {
            head.exact(&[2, 0x40])?;
            count += 1;
        }
        if !(6..=MAX_BLOCKS).contains(&count) {
            return None;
        }
        let labels_end = head.at;
        let base = head.pc()?;
        head.exact(&[0x6b, 0x41, 2, 0x78])?;
        let table = head.next()?;
        if table.opcode != 0x0e {
            return None;
        }
        let (&default, payload) = code[table.start + 1..table.end].split_last()?;
        let (span, labels) = match payload {
            [lo, rest @ ..] if *lo < 128 => (usize::from(*lo), rest),
            [lo, hi, rest @ ..] if (1..=5).contains(hi) => {
                (usize::from(lo & 127) + 128 * usize::from(*hi), rest)
            }
            _ => return None,
        };
        // An original row is at most eleven bytes. Table::choose must
        // save at least one byte per label, even with five-byte PCs.
        if usize::from(default) != count
            || span != labels.len()
            || span <= 4 * count
            || head.at - labels_end + count > 11 * count + 2
            || labels[0] == default
            || labels[span - 1] == default
        {
            return None;
        }
        let mut entries = [EMPTY; MAX_BLOCKS];
        for (word, &label) in labels.iter().enumerate() {
            if label != default {
                let entry = entries[..count].get_mut(usize::from(label))?;
                if *entry != EMPTY {
                    return None;
                }
                *entry = base.checked_add(4 * word as u32)?;
            }
        }
        head.exact(&[0x0b])?;
        (head.at < code.len() && !entries[..count].contains(&EMPTY)).then_some(Self {
            entries,
            count,
            labels_end,
            main_start: labels_end,
            body_start: head.at,
            guarded: 0,
        })
    }

    /// Recognize the prefix through the end of $b0. The lowering pass must
    /// still decode the bodies and validate the block containing each edit.
    pub(crate) fn parse(code: &[u8]) -> Option<Self> {
        let [2 | 3, 0x7f, ..] = code.strip_prefix(LOCALS)? else {
            return None;
        };
        let mut head = Head {
            code,
            ops: instructions(code)?,
            at: LOCALS.len() + 2,
        };
        let frame = head.frame()?;
        // block $X, loop $L, block $D, then $b(n-1) .. $b0.
        head.exact(&[2, 0x40, 3, 0x40, 2, 0x40])?;
        let mut count = 0;
        while head.starts(&[2, 0x40]) {
            head.exact(&[2, 0x40])?;
            count += 1;
            if count > MAX_BLOCKS {
                return None;
            }
        }
        if count == 0 {
            return None;
        }
        let labels_end = head.at;
        let guarded = if frame.fp {
            Some(head.fp_guard(count, frame)?)
        } else {
            None
        };
        let main_start = head.at;
        let main = head.targets(count, false)?;
        // An FP test of a PC absent from the dispatch map would make
        // bypassing the head observable even on a dispatch miss.
        let mut fp_blocks = 0;
        if let Some(fp) = guarded {
            if fp.dense != main.dense {
                return None;
            }
            for pc in fp.entries.into_iter().filter(|&pc| pc != EMPTY) {
                let index = main.entries[..count]
                    .iter()
                    .position(|&start| pc == start)?;
                fp_blocks |= 1u64 << index;
            }
        }
        head.exact(&[0x0b])?;
        (head.at < code.len()).then_some(Self {
            entries: main.entries,
            count,
            labels_end,
            main_start,
            body_start: head.at,
            guarded: fp_blocks,
        })
    }

    pub(crate) fn len(&self) -> usize {
        self.count
    }

    pub(crate) fn index(&self, pc: u32) -> Option<usize> {
        self.entries().iter().position(|&start| start == pc)
    }

    pub(crate) fn entries(&self) -> &[u32] {
        &self.entries[..self.count]
    }

    pub(crate) fn labels_end(&self) -> usize {
        self.labels_end
    }

    pub(crate) fn main_start(&self) -> usize {
        self.main_start
    }

    pub(crate) fn body_start(&self) -> usize {
        self.body_start
    }

    pub(crate) fn requires_fp(&self, index: usize) -> bool {
        self.guarded & (1u64 << index) != 0
    }

    /// For integer-only direct returns, require the pinned state offsets,
    /// no saved MSR and no FP gate. Supply the same original code as parse.
    pub(crate) fn integer_frame(&self, code: &[u8]) -> Option<()> {
        const FRAME: &[u8] = &[
            2, 0x7f, // returning and FP off
            0x20, 0, 0x2d, 0, 0xf5, 5, 0x41, 2, 0x71, 4, 0x40, 0x41, 1, 0x0f,
            0x0b, // SO at 757
            0x20, 0, 0x28, 2, 0, 0x21, 56, 0x20, 0, 0x28, 2, 0, 0x21, 57, // PC and NPC
            0x20, 0, 0x28, 2, 0xf0, 5, 0x21, 58, // downcount at 752
        ];
        code.strip_prefix(LOCALS)?.strip_prefix(FRAME)?;
        (self.labels_end == self.main_start).then_some(())
    }
}

struct Head<'a> {
    code: &'a [u8],
    ops: Instructions<'a>,
    at: usize,
}

struct Frame {
    pc: u32,
    downcount: u32,
    fp: bool,
}

struct Targets {
    entries: [u32; MAX_BLOCKS],
    // Dense dispatch and its FP guard use the same base and span.
    dense: Option<(u32, usize)>,
}

impl Head<'_> {
    fn starts(&self, bytes: &[u8]) -> bool {
        self.code[self.at..].starts_with(bytes)
    }

    fn next(&mut self) -> Option<Op> {
        let op = self.ops.next()?.ok()?;
        self.at = op.end;
        Some(op)
    }

    // Match fixed sequences at decoded instruction boundaries. Branch
    // depths in the head are all single-byte unsigned LEBs.
    fn exact(&mut self, bytes: &[u8]) -> Option<()> {
        if !self.starts(bytes) {
            return None;
        }
        let end = self.at + bytes.len();
        while self.at < end {
            self.next()?;
        }
        (self.at == end).then_some(())
    }

    fn memory(&mut self, opcode: u8) -> Option<u32> {
        if !self.starts(&[opcode, 2]) {
            return None;
        }
        let offset = self.next()?.argument;
        (offset & 3 == 0).then_some(offset)
    }

    fn load(&mut self, local: u8) -> Option<u32> {
        self.exact(&[0x20, 0])?;
        let offset = self.memory(0x28)?;
        self.exact(&[0x21, local])?;
        Some(offset)
    }

    fn frame(&mut self) -> Option<Frame> {
        // XER.SO set refuses before entering the loop.
        self.exact(&[0x20, 0])?;
        if self.next()?.opcode != 0x2d {
            return None;
        }
        self.exact(&[0x41, 2, 0x71, 4, 0x40, 0x41, 1, 0x0f, 0x0b])?;
        let pc = self.load(PC)?;
        if self.load(NPC)? != pc {
            return None;
        }
        let downcount = self.load(DOWNCOUNT)?;
        if downcount == pc {
            return None;
        }
        let fp = self.starts(&[0x20, 0]);
        if fp {
            self.exact(&[0x20, 0])?;
            self.memory(0x28)?;
            let mask = self.next()?;
            if mask.opcode != 0x41 || mask.argument != 1 << 13 {
                return None;
            }
            self.exact(&[0x71, 0x45, 0x21, FP_OFF])?;
        }
        Some(Frame { pc, downcount, fp })
    }

    fn fp_guard(&mut self, count: usize, frame: Frame) -> Option<Targets> {
        // if FP off, block $no, block $fpu. Only $fpu reaches the flush.
        self.exact(&[0x20, FP_OFF, 4, 0x40, 2, 0x40, 2, 0x40])?;
        let targets = self.targets(count, true)?;
        self.exact(&[0x0b])?;
        let mut offsets = [0; 3];
        for (slot, local) in offsets.iter_mut().zip([PC, PC, DOWNCOUNT]) {
            self.exact(&[0x20, 0, 0x20, local])?;
            *slot = self.memory(0x36)?;
        }
        if offsets[0] != frame.pc
            || offsets[2] != frame.downcount
            || offsets[1] == frame.pc
            || offsets[1] == frame.downcount
        {
            return None;
        }
        self.exact(&[0x41, 1, 0x0f, 0x0b, 0x0b])?;
        Some(targets)
    }

    fn pc(&mut self) -> Option<u32> {
        self.exact(&[0x20, PC])?;
        let op = self.next()?;
        (op.opcode == 0x41 && op.argument & 3 == 0).then_some(op.argument)
    }

    fn targets(&mut self, count: usize, fp: bool) -> Option<Targets> {
        let first = self.pc()?;
        if self.starts(&[0x6b]) {
            return self.dense(first, count, fp);
        }
        // Sparse dispatch compares the actual PC with each block start.
        let mut entries = [EMPTY; MAX_BLOCKS];
        let mut used = 0;
        let mut pc = first;
        loop {
            if used == count || entries.contains(&pc) {
                return None;
            }
            self.exact(&[0x46, 0x0d, if fp { 0 } else { used as u8 }])?;
            entries[used] = pc;
            used += 1;
            if !self.starts(&[0x20, PC]) {
                break;
            }
            pc = self.pc()?;
        }
        if !fp {
            let pcs = &entries[..used];
            let span = (pcs.iter().max()? - pcs.iter().min()?) / 4 + 1;
            if used != count || span as usize <= 4 * count {
                return None;
            }
        }
        self.exact(&[0x0c, if fp { 1 } else { count as u8 }])?;
        Some(Targets {
            entries,
            dense: None,
        })
    }

    fn dense(&mut self, base: u32, count: usize, fp: bool) -> Option<Targets> {
        // Rotating (pc - base) right by two sends unaligned PCs and PCs
        // below the base to the default arm. Holes also use that label.
        self.exact(&[0x6b, 0x41, 2, 0x78])?;
        let op = self.next()?;
        if op.opcode != 0x0e {
            return None;
        }
        let (&default, payload) = self.code[op.start + 1..op.end].split_last()?;
        let (&lo, rest) = payload.split_first()?;
        let (span, labels) = if lo < 128 {
            (usize::from(lo), rest)
        } else {
            let (&hi, rest) = rest.split_first()?;
            (usize::from(lo & 127) + 128 * usize::from(hi), rest)
        };
        let miss = if fp { 1 } else { count as u8 };
        if default != miss || span == 0 || span > 4 * count || span != labels.len() {
            return None;
        }
        let mut entries = [EMPTY; MAX_BLOCKS];
        let mut used = 0;
        for (word, &label) in labels.iter().enumerate() {
            let pc = base.checked_add(4 * word as u32)?;
            if label == default {
                continue;
            }
            let index = if fp { used } else { usize::from(label) };
            if label > default || index >= count || entries[index] != EMPTY {
                return None;
            }
            entries[index] = pc;
            used += 1;
        }
        if used == 0
            || (!fp && (used != count || labels[0] == default || labels[span - 1] == default))
        {
            return None;
        }
        Some(Targets {
            entries,
            dense: Some((base, span)),
        })
    }
}

#[cfg(test)]
#[path = "dispatch_tests.rs"]
mod tests;
