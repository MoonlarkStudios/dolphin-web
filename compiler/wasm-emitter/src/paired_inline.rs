// SPDX-License-Identifier: GPL-2.0-or-later
//! A paired callee inside a verified caller's linked-branch tail.

use region_optimizer::PairedPath;

use super::{BASE, EntryLocals, Result, guard_stores, validate_path, write_with_locals};
use crate::body::Body;
use crate::paired_guard;
use crate::word_state::{CALL_DEPTH, DOWNCOUNT, EXCEPTIONS, LR, MSR, NPC, PC, XER_SO_OV, load};

#[cfg(test)]
#[path = "paired_inline_tests.rs"]
mod tests;

// Preserve local 65 even when the caller uses it for the saved MSR.
// The two predicate temporaries die before the first range is cached.
const RAM: u8 = 127;
const CALL_STATS_ON: u32 = CALL_DEPTH + 4;
const FPSCR: u32 = 740;
const FPSCR_ANY_E: i32 = 0xf8;
const FPSCR_FEX: i32 = 1 << 30;
const MSR_FE: i32 = (1 << 11) | (1 << 8);

/// Facts verified at the original caller's already charged `bl`.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct PairedInlineSite {
    /// Entry of the separately installed, single-entry paired callee.
    pub target: u32,
    /// Guest PC written into LR by the call.
    pub continuation: u32,
    /// Original loop label depth, n - i for caller block i of n.
    pub depth: u32,
    /// Original forward continuation label, j - i - 1 for block j.
    pub label: u32,
    /// Proven equal to state in caller locals 8..39. Zero disables reuse.
    pub forwarded_gprs: u32,
}

impl PairedInlineSite {
    /// Live GPR locals and original address roots eligible for reuse.
    #[must_use]
    pub fn inputs(path: &PairedPath<'_>) -> u32 {
        let mut mask = path.gpr_inputs();
        for range in path.region().ranges() {
            if let Some(root) = range.root {
                mask |= 1 << root.index();
            }
        }
        mask
    }
}

/// All offsets are relative to the insertion, excluding local declarations.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct PairedInlineCode {
    /// Initialized bytes in the output buffer.
    pub length: usize,
    /// Padded signed RAM base immediate.
    pub heap: usize,
    /// Completion without a numerical bailout.
    pub hot: usize,
    /// Completion after switching to conservative arithmetic.
    pub cold: usize,
    /// Original call's depth increment, immediately after the insertion.
    pub fallback: usize,
}

/// Insert after the caller's frame flush and depth cap, before incrementing
/// depth. The host must verify both owners, the original direct call,
/// continuation, layout, unit cycles, FPRF-off and fused codegen. The
/// original call must retain the guarded callee's interpreter fallback.
///
/// Extend the caller's i32 locals through 65, then add v128 locals 66..97
/// and i32 locals 98..127. Bind one padded `fp` import for each arithmetic
/// operation. Refusal leaves the original frame intact. After admission
/// the only side exit is a halting helper that has already set PC and
/// charged its cumulative prefix. Discard both buffers on failure.
pub fn emit_paired_inline(
    path: &PairedPath<'_>,
    site: PairedInlineSite,
    scratch: &mut [u8],
    calls: &mut [u32],
) -> Option<PairedInlineCode> {
    validate_path(path, site.target)?;
    let cycles = path.words().len() as u32;
    if calls.len() != path.region().arithmetic_count()
        || path.region().ranges().len() > usize::from(RAM - BASE)
        || site.target == 0
        || site.continuation == 0
        || site.continuation & 3 != 0
        || site.continuation.wrapping_sub(site.target) < 4 * cycles
        || !(2..=64).contains(&site.depth)
        || site.label > site.depth - 2
        || site.forwarded_gprs & !PairedInlineSite::inputs(path) != 0
    {
        return None;
    }
    let locals = EntryLocals {
        address: BASE + 1,
        gqr: BASE,
        ram: RAM,
        forwarded: site.forwarded_gprs,
    };
    let mut body = Body::new(scratch);
    enter(&mut body, site, locals).ok()?;
    guard_stores(&mut body, path, locals).ok()?;
    let (heap, hot, cold) = write_with_locals(&mut body, path, site.target, calls, locals).ok()?;
    resume(&mut body, site, cycles).ok()?;
    Some(PairedInlineCode {
        length: body.len(),
        heap,
        hot,
        cold,
        fallback: body.len(),
    })
}

fn enter(body: &mut Body<'_>, site: PairedInlineSite, locals: EntryLocals) -> Result {
    body.bytes(&[2, 0x40])?; // block $call
    for (offset, expected) in [(PC, site.target), (LR, site.continuation)] {
        load(body, offset)?;
        body.constant(expected as i32)?;
        body.bytes(&[0x47, 0x0d, 0])?;
    }
    // Do not skip the original statistics or consume a pending exception.
    // Honor FP-off in the caller even if the continuation is FP-gated.
    for offset in [CALL_STATS_ON, EXCEPTIONS] {
        load(body, offset)?;
        body.bytes(&[0x0d, 0])?;
    }
    body.bytes(&[0x20, 64, 0x0d, 0, 0x20, 0])?;
    body.memory(0x2d, 0, XER_SO_OV)?;
    body.bytes(&[0x41, 2, 0x71, 0x0d, 0])?;
    // Require IR and DR. Match RegionGuardsHold on the continuation
    // core. With FE set, no pending exception, no enables and no FEX,
    // the selected arithmetic cannot enable traps or raise FEX.
    // Shared predicates also check FP, LE, LSQE, rounding and GQR0.
    load(body, MSR)?;
    body.bytes(&[0x41, 0x30, 0x71, 0x41, 0x30, 0x47, 0x0d, 0])?;
    load(body, MSR)?;
    body.constant(MSR_FE)?;
    body.bytes(&[0x71, 4, 0x40])?; // if FE0 or FE1
    load(body, FPSCR)?;
    body.constant(FPSCR_ANY_E | FPSCR_FEX)?;
    body.bytes(&[0x71, 0x0d, 1, 0x0b])?; // br_if $call, end if
    load(body, paired_guard::GQR0)?;
    body.bytes(&[0x21, locals.gqr])
}

fn resume(body: &mut Body<'_>, site: PairedInlineSite, cycles: u32) -> Result {
    // LR was checked on entry and cannot change in this instruction set.
    // The caller's $X publishes both PCs from 56 and the budget from 58.
    body.constant(site.continuation as i32)?;
    body.bytes(&[0x22, 56, 0x21, 57, 0x20, 58])?;
    body.constant(cycles as i32)?;
    body.bytes(&[0x6b, 0x22, 58, 0x41, 0, 0x4c, 0x0d, site.depth as u8 + 2])?;
    // Match the state left by a real nested return with status 3. A direct
    // continuation leaves the caller's returning flag (local 63) alone.
    for (offset, index) in [(PC, 56), (NPC, 57), (DOWNCOUNT, 58)] {
        body.bytes(&[0x20, 0, 0x20, index])?;
        body.memory(0x36, 2, offset)?;
    }
    body.bytes(&[0x0c, site.label as u8 + 1, 0x0b])
}
