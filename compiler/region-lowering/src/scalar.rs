// SPDX-License-Identifier: GPL-2.0-or-later
//! Recognize the pinned translator's scalar load and arithmetic prefix.

use crate::dispatch::Dispatch;
use crate::exits::FLUSH;
use crate::forward;

#[cfg(feature = "research")]
mod run;
#[cfg(feature = "research")]
pub use run::scalar_run_slot;

#[cfg(test)]
#[path = "scalar_tests.rs"]
mod tests;

const MAX_WORDS: usize = 64;
const FRAME: &[u8] = &[
    0x20, 0, 0x2d, 0, 0xf5, 5, 0x41, 2, 0x71, 4, 0x40, 0x41, 1, 0x0f, 0x0b, // SO
    0x20, 0, 0x28, 2, 0, 0x21, 56, 0x20, 0, 0x28, 2, 0, 0x21, 57, // PC, NPC
    0x20, 0, 0x28, 2, 0xf0, 5, 0x21, 58, // downcount
    0x20, 0, 0x28, 2, 0xe0, 5, 0x41, 0x80, 0xc0, 0, 0x71, 0x45, 0x21, 64, // MSR.FP off
];

/// Byte offsets in the supplied, unassembled fragment.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ScalarSlot {
    /// First instruction after all canonical GPR reloads.
    pub start: usize,
    /// First instruction following the last arithmetic operation.
    pub end: usize,
    /// GPRs loaded into locals 8 through 39 by the original prologue.
    pub loaded: u32,
    /// Padded call immediates in order. Each load has one `lfs` and each
    /// arithmetic operation has two `fp` fallbacks. A fused operation
    /// also has one preceding `fma` import. Unused slots are zero.
    pub imports: [u32; 3 * MAX_WORDS],
    /// Number of occupied elements of `imports`.
    pub count: usize,
    /// Padded heap immediates, RAM then L1 for each load. Unused slots are zero.
    pub heaps: [u32; 2 * MAX_WORDS],
    /// Number of occupied elements of `heaps`.
    pub heap_count: usize,
}

/// Verify the original scalar prefix at one FP-guarded dispatch entry.
///
/// Supply only the planned guest words, excluding the unchanged suffix.
/// Each operation is stack neutral, costs one cycle and has no escaping
/// branch. A helper halt uses a return, independent of surrounding labels.
/// The caller must separately validate the plan, source, relocation targets,
/// heap bases and any movement of this interval during batch lowering.
#[must_use]
pub fn scalar_slot(code: &[u8], pc: u32, words: &[u32]) -> Option<ScalarSlot> {
    scan(code, pc, words, Guard::Original)
}

/// Verify the same prefix after [`crate::lower_guards`]. Every load must
/// use the reduced, aligned MEM1 predicate. The L1 guard stays unchanged.
/// The source and relocation checks of [`scalar_slot`] still apply.
#[must_use]
pub fn scalar_guarded_slot(code: &[u8], pc: u32, words: &[u32]) -> Option<ScalarSlot> {
    scan(code, pc, words, Guard::Reduced)
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Guard {
    Original,
    Reduced,
}

fn scan(code: &[u8], pc: u32, words: &[u32], guard: Guard) -> Option<ScalarSlot> {
    if !(2..=MAX_WORDS).contains(&words.len())
        || words.first()? >> 26 != 48
        || words.last()? >> 26 != 59
    {
        return None;
    }
    let head = Dispatch::parse(code)?;
    let index = head.index(pc)?;
    if !head.requires_fp(index) {
        return None;
    }
    code.get(19..)?.strip_prefix(FRAME)?;
    code.get(..head.main_start())?
        .strip_suffix(&[0x41, 1, 0x0f, 0x0b, 0x0b])?
        .strip_suffix(FLUSH)?;
    let block = forward::analyze(code, &head)?[index];
    let start = block.start + forward::load_bytes(block.loaded);
    Input::new(code, guard, start, block.loaded).verify(pc, 0, words)
}

// forward::analyze decoded the entire expression. Match the bytes from
// the verified instruction boundary without searching inside immediates.
struct Input<'a> {
    code: &'a [u8],
    guard: Guard,
    slot: ScalarSlot,
    #[cfg(feature = "research")]
    interior: bool,
}

impl<'a> Input<'a> {
    fn new(code: &'a [u8], guard: Guard, start: usize, loaded: u32) -> Self {
        Self {
            code,
            guard,
            slot: ScalarSlot {
                start,
                end: start,
                loaded,
                imports: [0; 3 * MAX_WORDS],
                count: 0,
                heaps: [0; 2 * MAX_WORDS],
                heap_count: 0,
            },
            #[cfg(feature = "research")]
            interior: false,
        }
    }

    fn verify(mut self, pc: u32, prior: u32, words: &[u32]) -> Option<ScalarSlot> {
        for (i, &word) in words.iter().enumerate() {
            let address = pc.checked_add(4 * i as u32)?;
            let cycles = prior.checked_add(i as u32 + 1)?;
            match word >> 26 {
                48 => self.load(word, address, cycles)?,
                59 if word & 1 == 0 => self.arithmetic(word, address, cycles)?,
                _ => return None,
            }
        }
        Some(self.slot)
    }

    fn exact(&mut self, bytes: &[u8]) -> Option<()> {
        self.code.get(self.slot.end..)?.strip_prefix(bytes)?;
        self.slot.end += bytes.len();
        Some(())
    }

    fn signed(&mut self, mut value: i64) -> Option<()> {
        while !(-64..=63).contains(&value) {
            self.exact(&[value as u8 | 0x80])?;
            value >>= 7;
        }
        self.exact(&[value as u8 & 0x7f])
    }

    fn i32_const(&mut self, bits: u32) -> Option<()> {
        self.exact(&[0x41])?;
        self.signed(i64::from(bits as i32))
    }

    fn i64_const(&mut self, bits: u64) -> Option<()> {
        self.exact(&[0x42])?;
        self.signed(bits as i64)
    }

    fn offset(&mut self, value: u32) -> Option<()> {
        if value < 128 {
            self.exact(&[value as u8])
        } else {
            self.exact(&[value as u8 | 0x80, (value >> 7) as u8])
        }
    }

    fn publish(&mut self, target: u32, local: u8) -> Option<()> {
        for lane in [0, 8] {
            self.exact(&[0x20, 0, 0x20, local, 0x39, 3])?;
            self.offset(160 + 16 * target + lane)?;
        }
        Some(())
    }

    fn import(&mut self) -> Option<()> {
        self.exact(&[0x10])?;
        *self.slot.imports.get_mut(self.slot.count)? = self.slot.end as u32;
        self.slot.count += 1;
        self.exact(&[0x80, 0x80, 0x80, 0x80, 0])
    }

    fn helper(&mut self) -> Option<()> {
        self.exact(&[0x20, 0, 0x20, 58, 0x36, 2, 0xf0, 5])?;
        self.import()?;
        self.exact(&[0x20, 0, 0x28, 2, 0xf0, 5, 0x21, 58])?;
        self.exact(&[4, 0x40, 0x41, 2, 0x0f, 0x0b])
    }

    fn load(&mut self, word: u32, pc: u32, cycles: u32) -> Option<()> {
        let base = (word >> 16) & 31;
        let target = (word >> 21) & 31;
        if base == 0 {
            return None;
        }
        if self.slot.loaded & (1 << base) != 0 {
            self.exact(&[0x20, 8 + base as u8])?;
        } else {
            self.exact(&[0x20, 0, 0x28, 2])?;
            self.offset(20 + 4 * base)?;
        }
        self.i32_const(word as i16 as u32)?;
        self.exact(&[0x6a, 0x21, 1])?;
        self.direct_load(target, false)?;
        self.direct_load(target, true)?;
        #[cfg(feature = "research")]
        if self.interior {
            self.flush()?;
        }
        self.exact(&[0x20, 0, 0x20, 1])?;
        self.i32_const(target)?;
        self.i32_const(pc)?;
        self.i32_const(cycles)?;
        self.helper()?;
        self.exact(&[0x0b, 0x0b])
    }

    // EmitFloatLoadStore tries aligned MEM1, then the locked cache, then
    // the imported helper. Both fast arms use the same big-endian load.
    fn direct_load(&mut self, target: u32, cache: bool) -> Option<()> {
        self.exact(&[0x41, 1])?;
        if cache || self.guard == Guard::Original {
            self.exact(&[0x20, 1, 0x41, 3, 0x71, 0x45, 0x71])?;
        }
        self.exact(&[0x20, 1])?;
        if cache {
            self.i32_const(0xe000_0000)?;
            self.exact(&[0x4f, 0x20, 1])?;
            self.i32_const(0xe003_fffc)?;
            self.exact(&[0x4d, 0x71])?;
        } else {
            self.i32_const(0x8000_0000)?;
            self.exact(&[0x73])?;
            self.i32_const(0xbfff_ffff)?;
            self.exact(&[0x71])?;
            const LIMIT: u32 = 0x017f_fffc;
            if self.guard == Guard::Reduced {
                // Guard::emit rotates both alignment bits above the bound.
                self.exact(&[0x41, 2, 0x78])?;
                self.i32_const(LIMIT >> 2)?;
            } else {
                self.i32_const(LIMIT)?;
            }
            self.exact(&[0x4d])?;
        }
        self.exact(&[0x71, 4, 0x40, 0x41])?;
        // The host binds this padded signed LEB to the correct live heap.
        let heap = self.code.get(self.slot.end..self.slot.end + 5)?;
        if heap[..4].iter().any(|&b| b < 128) || heap[4] >= 128 {
            return None;
        }
        self.slot.heaps[self.slot.heap_count] = self.slot.end as u32;
        self.slot.heap_count += 1;
        self.slot.end += 5;
        self.exact(&[0x20, 1])?;
        self.i32_const(if cache { 0x0fff_ffff } else { 0x3fff_ffff })?;
        self.exact(&[0x71, 0x6a, 0x28, 0, 0, 0x21, 2])?;
        self.exact(&[0x20, 2, 0x41, 8, 0x77])?;
        self.i32_const(0x00ff_00ff)?;
        self.exact(&[0x71, 0x20, 2, 0x41, 8, 0x78])?;
        self.i32_const(0xff00_ff00)?;
        self.exact(&[0x71, 0x72, 0x21, 2])?;
        self.promote()?;
        self.publish(target, 6)?;
        self.exact(&[5])
    }

    // EmitConvertToDouble preserves the payload of a single-precision NaN.
    fn promote(&mut self) -> Option<()> {
        self.exact(&[0x20, 2])?;
        self.i32_const(0x7fff_ffff)?;
        self.exact(&[0x71])?;
        self.i32_const(0x7f80_0000)?;
        self.exact(&[0x4b, 4, 0x7c, 0x20, 2, 0xad, 0x22, 4])?;
        self.i64_const(0xc000_0000)?;
        self.exact(&[0x83, 0x42, 32, 0x86])?;
        self.i64_const(7 << 59)?;
        self.exact(&[0x84, 0x20, 4])?;
        self.i64_const(0x3fff_ffff)?;
        self.exact(&[
            0x83, 0x42, 29, 0x86, 0x84, 0xbf, 5, 0x20, 2, 0xbe, 0xbb, 0x0b, 0x21, 6,
        ])
    }

    fn operand(&mut self, register: u32) -> Option<()> {
        self.exact(&[0x20, 0, 0x2b, 3])?;
        self.offset(160 + 16 * register)
    }

    fn arithmetic(&mut self, word: u32, pc: u32, cycles: u32) -> Option<()> {
        let b = (word >> 11) & 31;
        let c = (word >> 6) & 31;
        let kind = (word >> 1) & 31;
        self.exact(&[0x41, 1, 4, 0x40, 0x41, 1, 0x21, 3])?;
        self.operand((word >> 16) & 31)?;
        match kind {
            20 | 21 if c == 0 => {
                self.operand(b)?;
                self.exact(&[if kind == 20 { 0xa1 } else { 0xa0 }])?;
            }
            25 if b == 0 => {
                self.operand(c)?;
                self.multiply()?;
            }
            #[cfg(feature = "research")]
            28..=31 if self.interior => self.fused(b, c, kind.is_multiple_of(2))?,
            _ => return None,
        }
        // Zero or a normal single, checked on the unrounded result.
        self.exact(&[0x22, 40, 0xbd, 0x42, 1, 0x86, 0x22, 5, 0x50, 0x20, 5])?;
        const LOW: u64 = 0x3810_0000_0000_0000 << 1;
        self.i64_const(LOW)?;
        self.exact(&[0x7d])?;
        self.i64_const((0x47ef_ffff_f000_0000 << 1) - LOW)?;
        self.exact(&[0x54, 0x72, 0x20, 3, 0x71, 0x21, 3])?;
        if kind == 29 {
            self.exact(&[0x20, 40, 0x21, 42])?; // raw result for FI
        }
        self.exact(&[0x20, 40, 0xb6, 0xbb])?;
        if kind >= 30 {
            self.exact(&[0x9a])?;
        }
        self.exact(&[0x21, 40, 0x20, 3, 4, 0x40])?;
        self.publish((word >> 21) & 31, 40)?;
        if matches!(kind, 25 | 29) {
            // FPRF disabled. fmuls clears both bits, fmadds then sets FI.
            self.exact(&[0x20, 0, 0x20, 0, 0x28, 2, 0xe4, 5])?;
            self.i32_const(!0x0006_0000)?;
            self.exact(&[0x71, 0x36, 2, 0xe4, 5])?;
            if kind == 29 {
                self.exact(&[0x20, 0, 0x20, 0, 0x28, 2, 0xe4, 5, 0x20, 42, 0x20, 40])?;
                self.exact(&[0x62, 0x41, 17, 0x74, 0x72, 0x36, 2, 0xe4, 5])?;
            }
        }
        // The exceptional result arm and the mode arm both restore the
        // original helper's guest word, PC and cumulative cycle charge.
        for _ in 0..2 {
            self.exact(&[5])?;
            #[cfg(feature = "research")]
            if self.interior {
                self.flush()?;
            }
            self.exact(&[0x20, 0])?;
            self.i32_const(word)?;
            self.i32_const(pc)?;
            self.i32_const(cycles)?;
            self.exact(&[0x41, 0])?;
            self.helper()?;
            self.exact(&[0x0b])?;
        }
        Some(())
    }

    // EmitIsNotDenormalDouble and EmitForce25BitNonDenormal on frC.
    fn multiply(&mut self) -> Option<()> {
        self.exact(&[0x22, 40, 0xbd, 0x42, 1, 0x86, 0x42, 1, 0x7d])?;
        self.i64_const((1 << 53) - 1)?;
        self.exact(&[0x5a, 0x20, 3, 0x71, 0x21, 3, 0x20, 40, 0xbd, 0x22, 4])?;
        self.i64_const(0xffff_ffff_f800_0000)?;
        self.exact(&[0x83, 0x20, 4])?;
        self.i64_const(0x0800_0000)?;
        self.exact(&[0x83, 0x7c, 0xbf, 0xa2])
    }
}
