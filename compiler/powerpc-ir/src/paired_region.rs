// SPDX-License-Identifier: GPL-2.0-or-later
//! Symbolic memory addresses for a straight-line paired-single region.

use crate::Register;

#[cfg(test)]
#[path = "paired_region_tests.rs"]
mod tests;

/// Memory forms whose addresses can be calculated at block entry.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum PairedAccessKind {
    /// Load both lanes using GQR0.
    PsqLoad,
    /// Store both lanes using GQR0.
    PsqStore,
    /// Load the raw double into lane zero.
    LoadDouble,
    /// Store the raw double from lane zero.
    StoreDouble,
    /// Store the old source word before updating RA to the effective address.
    StoreWordUpdate,
}

impl PairedAccessKind {
    /// Width in bytes on the fast path, assuming GQR0 selects float pairs.
    #[must_use]
    pub fn width(self) -> u32 {
        match self {
            Self::StoreWordUpdate => 4,
            _ => 8,
        }
    }

    fn decode(word: u32) -> Option<(Self, i32)> {
        let displacement = i32::from(word as i16);
        // PSQ requires W and I both zero and a signed 12-bit displacement.
        let paired = (displacement << 20) >> 20;
        match word >> 26 {
            37 => Some((Self::StoreWordUpdate, displacement)),
            50 => Some((Self::LoadDouble, displacement)),
            54 => Some((Self::StoreDouble, displacement)),
            56 if word & 0xf000 == 0 => Some((Self::PsqLoad, paired)),
            60 if word & 0xf000 == 0 => Some((Self::PsqStore, paired)),
            _ => None,
        }
    }
}

/// An access at `root + offset` with 32-bit wrapping arithmetic.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct PairedAccess {
    /// Zero-based instruction index in the input, including non-memory ops.
    pub op: u8,
    /// Width and side effects of this memory instruction.
    pub kind: PairedAccessKind,
    /// GPR at entry, or literal zero for a known constant address.
    pub root: Option<Register>,
    /// Accumulated displacement from that entry value.
    pub offset: i32,
}

/// One contiguous interval to guard. Different roots may alias each other.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct PairedRange {
    /// GPR at entry, or literal zero.
    pub root: Option<Register>,
    /// Add to the root modulo 2^32 to obtain the first byte to check.
    pub minimum: i32,
    /// Byte count from the first byte through the last, including gaps.
    pub span: u32,
    /// If present, `root + aligned_offset` must be divisible by four.
    /// Only lfd and stfd impose this condition on Dolphin's RAM path.
    pub aligned_offset: Option<i32>,
}

impl PairedRange {
    const EMPTY: Self = Self {
        root: None,
        minimum: 0,
        span: 0,
        aligned_offset: None,
    };

    fn include(&mut self, access: PairedAccess) -> Option<()> {
        if self.span == 0 {
            self.root = access.root;
            self.minimum = access.offset;
        }
        if matches!(
            access.kind,
            PairedAccessKind::LoadDouble | PairedAccessKind::StoreDouble
        ) {
            let first = *self.aligned_offset.get_or_insert(access.offset);
            if (first ^ access.offset) & 3 != 0 || (access.root.is_none() && first & 3 != 0) {
                return None;
            }
        }

        // Compare displacements relative to the current minimum so that
        // crossing the signed boundary does not turn a short span into a
        // huge one. Refuse intervals too wide to order this way uniquely.
        let relative = i64::from(access.offset.wrapping_sub(self.minimum));
        let low = relative.min(0);
        let end = i64::from(self.span).max(relative + i64::from(access.kind.width()));
        if end - low > 1 << 31 {
            return None;
        }
        self.minimum = self.minimum.wrapping_add(low as i32);
        self.span = (end - low) as u32;
        Some(())
    }
}

/// A checked address plan for a straight-line block ending in `bclr`.
///
/// The caller verifies single-entry ownership, the FP and GQR0 guards,
/// RAM bounds and the translator's state layout. No arithmetic result,
/// exception behavior or register liveness is inferred here.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PairedRegion {
    accesses: [PairedAccess; Self::MAX_WORDS - 1],
    access_count: usize,
    ranges: [PairedRange; 32],
    range_count: usize,
    paired: usize,
    arithmetic: usize,
}

impl PairedRegion {
    /// Maximum instruction count, including the return.
    pub const MAX_WORDS: usize = 256;

    /// Decode numeric words in execution order. Refuse any unsupported
    /// instruction, incompatible alignment or ambiguous displacement span.
    #[must_use]
    pub fn decode(words: &[u32]) -> Option<Self> {
        let (&branch, body) = words.split_last()?;
        // Unlinked bclr with both "ignore CTR" and "ignore CR" set.
        // The five bits between BI and XO are reserved on Gekko.
        let bo = (branch >> 21) & 31;
        if words.len() > Self::MAX_WORDS || branch & 0xfc00_ffff != 0x4c00_0020 || bo & 20 != 20 {
            return None;
        }
        let mut plan = Self {
            accesses: [PairedAccess {
                op: 0,
                kind: PairedAccessKind::PsqLoad,
                root: None,
                offset: 0,
            }; Self::MAX_WORDS - 1],
            access_count: 0,
            ranges: [PairedRange::EMPTY; 32],
            range_count: 0,
            paired: 0,
            arithmetic: 0,
        };
        let mut values: [Address; 32] = core::array::from_fn(|i| Address {
            root: Some(Register::target((i as u32) << 21)),
            offset: 0,
        });
        for (i, &word) in body.iter().enumerate() {
            plan.step(i as u8, word, &mut values)?;
        }
        for i in 0..plan.ranges.len() {
            if plan.ranges[i].span != 0 {
                plan.ranges[plan.range_count] = plan.ranges[i];
                plan.range_count += 1;
            }
        }
        Some(plan)
    }

    fn step(&mut self, op: u8, word: u32, values: &mut [Address; 32]) -> Option<()> {
        let opcode = word >> 26;
        if opcode == 4 && paired_arithmetic(word) {
            self.arithmetic += 1;
            return Some(());
        }
        let base = Register::base(word);
        // RA=0 denotes a literal even if an earlier addi wrote r0.
        let source = base.map_or(Address::ZERO, |r| values[usize::from(r.index())]);
        if matches!(opcode, 14 | 15) {
            let target = Register::target(word);
            let delta = if opcode == 14 {
                i32::from(word as i16)
            } else {
                (word << 16) as i32
            };
            values[usize::from(target.index())] = source.add(delta);
            return Some(());
        }
        let (kind, displacement) = PairedAccessKind::decode(word)?;
        let address = source.add(displacement);
        if kind == PairedAccessKind::StoreWordUpdate {
            values[usize::from(base?.index())] = address;
        }
        if matches!(kind, PairedAccessKind::PsqLoad | PairedAccessKind::PsqStore) {
            self.paired += 1;
        }
        let access = PairedAccess {
            op,
            kind,
            root: address.root,
            offset: address.offset,
        };
        // No form reads r0 as an address register, so slot zero is free
        // for known literal addresses.
        let slot = access.root.map_or(0, |r| usize::from(r.index()));
        self.ranges[slot].include(access)?;
        self.accesses[self.access_count] = access;
        self.access_count += 1;
        Some(())
    }

    /// Original memory order, including repeated and overlapping accesses.
    #[must_use]
    pub fn accesses(&self) -> &[PairedAccess] {
        &self.accesses[..self.access_count]
    }

    /// Guard intervals in register order with the literal root first.
    #[must_use]
    pub fn ranges(&self) -> &[PairedRange] {
        &self.ranges[..self.range_count]
    }

    /// Number of `psq_l` and `psq_st` operations.
    #[must_use]
    pub fn paired_count(&self) -> usize {
        self.paired
    }

    /// Number of `ps_muls0/1` and `ps_madds0/1` operations.
    #[must_use]
    pub fn arithmetic_count(&self) -> usize {
        self.arithmetic
    }
}

#[derive(Clone, Copy)]
struct Address {
    root: Option<Register>,
    offset: i32,
}

impl Address {
    const ZERO: Self = Self {
        root: None,
        offset: 0,
    };

    fn add(self, delta: i32) -> Self {
        Self {
            offset: self.offset.wrapping_add(delta),
            ..self
        }
    }
}

fn paired_arithmetic(word: u32) -> bool {
    // Include Rc in the low six bits. ps_muls0/1 reserve the B field.
    match word & 63 {
        24 | 26 => word & 0xf800 == 0,
        28 | 30 => true,
        _ => false,
    }
}
