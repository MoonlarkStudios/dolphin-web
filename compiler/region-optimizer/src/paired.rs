// SPDX-License-Identifier: GPL-2.0-or-later
//! Track local register lifetimes and valid paired arithmetic inputs.

use powerpc_ir::PairedRegion;

#[cfg(test)]
#[path = "paired_tests.rs"]
mod tests;

/// A checked single-entry function. All arithmetic sources and paired
/// store inputs are finite promoted singles on the fast path. A load of
/// a non-finite pair exits immediately after preserving the raw value.
/// Memory operations must execute in program order, including aliases.
pub struct PairedPath<'a> {
    words: &'a [u32],
    region: PairedRegion,
    gpr_inputs: u32,
    gpr_outputs: u32,
    fpr_outputs: u32,
}

impl<'a> PairedPath<'a> {
    /// Reject live-in arithmetic, arbitrary doubles as paired operands,
    /// and functions without a paired memory operation and a plain return.
    #[must_use]
    pub fn plan(words: &'a [u32]) -> Option<Self> {
        let region = PairedRegion::decode(words)?;
        if region.paired_count() == 0 || words.last() != Some(&0x4e80_0020) {
            return None;
        }
        let mut exact = 0u32;
        let mut path = Self {
            words,
            region,
            gpr_inputs: 0,
            gpr_outputs: 0,
            fpr_outputs: 0,
        };
        for &word in words {
            let reg = |shift: u32| 1u32 << ((word >> shift) & 31);
            let dst = reg(21);
            let a = reg(16);
            match word >> 26 {
                4 => {
                    let b = if word & 4 != 0 { reg(11) } else { 0 };
                    if (a | b | reg(6)) & !exact != 0 {
                        return None;
                    }
                    path.fpr_outputs |= dst;
                    exact |= dst;
                }
                14 | 15 => {
                    // RA=0 denotes literal zero, even when r0 is dirty.
                    path.gpr_inputs |= a & !1;
                    path.gpr_outputs |= dst;
                }
                37 => {
                    // stwu consumes the old RS before updating RA.
                    path.gpr_inputs |= dst | a;
                    path.gpr_outputs |= a;
                }
                50 => {
                    // lfd changes only PS0. It may hold any 64-bit pattern.
                    path.fpr_outputs |= dst;
                    exact &= !dst;
                }
                56 => {
                    path.fpr_outputs |= dst;
                    exact |= dst;
                }
                60 if dst & exact == 0 => return None,
                19 | 54 | 60 => {}
                _ => return None,
            }
        }
        Some(path)
    }

    /// Original execution order, including the final return.
    #[must_use]
    pub fn words(&self) -> &'a [u32] {
        self.words
    }

    /// Addresses in terms of the original state, before local GPR updates.
    #[must_use]
    pub fn region(&self) -> &PairedRegion {
        &self.region
    }

    /// GPR locals to initialize, including unchanged values on early exits.
    #[must_use]
    pub fn gpr_inputs(&self) -> u32 {
        self.gpr_inputs | self.gpr_outputs
    }

    /// GPR locals to materialize on a normal or exceptional exit.
    #[must_use]
    pub fn gpr_outputs(&self) -> u32 {
        self.gpr_outputs
    }

    /// FPRs to initialize and materialize, including preserved upper lanes.
    #[must_use]
    pub fn fpr_outputs(&self) -> u32 {
        self.fpr_outputs
    }
}
