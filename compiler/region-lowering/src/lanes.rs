// SPDX-License-Identifier: GPL-2.0-or-later
//! Publish an already computed f64 to both halves of a single FPR.

use crate::Summary;
use crate::decode::instructions;
use crate::dispatch::Dispatch;
use crate::labels::relocatable;
use crate::writer::{MAX_SITES, Writer};

#[cfg(test)]
#[path = "lane_tests.rs"]
mod tests;

const PAIR_BYTES: usize = 16;
const VECTOR_BYTES: usize = 11;
const SAVED: usize = PAIR_BYTES - VECTOR_BYTES;

/// Combine consecutive stores of one local to PS0 and PS1 in a pinned body.
///
/// The contract of [`crate::lower`] applies. The complete FPR array must be
/// live, writable and exclusively owned by the emulation thread. This rules
/// out traps and observers between the stores. Run before any pass that
/// extends the pinned local groups. On refusal discard the output buffer.
/// Neither the source bytes nor the offsets change on refusal.
pub fn lower_lanes(code: &[u8], offsets: &mut [u32], output: &mut [u8]) -> Option<Summary> {
    if offsets.len() > MAX_SITES || !offsets.is_sorted() {
        return None;
    }
    let head = Dispatch::parse(code)?;
    let mut staged = [0; MAX_SITES];
    let mapped = &mut staged[..offsets.len()];
    let mut sites = offsets.iter().zip(mapped.iter_mut()).peekable();
    let mut out = Writer::new(output);
    let mut summary = Summary::default();
    let mut copied = 0;
    for item in instructions(code)? {
        let op = item.ok()?;
        // Even a canonical store through local 0 is unsafe if a fragment
        // can change the state pointer to address guest RAM.
        if matches!(op.opcode, 0x21 | 0x22) && op.argument == 0 {
            return None;
        }
        if op.start >= head.body_start()
            && op.start >= copied
            && op.opcode == 0x20
            && let Some(vector) = paired_store(&code[op.start..])
        {
            let end = op.start + PAIR_BYTES;
            if sites.peek().is_some_and(|pair| (*pair.0 as usize) < end) {
                return None;
            }
            out.push(code.get(copied..op.start)?)?;
            if summary.lanes == 0 {
                summary.probe_offset = out.len();
            }
            out.push(&vector)?;
            summary.lanes += 1;
            copied = end;
        }
        while let Some((&site, new)) = sites.next_if(|pair| (*pair.0 as usize) < op.end) {
            let at = site as usize;
            if !relocatable(op, at) || (op.start < head.body_start() && op.opcode != 4) {
                return None;
            }
            *new = site.checked_sub(summary.lanes * SAVED as u32)?;
        }
    }
    if summary.lanes == 0 || sites.next().is_some() {
        return None;
    }
    out.push(code.get(copied..)?)?;
    let result = out.finish();
    if result.len() + SAVED * summary.lanes as usize != code.len()
        || !instructions(result)?.all(|op| op.is_ok())
    {
        return None;
    }
    summary.output_bytes = result.len();
    offsets.copy_from_slice(mapped);
    Some(summary)
}

fn paired_store(code: &[u8]) -> Option<[u8; VECTOR_BYTES]> {
    // local.get state, local.get f64, f64.store align=8. The pinned frame
    // has a scalar temporary at 6 and cached f64 locals at 40 through 55.
    let [0x20, 0, 0x20, local @ (6 | 40..=55), 0x39, 3, lo, hi] = *code.first_chunk::<8>()? else {
        return None;
    };
    // FPR[n] occupies bytes 160 + 16*n .. 176 + 16*n of PowerPCState.
    // PS0 and PS1 have canonical two-byte offsets. Adding eight to the
    // aligned first lane cannot carry into the high LEB byte.
    let offset = u16::from(lo & 0x7f) | (u16::from(hi) << 7);
    if lo < 0x80 || !(160..672).contains(&offset) || !offset.is_multiple_of(16) {
        return None;
    }
    if code.get(8..PAIR_BYTES)? != [0x20, 0, 0x20, local, 0x39, 3, lo + 8, hi] {
        return None;
    }
    // f64x2.splat copies the bits, including NaN payloads and signed zero.
    // v128.store retains the original eight-byte alignment hint.
    Some([0x20, 0, 0x20, local, 0xfd, 0x14, 0xfd, 0x0b, 3, lo, hi])
}
