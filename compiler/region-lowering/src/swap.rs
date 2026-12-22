// SPDX-License-Identifier: GPL-2.0-or-later
//! Share one byte-reversal mask among the fast word loads of a fragment.
//! Each load still reads exactly four bytes at its original address.

use crate::Summary;
use crate::decode::instructions;
use crate::dispatch::Dispatch;
use crate::labels::relocatable;
use crate::writer::{MAX_SITES, Writer};

#[cfg(test)]
#[path = "swap_tests.rs"]
mod tests;

// i32.load align=1 offset=0, local.set 2, then EmitBswap32FromLocal(2).
const LOAD: &[u8; 28] = &[
    0x28, 0, 0, 0x21, 2, 0x20, 2, 0x41, 8, 0x77, 0x41, 0xff, 0x81, 0xfc, 7, 0x71, 0x20, 2, 0x41, 8,
    0x78, 0x41, 0x80, 0xfe, 0x83, 0x78, 0x71, 0x72,
];

/// Replace at least two complete scalar loads and swaps in a pinned body.
///
/// The host must check support for relaxed SIMD. The conditions of
/// [`crate::lower`] apply. The generated body has two extra vector locals
/// and must be assembled after this pass. On refusal discard the output.
/// The original code and offsets remain unchanged on refusal.
pub fn lower_swap(code: &[u8], offsets: &mut [u32], output: &mut [u8]) -> Option<Summary> {
    lower_selected::<true, false>(code, offsets, output)
}

/// Apply the contract of [`lower_swap`] to standalone local-2 reversals only.
#[cfg(feature = "research")]
pub fn lower_other_swaps(code: &[u8], offsets: &mut [u32], output: &mut [u8]) -> Option<Summary> {
    lower_selected::<false, true>(code, offsets, output)
}

/// Share the mask and two-site threshold between both kinds of reversal.
/// The contract of [`lower_swap`] applies.
#[cfg(feature = "research")]
pub fn lower_all_swaps(code: &[u8], offsets: &mut [u32], output: &mut [u8]) -> Option<Summary> {
    lower_selected::<true, true>(code, offsets, output)
}

fn lower_selected<const LOADS: bool, const OTHER: bool>(
    code: &[u8],
    offsets: &mut [u32],
    output: &mut [u8],
) -> Option<Summary> {
    if offsets.len() > MAX_SITES || !offsets.is_sorted() {
        return None;
    }
    let head = Dispatch::parse(code)?;
    // The nine verified local groups end with two or three frame i32s
    // starting at 63. Append a tenth group without renumbering any local.
    let mask = 63 + code[17];
    let temp = mask + 1;
    let mut out = Writer::new(output);
    out.push(&[10])?;
    out.push(&code[1..19])?;
    out.push(&[2, 0x7b])?;

    // Just before $X, $L, $D and the n labels. Compute 0x00010203 once
    // per activation. Its little-endian bytes are 3,2,1,0 in every lane.
    let setup = head.labels_end() - 2 * (head.len() + 3);
    out.push(&code[19..setup])?;
    out.push(&[0x41, 0x83, 0x84, 4, 0xfd, 0x11, 0x21, mask])?;
    let mut copied = setup;
    let mut staged = [0; MAX_SITES];
    let mapped = &mut staged[..offsets.len()];
    let mut sites = offsets.iter().zip(mapped.iter_mut()).peekable();
    let mut summary = Summary::default();
    let mut load_end = 0;
    let mut others = 0;
    let reversal = &LOAD[5..];
    for item in instructions(code)? {
        let op = item.ok()?;
        let load = op.start >= head.body_start()
            && op.opcode == 0x28
            && code[op.start..].starts_with(LOAD);
        // Even in the standalone arm, exclude the suffix of a decoded load.
        // Looking backwards five bytes would also match some f64 literals.
        if load {
            load_end = op.start + LOAD.len();
        }
        let other = OTHER
            && op.start >= head.body_start()
            && op.start >= load_end
            && op.opcode == 0x20
            && code[op.start..].starts_with(reversal);
        if (LOADS && load) || other {
            let end = if other {
                op.start + reversal.len()
            } else {
                load_end
            };
            if sites.peek().is_some_and(|pair| (*pair.0 as usize) < end) {
                return None;
            }
            out.push(code.get(copied..op.start)?)?;
            if summary.swaps == 0 {
                summary.probe_offset = out.len();
            }
            if other {
                // Splat the existing word without changing any local, address,
                // guard, memory operation or value below it on the stack.
                out.push(&[
                    0x20, 2, 0xfd, 0x11, 0x20, mask, 0xfd, 0x80, 2, 0xfd, 0x1b, 0,
                ])?;
                others += 1;
            } else {
                write_load(&mut out, mask, temp)?;
            }
            summary.swaps += 1;
            copied = end;
        }
        while let Some((&site, new)) = sites.next_if(|pair| (*pair.0 as usize) < op.end) {
            let at = site as usize;
            if !relocatable(op, at) || (op.start < head.body_start() && op.opcode != 4) {
                return None;
            }
            // Before setup only the two declaration bytes have shifted.
            // After it, map relative to the last original byte copied.
            *new = if at < setup {
                site.checked_add(2)?
            } else {
                u32::try_from(out.len() + at.checked_sub(copied)?).ok()?
            };
        }
    }
    if summary.swaps < 2 || sites.next().is_some() {
        return None;
    }
    out.push(code.get(copied..)?)?;
    let result = out.finish();
    if code.len() + 10 != result.len() + 7 * summary.swaps as usize + 4 * others
        || !instructions(result)?.all(|op| op.is_ok())
    {
        return None;
    }
    summary.output_bytes = result.len();
    offsets.copy_from_slice(mapped);
    Some(summary)
}

fn write_load(out: &mut Writer<'_>, mask: u8, temp: u8) -> Option<()> {
    // Preserve the raw word even when another path can observe local 2.
    // The engine can eliminate the first extraction when its result dies.
    out.push(&[0xfd, 0x5c, 0, 0, 0x22, temp])?; // v128.load32_zero, tee
    out.push(&[0xfd, 0x1b, 0, 0x21, 2])?; // i32x4.extract_lane 0, set 2
    // Every index is in 0..=3, so relaxed_swizzle is exact even on
    // engines that use different rules for out-of-range indices.
    out.push(&[0x20, temp, 0x20, mask, 0xfd, 0x80, 2, 0xfd, 0x1b, 0])
}
