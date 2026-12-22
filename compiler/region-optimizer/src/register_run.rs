// SPDX-License-Identifier: GPL-2.0-or-later
//! Consecutive register saves or restores across fallthrough blocks.

use powerpc_ir::CallOp;

#[cfg(test)]
#[path = "register_run_tests.rs"]
mod tests;

/// A suffix of r14 through r31 transferred in order just below r11.
///
/// Each prefix block contains one access. The last block contains the
/// remaining accesses and a single unconditional return.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct RegisterRun {
    first: u8,
    singles: u8,
    stores: bool,
}

fn offset(register: u8) -> i32 {
    4 * (i32::from(register) - 32)
}

impl RegisterRun {
    /// Check the guest operations and the split before the final block.
    ///
    /// The host must separately verify ownership, fallthroughs, charges
    /// and the runtime conditions for direct access to the entire range.
    #[must_use]
    pub fn plan(words: &[u32], singles: usize) -> Option<Self> {
        let [accesses @ .., 0x4e80_0020] = words else {
            return None;
        };
        if !(2..=18).contains(&accesses.len()) || !(1..accesses.len()).contains(&singles) {
            return None;
        }
        // Derive the first register from the required end at r31. This
        // also keeps r11 outside the transferred range on every load.
        let first = 32 - accesses.len() as u8;
        let mut stores = None;
        for (register, &word) in (first..32).zip(accesses) {
            let (data, base, displacement, store) = match CallOp::decode(word)? {
                CallOp::Load(load) => (load.destination, load.source?, load.displacement, false),
                CallOp::Store {
                    source,
                    base: Some(base),
                    displacement,
                    update: false,
                } => (source, base, displacement, true),
                _ => return None,
            };
            if data.index() != register
                || base.index() != 11
                || i32::from(displacement) != offset(register)
                || stores.is_some_and(|prior| prior != store)
            {
                return None;
            }
            stores = Some(store);
        }
        Some(Self {
            first,
            singles: singles as u8,
            stores: stores?,
        })
    }

    /// First general-purpose register transferred.
    #[must_use]
    pub fn first(&self) -> u8 {
        self.first
    }

    /// Number of memory accesses, excluding the return.
    #[must_use]
    pub fn words(&self) -> u8 {
        32 - self.first
    }

    /// Signed byte displacement of the first access relative to r11.
    #[must_use]
    pub fn displacement(&self) -> i32 {
        offset(self.first)
    }

    /// Whether every access is a store. Otherwise every access is a load.
    #[must_use]
    pub fn stores(&self) -> bool {
        self.stores
    }

    /// Number of single-instruction blocks before the final block.
    #[must_use]
    pub fn singles(&self) -> u8 {
        self.singles
    }

    /// Expected total guest charge including the return.
    #[must_use]
    pub fn cycles(&self) -> u32 {
        u32::from(self.words()) + 1
    }
}
