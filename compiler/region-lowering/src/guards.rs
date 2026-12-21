// SPDX-License-Identifier: GPL-2.0-or-later
//! Shorten MEM1 predicates without moving a memory access or changing its width.
//! Local 1 holds the effective address. Its original value remains available to
//! the RAM path, L1, gather pipe, MMU helper and update forms.
use crate::decode::{Instructions, instructions};
use crate::edits::{Edits, ordered};
use crate::updates::Address;

#[cfg(test)]
#[path = "guard_tests.rs"]
mod tests;

const MAX_GUARDS: usize = 512;
// 19 bytes of offset calculation, i32.const with up to five SLEB
// bytes, the comparison and the conjunction with earlier checks.
const ALIGNMENT: &[u8] = &[0x20, 1, 0x41, 3, 0x71, 0x45];
const MAX_REPLACEMENT: usize = 19 + 6 + 2 + ALIGNMENT.len();
const SIGN: u32 = 0x8000_0000;
const VIEW_MASK: u32 = 0xbfff_ffff;

#[derive(Clone, Copy, Default)]
struct Guard {
    start: u32,
    update: Option<usize>,
    limit: u32,
    aligned: bool,
}

pub(crate) struct Guards {
    patches: [Guard; MAX_GUARDS],
    count: usize,
}

impl Guards {
    pub(crate) fn scan(code: &[u8], offsets: &[u32], edits: &mut Edits<'_>) -> Option<Self> {
        if !ordered(offsets) {
            return None;
        }
        let mut result = Self {
            patches: [Guard::default(); MAX_GUARDS],
            count: 0,
        };
        let mut next = instructions(code)?;
        let mut end = 0;
        let mut address = None;
        while let Some(op) = next.next() {
            let op = op.ok()?;
            if op.start < end || op.opcode != 0x20 {
                continue;
            }
            if (9..40).contains(&op.argument) {
                // An index can be another GPR. Do not overwrite a successful
                // match with an unsuccessful one starting at that index.
                if let Some(base) = Address::parse(op, next.clone()) {
                    address = Some(base);
                }
                continue;
            }
            if op.argument != 1 {
                continue;
            }
            let Some((mut patch, after)) = Guard::parse(op.start, next.clone()) else {
                continue;
            };
            let mut first = op.start;
            if patch.aligned
                && let Some(base) = &address
                && base.predicate == op.start
                && let Some(at) = base.assignment(code, next.clone(), after, offsets)
            {
                first = base.start;
                patch.start = base.constant as u32;
                patch.update = Some(at);
                let i = offsets.partition_point(|&site| (site as usize) < at);
                if offsets.get(i).is_some_and(|&site| (site as usize) < at + 7) {
                    return None;
                }
            }
            // Constants in the retained prefix must also remain unchanged
            // during assembly. A hint at the following if is outside the edit.
            let index = offsets.partition_point(|&site| (site as usize) < first);
            if offsets
                .get(index)
                .is_some_and(|&site| (site as usize) < after)
            {
                return None;
            }
            *result.patches.get_mut(result.count)? = patch;
            result.count += 1;
            let keep_end = patch.start as usize + patch.emit(&mut [0; MAX_REPLACEMENT]);
            if keep_end >= after {
                return None;
            }
            edits.remove(keep_end..after);
            end = after;
        }
        (result.count > 0).then_some(result)
    }

    pub(crate) fn rewrite(&self, code: &mut [u8]) {
        for patch in &self.patches[..self.count] {
            patch.emit(&mut code[patch.start as usize..]);
            if let Some(at) = patch.update {
                // if (aligned) { base = address }. Replace the unused
                // state pointer and drop with if (void) and end.
                code[at..at + 2].copy_from_slice(&[0x04, 0x40]);
                code[at + 6] = 0x0b;
            }
        }
    }

    pub(crate) fn count(&self) -> u32 {
        self.count as u32
    }

    pub(crate) fn probe(&self) -> usize {
        self.patches[0].start as usize
    }
}

impl Guard {
    // Begin after local.get 1. Match straight-line, side-effect-free
    // instructions only. A local.tee caching the offset must survive intact.
    fn parse(start: usize, mut ops: Instructions<'_>) -> Option<(Self, usize)> {
        let mut take = |opcode| ops.next()?.ok().filter(|op| op.opcode == opcode);
        let first = take(0x41)?.argument;
        let aligned = first == 3;
        if aligned {
            take(0x71)?; // (EA & 3) == 0
            take(0x45)?;
            take(0x71)?; // combine with earlier checks
            if take(0x20)?.argument != 1 || take(0x41)?.argument != SIGN {
                return None;
            }
        } else if first != SIGN {
            return None;
        }
        take(0x73)?; // (EA ^ SIGN) & VIEW_MASK
        if take(0x41)?.argument != VIEW_MASK {
            return None;
        }
        take(0x71)?;
        let limit = take(0x41)?.argument;
        if limit >= 1 << 30 {
            return None;
        }
        take(0x4d)?; // i32.le_u
        let mut end = take(0x71)?.end;

        // lfd/stfd also test EA's high bit. A successful range check
        // already proves that it was set, even for the uncached alias.
        if aligned && let Some(after) = high_bit_check(ops) {
            end = after;
        }
        Some((
            Self {
                start: start as u32,
                update: None,
                limit,
                aligned,
            },
            end,
        ))
    }

    fn emit(self, output: &mut [u8]) -> usize {
        let (prefix, bound, compare): (&[u8], u32, u8) = if self.aligned {
            // Rotate x = (EA ^ SIGN) & VIEW_MASK. Misalignment sets one
            // of the top two bits. Otherwise this is exactly x / 4.
            (
                &[
                    0x20, 1, 0x41, 0x80, 0x80, 0x80, 0x80, 0x78, 0x73, 0x41, 0xff, 0xff, 0xff,
                    0xff, 0x7b, 0x71, 0x41, 2, 0x78,
                ],
                self.limit >> 2,
                0x4d,
            )
        } else {
            // Flipping both sign bits maps unsigned order to signed
            // order. VIEW_MASK preserves the sign bit, so the xor cancels.
            (
                &[0x20, 1, 0x41, 0xff, 0xff, 0xff, 0xff, 0x7b, 0x71],
                self.limit | SIGN,
                0x4c,
            )
        };
        let mut i = 0;
        if self.update.is_some() {
            output[..ALIGNMENT.len()].copy_from_slice(ALIGNMENT);
            i += ALIGNMENT.len();
        }
        output[i..i + prefix.len()].copy_from_slice(prefix);
        i += prefix.len();
        output[i] = 0x41;
        i += 1;
        let mut value = bound as i32;
        while !(-64..64).contains(&value) {
            output[i] = value as u8 | 0x80;
            value >>= 7;
            i += 1;
        }
        output[i..i + 2].copy_from_slice(&[value as u8 & 0x7f, compare]);
        // The update form also replaces the constant-true MSR test, so
        // only that form omits the final conjunction with the prior value.
        if self.update.is_some() {
            i + 2
        } else {
            output[i + 2] = 0x71;
            i + 3
        }
    }
}

fn high_bit_check(mut ops: Instructions<'_>) -> Option<usize> {
    let mut end = 0;
    for (opcode, argument) in [
        (0x20, 1),
        (0x41, SIGN),
        (0x71, 0),
        (0x41, 0),
        (0x47, 0),
        (0x71, 0),
    ] {
        let op = ops.next()?.ok()?;
        if (op.opcode, op.argument) != (opcode, argument) {
            return None;
        }
        end = op.end;
    }
    Some(end)
}
