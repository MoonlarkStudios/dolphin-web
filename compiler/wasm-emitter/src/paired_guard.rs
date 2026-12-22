// SPDX-License-Identifier: GPL-2.0-or-later
//! Read-only entry predicate for a paired-single memory region.

use dolphin_web_compiler::CapacityError;
use powerpc_ir::{PairedRegion, Register};

use crate::body::Body;
use crate::fragment::slot;

#[cfg(test)]
#[path = "paired_guard_tests.rs"]
mod tests;

pub(crate) const GQR0: u32 = 4480;
const MEM1_BYTES: u32 = 24 << 20;
const VIEW_MASK: i32 = 0xbfff_ffff_u32 as i32;

/// Push one i32 boolean for GQR0, MEM1 bounds and double-access alignment.
/// Local 0 must point to a valid pinned Dolphin state with current GPRs.
/// This expression reads only that state. It needs no additional locals.
///
/// Keep the existing dispatch, budget, FP, MSR, HID2 and memory-mode gates.
/// Evaluate before any architectural effects. On zero, run the original
/// entry with all its checks and charges intact. Addresses may alias even
/// when the predicate passes. Preserve guest memory operation order.
///
/// Returns the byte length or `None` for an impossible span or insufficient
/// space. Discard any partial output on refusal.
pub fn emit_paired_guard(region: &PairedRegion, scratch: &mut [u8]) -> Option<usize> {
    if !supported(region) {
        return None;
    }
    let mut body = Body::new(scratch);
    body.bytes(&[0x20, 0]).ok()?;
    body.load_word(GQR0).ok()?;
    body.bytes(&[0x45]).ok()?; // i32.eqz
    ranges(&mut body, region, None, 0).ok()?;
    Some(body.len())
}

pub(crate) fn supported(region: &PairedRegion) -> bool {
    region
        .ranges()
        .iter()
        .all(|r| (1..=MEM1_BYTES).contains(&r.span))
}

// Combine the GQR0 predicate on the stack with every range check. A
// direct body can reuse the checked MEM1 offsets, one local per root.
pub(crate) fn ranges(
    body: &mut Body<'_>,
    region: &PairedRegion,
    cache: Option<u8>,
    forwarded: u32,
) -> Result<(), CapacityError> {
    for (i, range) in region.ranges().iter().enumerate() {
        let limit = MEM1_BYTES - range.span;
        // With wrapping i32 addition, adding the sign bit is equivalent
        // to flipping it. Fold that bias into the constant displacement.
        root(body, range.root, forwarded)?;
        body.constant(range.minimum ^ i32::MIN)?;
        body.bytes(&[0x6a])?; // i32.add
        body.constant(VIEW_MASK)?;
        body.bytes(&[0x71])?; // fold both MEM1 aliases
        if let Some(first) = cache {
            body.bytes(&[0x22, first + i as u8])?;
        }
        body.constant(limit as i32)?;
        body.bytes(&[0x4d, 0x71])?; // i32.le_u, i32.and

        if let Some(offset) = range.aligned_offset {
            // Only the double accesses need word alignment. The lowest
            // address can belong to an unaligned paired load or store.
            root(body, range.root, forwarded)?;
            body.bytes(&[0x41, 3, 0x71])?;
            body.constant(offset.wrapping_neg() & 3)?;
            body.bytes(&[0x46, 0x71])?; // i32.eq, i32.and
        }
    }
    Ok(())
}

// Only the inline caller can prove that these locals still equal state.
pub(super) fn root(
    body: &mut Body<'_>,
    base: Option<Register>,
    forwarded: u32,
) -> Result<(), CapacityError> {
    if let Some(reg) = base {
        if forwarded & (1 << reg.index()) != 0 {
            return body.bytes(&[0x20, 8 + reg.index()]);
        }
        body.bytes(&[0x20, 0])?;
        body.load_word(slot(reg))
    } else {
        body.constant(0)
    }
}
