// SPDX-License-Identifier: GPL-2.0-or-later
//! Plan a register save whose complete store range is known at entry.

use powerpc_ir::{Register, SaveOp};

#[cfg(test)]
#[path = "register_save_tests.rs"]
mod tests;

/// A single-entry save with one guardable address interval.
///
/// Instructions remain in guest order. Before any effect the caller must
/// check the execution mode, privilege and pending exceptions, then prove
/// the aligned interval lies entirely in one directly writable RAM view.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RegisterSave {
    operations: [SaveOp; Self::MAX_WORDS],
    length: usize,
    base: Register,
    minimum: i32,
    span: u32,
    store_count: u32,
    inputs: u32,
    outputs: u32,
}

fn bit(reg: Register) -> u32 {
    1 << reg.index()
}

impl RegisterSave {
    /// Maximum number of guest instructions including the return.
    pub const MAX_WORDS: usize = 64;
    /// Bound on emitted word stores after expanding every `stmw`.
    pub const MAX_STORES: u32 = 128;

    /// Require a multiple-word save and a single final return. All stores
    /// must reference the same unmodified input register. A write to that
    /// register after the final store is permitted.
    #[must_use]
    pub fn plan(words: &[u32]) -> Option<Self> {
        if !(2..=Self::MAX_WORDS).contains(&words.len()) {
            return None;
        }
        let mut operations = [SaveOp::Return; Self::MAX_WORDS];
        let mut base = None;
        let mut minimum = i32::MAX;
        let mut end = i32::MIN;
        let mut store_count = 0;
        let mut has_multiple = false;
        let mut inputs = 0;
        let mut outputs = 0;
        for (i, &word) in words.iter().enumerate() {
            let op = SaveOp::decode(word)?;
            if (op == SaveOp::Return) != (i + 1 == words.len()) {
                return None;
            }
            operations[i] = op;
            match op {
                SaveOp::Store {
                    source,
                    base: address,
                    displacement,
                    multiple,
                } => {
                    if base.is_some_and(|r| r != address)
                        || outputs & bit(address) != 0
                        || displacement % 4 != 0
                    {
                        return None;
                    }
                    base = Some(address);
                    has_multiple |= multiple;
                    let saved = if multiple {
                        u32::MAX << source.index()
                    } else {
                        bit(source)
                    };
                    inputs |= (saved | bit(address)) & !outputs;
                    let count = saved.count_ones();
                    store_count += count;
                    if store_count > Self::MAX_STORES {
                        return None;
                    }
                    // Widen before expanding. A signed 16-bit displacement
                    // plus up to 32 words can cross the positive i16 limit.
                    let start = i32::from(displacement);
                    minimum = minimum.min(start);
                    end = end.max(start + 4 * count as i32);
                }
                SaveOp::Read { destination, .. } => outputs |= bit(destination),
                SaveOp::AddImmediate(add) => {
                    inputs |= add.source.map_or(0, bit) & !outputs;
                    outputs |= bit(add.destination);
                }
                SaveOp::Return => {}
            }
        }
        if !has_multiple {
            return None;
        }
        Some(Self {
            operations,
            length: words.len(),
            base: base?,
            minimum,
            span: (end - minimum) as u32,
            store_count,
            inputs,
            outputs,
        })
    }

    /// Original instruction order including the return. Retain overlapping
    /// writes and expand each multiple store in ascending register order.
    #[must_use]
    pub fn operations(&self) -> &[SaveOp] {
        &self.operations[..self.length]
    }

    /// Register containing the common address base on entry.
    #[must_use]
    pub fn base(&self) -> Register {
        self.base
    }

    /// Signed byte offset to add to the entry base with 32-bit wrapping.
    #[must_use]
    pub fn minimum(&self) -> i32 {
        self.minimum
    }

    /// Width of the guard interval in bytes, including gaps.
    #[must_use]
    pub fn span(&self) -> u32 {
        self.span
    }

    /// Number of individual word writes, including repeated addresses.
    #[must_use]
    pub fn store_count(&self) -> u32 {
        self.store_count
    }

    /// GPRs read before any assignment, including the address base.
    #[must_use]
    pub fn gpr_inputs(&self) -> u32 {
        self.inputs
    }

    /// GPRs to commit on completion, including any write to r0.
    #[must_use]
    pub fn gpr_outputs(&self) -> u32 {
        self.outputs
    }
}
