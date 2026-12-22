// SPDX-License-Identifier: GPL-2.0-or-later
//! Count opportunities to share MEM1 address normalization. These points
//! describe the effective-address inputs, independent of which arm runs.
//! They do not prove that a common bounds check would succeed.

use crate::access::access;
use crate::decode::instructions;
use crate::paths;

#[cfg(test)]
#[path = "base_tests.rs"]
mod tests;

// 24 KiB of points on wasm32, 48 KiB on a 64-bit host. The pinned word
// sequences exceed 96 bytes each, even with a one-byte displacement.
pub(crate) const MAX_POINTS: usize = 3072;

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub(crate) struct Point {
    /// Byte offset of the RAM guard's if, before either arm executes.
    pub(crate) guard: usize,
    /// 2 isolated, 3 first, 4 same displacement as first, 5 different.
    pub(crate) kind: u32,
}

#[derive(Clone, Copy)]
struct First {
    point: usize,
    displacement: i32,
}

/// Report top-level accesses in instruction order. Supply the validated
/// body ranges from `paths::analyze` for this fragment. Discard output on
/// refusal. A block can have multiple interleaved groups, one per live
/// version of each cached base. No fact survives a new block entry.
pub(crate) fn groups(code: &[u8], blocks: &[paths::Block], out: &mut [Point]) -> Option<usize> {
    let mut ops = instructions(code)?;
    let mut count = 0;
    for block in blocks {
        let mut first = [None::<First>; 32];
        let mut depth = 0usize;
        loop {
            let op = ops.next()?.ok()?;
            if op.start < block.start {
                continue;
            }
            if op.start >= block.end {
                if op.start != block.end || depth != 0 || op.opcode != 0x0b {
                    return None;
                }
                break;
            }
            match op.opcode {
                2..=4 => depth += 1,
                0x0b => depth = depth.checked_sub(1)?,
                // A helper cannot mutate a caller's Wasm local. Any
                // reload or assignment can, even on one conditional arm.
                // Scan through matched loads to see their destinations.
                0x21 | 0x22 if (9..40).contains(&op.argument) => {
                    first[(op.argument - 8) as usize] = None;
                }
                0x20 if depth == 0 && (9..40).contains(&op.argument) => {
                    let Some(word) = access(code, op, ops.clone()) else {
                        continue;
                    };
                    if word.end > block.end || count == MAX_POINTS || count == out.len() {
                        return None;
                    }
                    let slot = &mut first[(word.base - 8) as usize];
                    let kind = if let Some(origin) = slot {
                        out[origin.point].kind = 3;
                        if origin.displacement == word.displacement {
                            4
                        } else {
                            5
                        }
                    } else {
                        *slot = Some(First {
                            point: count,
                            displacement: word.displacement,
                        });
                        2
                    };
                    out[count] = Point {
                        guard: word.guard,
                        kind,
                    };
                    count += 1;
                }
                _ => {}
            }
        }
    }
    Some(count)
}
