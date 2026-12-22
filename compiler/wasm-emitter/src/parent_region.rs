// SPDX-License-Identifier: GPL-2.0-or-later
//! Carry an indirect caller and its leaf inside a third owner's Wasm frame.

use powerpc_ir::CallRegion;

use super::{
    Entry, FramePublication, I32_LOCALS, INLINE, Result, code_range, code_ranges, execute,
};
use crate::body::Body;

/// A linked register transfer in the original 65-local region frame.
/// The host proves the site and its unguarded forward edge before insertion.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct ParentSite {
    /// First guest byte of the parent owner.
    pub start: u32,
    /// Exclusive guest end of the complete parent owner.
    pub end: u32,
    /// Aligned PC of the parent's continuation following the linked call.
    pub continuation: u32,
    /// Original branch depth of the dispatch loop.
    pub depth: u32,
    /// Original forward branch depth of the proven continuation.
    pub label: u32,
}

/// Offsets are relative to the first inserted instruction. The host adds
/// both new groups of locals after the original ones, in the order shown.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct ParentRegionCode {
    /// Number of bytes to insert.
    pub length: usize,
    /// First byte of the padded RAM base immediate.
    pub heap: usize,
    /// Start of execution after the last possible refusal.
    pub hot: usize,
    /// Optional second leaf block.
    pub second: usize,
    /// Caller continuation following either leaf return.
    pub continuation: usize,
    /// First byte after the insertion, at the original dispatch branch.
    pub refusal: usize,
    /// Number of new i32 locals, starting at index 65.
    pub i32_count: u8,
    /// Number of new i64 locals, following the i32 group.
    pub i64_count: u8,
}

/// Emit a guarded call path immediately before the parent's original
/// `br $L`, after the charged linked call has set LR and cleared local 63.
///
/// The host must verify the three owners, joint invalidation, source and
/// cycle metadata, state layout, parent frame and public continuation.
/// Decline invalid ranges, overlapping owners, impossible labels and short
/// buffers. Discard any partial output on refusal.
pub fn emit_parent_region(
    path: &CallRegion,
    caller_pc: u32,
    callee_pc: u32,
    site: ParentSite,
    scratch: &mut [u8],
) -> Option<ParentRegionCode> {
    emit(
        path,
        caller_pc,
        callee_pc,
        site,
        FramePublication::Immediate,
        scratch,
    )
}

/// Emit the same guarded insertion as [`emit_parent_region`] but keep
/// PC, NPC and downcount in the parent's locals until an original exit.
///
/// In addition to the ordinary site proof, the host must verify that the
/// budget and dispatch exits flush the frame and the forward continuation
/// accepts those locals without requiring the three fields in memory.
/// Discard any partial output on refusal.
pub fn emit_parent_frame(
    path: &CallRegion,
    caller_pc: u32,
    callee_pc: u32,
    site: ParentSite,
    scratch: &mut [u8],
) -> Option<ParentRegionCode> {
    emit(
        path,
        caller_pc,
        callee_pc,
        site,
        FramePublication::ParentExit,
        scratch,
    )
}

fn emit(
    path: &CallRegion,
    caller_pc: u32,
    callee_pc: u32,
    site: ParentSite,
    frame: FramePublication,
    scratch: &mut [u8],
) -> Option<ParentRegionCode> {
    // With a forward edge there is at least one more body label before
    // $D and $L. Bound the original depths before adding the new block.
    if !(2..=64).contains(&site.depth)
        || site.label > site.depth - 2
        || site.continuation & 3 != 0
        || site.continuation <= site.start
        || site.continuation >= site.end
    {
        return None;
    }
    let owners = code_ranges(path, caller_pc, callee_pc)?;
    let parent = code_range(site.start, site.end.checked_sub(site.start)?)?;
    if owners
        .iter()
        .any(|range| range.start < parent.end && parent.start < range.end)
    {
        return None;
    }
    let [caller, callee] = owners;
    let mut body = Body::new(scratch);
    let sites = execute(
        &mut body,
        path,
        caller_pc,
        callee_pc,
        &[caller, callee, parent],
        Entry::Parent(frame),
    )
    .ok()?;
    exit(&mut body, site).ok()?;
    Some(ParentRegionCode {
        length: body.len(),
        heap: sites.heap,
        hot: sites.hot,
        second: sites.second,
        continuation: sites.continuation,
        refusal: body.len(),
        i32_count: I32_LOCALS,
        i64_count: 1,
    })
}

fn exit(body: &mut Body<'_>, site: ParentSite) -> Result {
    let depth = site.depth as u8;
    // No store or parent-local assignment was reachable on refusal.
    // Both $X and $D flush the updated locals. The direct edge inherits
    // them just as it would after the original forward br_if.
    body.bytes(&[
        0x20,
        INLINE.next,
        0x22,
        56,
        0x21,
        57, // PC = NPC = masked LR
        0x20,
        INLINE.budget,
        0x22,
        58,
        0x41,
        0,
        0x4c,
        0x0d,
        depth + 2, // br_if $X
        0x20,
        56,
    ])?;
    body.constant(site.continuation as i32)?;
    // A nonmatching return needs the public dispatch map. Skip the
    // parent's private lookup and leave its returning flag clear.
    body.bytes(&[
        0x47,
        0x0d,
        depth, // br_if $D
        0x0c,
        site.label as u8 + 1, // br to the parent's continuation
        0x0b,                 // end $refuse, fall through to the original br $L
    ])
}
