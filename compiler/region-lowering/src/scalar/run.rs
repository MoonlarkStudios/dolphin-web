// SPDX-License-Identifier: GPL-2.0-or-later
//! Match an interior run against a single FP-enabled dispatch entry.

use super::{FLUSH, FRAME, Guard, Input, MAX_WORDS, ScalarSlot};
use crate::decode::instructions;
use crate::dispatch::Dispatch;
use crate::forward;

/// Locate one unambiguous sequence of lfs and scalar single arithmetic.
///
/// Supply the original dispatch entry, the number of preceding guest
/// instructions and their cumulative cycle cost from the same analyzer
/// record. Set `reduced` only immediately after the aligned guard pass.
/// As in [`super::scalar_slot`], callers must verify the build, plan,
/// original operands, relocation types and any subsequent batch edits.
#[must_use]
pub fn scalar_run_slot(
    code: &[u8],
    entry: u32,
    offset: u32,
    prior: u32,
    words: &[u32],
    reduced: bool,
) -> Option<ScalarSlot> {
    if !(2..=MAX_WORDS).contains(&words.len())
        || offset > 264 - words.len() as u32
        || (offset == 0) != (prior == 0)
        || words.iter().filter(|&&w| w >> 26 == 59).count() < 2
    {
        return None;
    }
    let pc = entry.checked_add(4 * offset)?;
    let head = Dispatch::parse(code)?;
    let index = head.index(entry)?;
    if !head.requires_fp(index) {
        return None;
    }
    code.get(19..)?.strip_prefix(FRAME)?;
    code.get(..head.main_start())?
        .strip_suffix(&[0x41, 1, 0x0f, 0x0b, 0x0b])?
        .strip_suffix(FLUSH)?;
    let block = forward::analyze(code, &head)?[index];
    let first = block.start + forward::load_bytes(block.loaded);
    let guard = if reduced {
        Guard::Reduced
    } else {
        Guard::Original
    };
    let mut depth = 0;
    let mut found = None;
    let initial = if words[0] >> 26 == 48 { 0x20 } else { 0x41 };
    for item in instructions(code)? {
        let op = item.ok()?;
        if op.start < first {
            continue;
        }
        if depth == 0 && op.opcode == initial && (offset != 0 || op.start == first) {
            let mut candidate = Input::new(code, guard, op.start, block.loaded);
            candidate.interior = true;
            if let Some(slot) = candidate.verify(pc, prior, words)
                && found.replace(slot).is_some()
            {
                return None;
            }
        }
        match op.opcode {
            2..=4 => depth += 1,
            0x0b if depth == 0 => break,
            0x0b => depth -= 1,
            _ => {}
        }
    }
    let slot = found?;
    independent(code, &head, &slot)?;
    Some(slot)
}

// A successful direct path leaves all original scratch locals untouched.
// A later read must be dominated by a fresh write even on fallthrough,
// a backedge or an alternate entry. At joins forget nested definitions,
// since a branch can skip them. Include *only* original temporaries that
// the recognized interval writes. Local 58 is restored around helpers
// and never modified by the original successful path.
fn independent(code: &[u8], head: &Dispatch, slot: &ScalarSlot) -> Option<()> {
    let mut changed = 0_u64;
    for item in instructions(code)? {
        let op = item.ok()?;
        if op.start >= slot.end {
            break;
        }
        if op.start >= slot.start && matches!(op.opcode, 0x21 | 0x22) {
            match op.argument {
                1..=6 | 40..=48 => changed |= 1 << op.argument,
                58 => {}
                _ => return None,
            }
        }
    }
    let mut saved = [0_u64; 128];
    let mut depth = 0;
    let mut blocks = 0;
    let mut defined = 0;
    for item in instructions(code)? {
        let op = item.ok()?;
        let scratch = (1_u64.checked_shl(op.argument).unwrap_or(0)) & changed;
        if op.start < head.body_start() || blocks == head.len() {
            if op.opcode == 0x20 && scratch != 0 {
                return None;
            }
            continue;
        }
        if (slot.start..slot.end).contains(&op.start) {
            defined = 0;
            continue;
        }
        match op.opcode {
            2..=4 => {
                *saved.get_mut(depth)? = defined;
                depth += 1;
            }
            0x0b if depth == 0 => {
                blocks += 1;
                defined = 0;
            }
            0x05 | 0x0b => {
                defined = saved[depth.checked_sub(1)?];
                if op.opcode == 0x0b {
                    depth -= 1;
                }
            }
            0x20 if scratch & !defined != 0 => return None,
            0x21 | 0x22 => defined |= scratch,
            _ => {}
        }
    }
    (blocks == head.len()).then_some(())
}

impl Input<'_> {
    // Interior helpers can publish cached GPRs dirtied by the prefix.
    // They are part of the original slow arm, never the direct success.
    pub(super) fn flush(&mut self) -> Option<()> {
        let mut previous = 0;
        while let [0x20, 0, 0x20, local @ 8..=39, 0x36, 2, ..] = *self.code.get(self.slot.end..)? {
            let r = u32::from(local - 8);
            if local <= previous || self.slot.loaded & (1 << r) == 0 {
                return None;
            }
            self.slot.end += 6;
            self.offset(20 + 4 * r)?;
            previous = local;
        }
        Some(())
    }

    // EmitExactMulAddSub, single and fused. Recognize the complete
    // numeric shape including range checks, tie correction and the
    // unwrapped fma import. The original still handles all refusals.
    pub(super) fn fused(&mut self, b: u32, c: u32, subtract: bool) -> Option<()> {
        self.exact(&[0x21, 43])?;
        self.operand(c)?;
        self.exact(&[0x21, 44])?;
        self.operand(b)?;
        if subtract {
            self.exact(&[0x9a])?;
        }
        self.exact(&[0x21, 46])?;
        for local in [43, 44] {
            self.exact(&[0x20, local, 0xbd, 0x42, 1, 0x86, 0x22, 5, 0x50, 0x20, 5])?;
            self.i64_const(1 << 53)?;
            self.exact(&[0x7d])?;
            self.i64_const(0xffc0_0000_0000_0000)?;
            self.exact(&[0x54, 0x72])?;
        }
        self.exact(&[0x71, 0x21, 2, 0x20, 44, 0xbd, 0x22, 4])?;
        self.i64_const(0xffff_ffff_f800_0000)?;
        self.exact(&[0x83, 0x20, 4])?;
        self.i64_const(0x0800_0000)?;
        self.exact(&[0x83, 0x7c, 0xbf, 0x21, 44])?;
        self.exact(&[0x20, 43, 0x20, 44, 0xa2, 0x21, 45])?;
        // Either factor zero with finite addend, or bounded inputs and
        // a product of magnitude at least 2^-900.
        for local in [43, 44] {
            self.exact(&[0x20, local])?;
            self.f64_bits(0)?;
            self.exact(&[0x61])?;
        }
        self.exact(&[0x72, 0x20, 46, 0x99])?;
        self.f64_bits(f64::INFINITY.to_bits())?;
        self.exact(&[0x63, 0x71])?;
        for local in [43, 44, 46] {
            self.exact(&[0x20, local, 0x99])?;
            self.f64_bits((995 + 1023) << 52)?;
            self.exact(&[0x65])?;
            if local != 43 {
                self.exact(&[0x71])?;
            }
        }
        self.exact(&[0x20, 45, 0x99])?;
        self.f64_bits((1023 - 900) << 52)?;
        self.exact(&[0x66, 0x71, 0x72, 0x20, 2, 0x71, 4, 0x7c])?;
        self.madd(46)?;
        self.exact(&[0x22, 40, 0xbd])?;
        self.i64_const(0x1fff_ffff)?;
        self.exact(&[0x83])?;
        self.i64_const(0x1000_0000)?;
        self.exact(&[0x51, 4, 0x7c])?;
        // The tie arm obtains the residual and nudges by one double ULP.
        self.exact(&[0x20, 46, 0x20, 40, 0xa1, 0x21, 45])?;
        self.exact(&[0x20, 40, 0x20, 45, 0xa0, 0x21, 47])?;
        self.madd(45)?;
        self.exact(&[0x20, 46, 0x20, 47, 0xa1, 0xa0, 0x21, 48])?;
        self.exact(&[0x20, 40, 0xbd, 0x20, 40, 0xbd, 0x20, 48, 0xbd, 0x85])?;
        self.exact(&[0x42, 63, 0x87, 0x42, 1, 0x84, 0x42, 0, 0x20, 48])?;
        self.f64_bits(0)?;
        self.exact(&[0x62, 0x1b, 0x7c, 0xbf, 5, 0x20, 40, 0x0b, 5, 0x20, 43])?;
        self.operand(c)?;
        self.operand(b)?;
        self.i32_const(2 + u32::from(subtract))?;
        self.import()?;
        self.exact(&[0x0b])
    }

    fn f64_bits(&mut self, bits: u64) -> Option<()> {
        self.exact(&[0x44])?;
        self.exact(&bits.to_le_bytes())
    }

    fn madd(&mut self, addend: u8) -> Option<()> {
        self.exact(&[0x20, 43, 0xfd, 0x14, 0x20, 44, 0xfd, 0x14])?;
        self.exact(&[0x20, addend, 0xfd, 0x14, 0xfd, 0x87, 2, 0xfd, 0x21, 0])
    }
}
