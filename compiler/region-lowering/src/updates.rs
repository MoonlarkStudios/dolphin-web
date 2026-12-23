// SPDX-License-Identifier: GPL-2.0-or-later
//! Keep RA on an alignment exception in a floating-point update form.
//!
//! The pinned emitter tests alignment before the direct access, but also
//! assigns the effective address after an alignment fault in the helper.
//! The interpreter skips that assignment. Carry the original alignment
//! predicate below the access's void if, then consume it at the update.

use crate::decode::{Instructions, Op};

pub(crate) struct Address {
    pub(crate) start: usize,
    pub(crate) constant: usize,
    pub(crate) predicate: usize,
    base: u8,
}

impl Address {
    /// Require a nonzero cached base register, a displacement or an index,
    /// and the pinned region's constant-true MSR test.
    pub(crate) fn parse(base: Op, mut ops: Instructions<'_>) -> Option<Self> {
        let index = ops.next()?.ok()?;
        if !(index.opcode == 0x41 || (index.opcode == 0x20 && (8..40).contains(&index.argument))) {
            return None;
        }
        let add = ops.next()?.ok()?;
        let set = ops.next()?.ok()?;
        let test = ops.next()?.ok()?;
        if add.opcode != 0x6a
            || (set.opcode, set.argument) != (0x21, 1)
            || (test.opcode, test.argument) != (0x41, 1)
        {
            return None;
        }
        Some(Self {
            start: base.start,
            constant: test.start,
            predicate: test.end,
            base: base.argument as u8,
        })
    }

    /// Match the void access and the immediately following assignment
    /// back to the same base. The helper's halt path returns from the
    /// function, which also discards the extra stack value.
    pub(crate) fn assignment(
        &self,
        code: &[u8],
        mut ops: Instructions<'_>,
        after: usize,
        relocations: &[u32],
    ) -> Option<usize> {
        if !code.get(after..)?.starts_with(&[0x04, 0x40]) {
            return None;
        }
        let mut depth = 0;
        let mut fallback = false;
        let mut helper = false;
        while let Some(item) = ops.next() {
            let op = item.ok()?;
            if op.start < after {
                continue;
            }
            match op.opcode {
                0x02..=0x04 => depth += 1,
                0x05 if depth == 1 => fallback = true,
                // The pinned helper reloads the frame's downcount and
                // returns status 2 if the operation halted the guest.
                0x10 if fallback => {
                    helper = relocations.binary_search(&(op.start as u32 + 1)).is_ok()
                        && halts_on_exception(code, ops.clone());
                }
                0x21 | 0x22 if op.argument == 1 => return None,
                0x0b => {
                    depth -= 1;
                    if depth == 0 {
                        let update = [0x20, 0, 0x20, 1, 0x21, self.base, 0x1a];
                        return (helper && code[op.end..].starts_with(&update)).then_some(op.end);
                    }
                }
                _ => {}
            }
        }
        None
    }
}

fn halts_on_exception(code: &[u8], mut ops: Instructions<'_>) -> bool {
    let Some(Ok(pointer)) = ops.next() else {
        return false;
    };
    let Some(Ok(load)) = ops.next() else {
        return false;
    };
    (pointer.opcode, pointer.argument) == (0x20, 0)
        && load.opcode == 0x28
        && code[load.end..].starts_with(&[0x21, 58, 4, 0x40, 0x41, 2, 0x0f, 0x0b])
}
