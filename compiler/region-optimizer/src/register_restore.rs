// SPDX-License-Identifier: GPL-2.0-or-later
//! Check a straight-line restore and bound every guest read before execution.

use powerpc_ir::{Register, RestoreOp, RestoreTarget};

#[cfg(test)]
#[path = "register_restore_tests.rs"]
mod tests;

/// An optional `lmw`, then alternating loads and state writes, ending
/// with one last load. All scalar loads use the same temporary register.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RegisterRestore {
    operations: [RestoreOp; Self::MAX_WORDS],
    length: usize,
    base: Register,
    temporary: Register,
    minimum: i32,
    span: u32,
    interpreter_count: usize,
    cycles: u32,
}

impl RegisterRestore {
    /// Maximum number of instructions in a restore, before expanding `lmw`.
    pub const MAX_WORDS: usize = 64;

    /// Admit one entry independently. Require a single unmodified address
    /// base and at least one privileged GQR write. The memory interval may
    /// contain gaps and repeated reads. Never infer that gaps can be read.
    #[must_use]
    pub fn plan(words: &[u32]) -> Option<Self> {
        if !(3..=Self::MAX_WORDS).contains(&words.len()) {
            return None;
        }
        let mut decoded = words.iter().copied().map(RestoreOp::decode);
        let first = decoded.next()??;
        let RestoreOp::Load { base, multiple, .. } = first else {
            return None;
        };
        let mut operations = [first; Self::MAX_WORDS];
        for (slot, op) in operations[1..].iter_mut().zip(decoded) {
            *slot = op?;
        }
        let start = usize::from(multiple);
        let RestoreOp::Load {
            destination: temporary,
            multiple: false,
            ..
        } = operations[start]
        else {
            return None;
        };
        if temporary == base || (words.len() - start).is_multiple_of(2) {
            return None;
        }

        let mut minimum = i32::MAX;
        let mut end = i32::MIN;
        let mut interpreter_count = None;
        let mut cycles = 0;
        for (i, &op) in operations[..words.len()].iter().enumerate() {
            cycles += op.cycles();
            let write = i >= start && (i - start) % 2 == 1;
            match op {
                RestoreOp::Load {
                    destination,
                    base: address,
                    displacement,
                    multiple,
                } if !write
                    && base == address
                    && displacement % 4 == 0
                    && multiple == (i < start) =>
                {
                    let count = if multiple {
                        // Both registers must survive the entire multiple load.
                        if destination.index() <= base.index().max(temporary.index()) {
                            return None;
                        }
                        32 - i32::from(destination.index())
                    } else {
                        if destination != temporary {
                            return None;
                        }
                        1
                    };
                    // Expand in i32. The last word can exceed i16::MAX.
                    let offset = i32::from(displacement);
                    minimum = minimum.min(offset);
                    end = end.max(offset + 4 * count);
                }
                RestoreOp::Write { source, target } if write && source == temporary => {
                    if matches!(target, RestoreTarget::Gqr(_)) {
                        interpreter_count.get_or_insert(i + 1);
                    }
                }
                _ => return None,
            }
        }
        Some(Self {
            operations,
            length: words.len(),
            base,
            temporary,
            minimum,
            span: (end - minimum) as u32,
            interpreter_count: interpreter_count?,
            cycles,
        })
    }

    /// Original operation order. Repeated reads and writes remain distinct.
    #[must_use]
    pub fn operations(&self) -> &[RestoreOp] {
        &self.operations[..self.length]
    }

    /// Address register on entry.
    #[must_use]
    pub fn base(&self) -> Register {
        self.base
    }

    /// Destination of all single-word reads, live after the final one.
    #[must_use]
    pub fn temporary(&self) -> Register {
        self.temporary
    }

    /// Signed displacement to add to the base with 32-bit wrapping.
    #[must_use]
    pub fn minimum(&self) -> i32 {
        self.minimum
    }

    /// Width of the guard interval in bytes, including gaps.
    #[must_use]
    pub fn span(&self) -> u32 {
        self.span
    }

    /// Number of instructions through the first privileged GQR write.
    #[must_use]
    pub fn interpreter_count(&self) -> usize {
        self.interpreter_count
    }

    /// Total expected analyzer charge for this entry.
    #[must_use]
    pub fn cycles(&self) -> u32 {
        self.cycles
    }
}
