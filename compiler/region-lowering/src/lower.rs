// SPDX-License-Identifier: GPL-2.0-or-later
use crate::branches::Branches;
use crate::decode::instructions;
use crate::edits::Edits;
use crate::guards::Guards;
use crate::registers::Registers;

/// Changes in the resulting body. Counts are static instructions.
#[derive(Debug, Default, Clone, Copy, Eq, PartialEq)]
pub struct Summary {
    /// A changed instruction boundary in the output for execution probes.
    pub probe_offset: usize,
    /// Length of the resulting body, including the local declarations.
    pub output_bytes: usize,
    /// Guest register reads made redundant by a later assignment.
    pub removed_loads: u32,
    /// Cached adds emitted without a redundant state pointer or drop.
    pub folded_adds: u32,
    /// Static conditional branches with a direct final successor.
    pub redirected: u32,
    /// Pure memory predicates replaced with shorter equivalents.
    pub guards: u32,
    /// PC comparisons replaced by table dispatch.
    pub tables: u32,
    /// Prologue loads bypassed on at least one direct incoming edge.
    pub forwarded: u32,
    /// Blocks with an inner loop on a proven constant self-edge.
    pub repeats: u32,
    /// GPR loads skipped on those inner loop branches.
    pub carried: u32,
    /// Cached word accesses with the helper address moved to the slow path.
    pub words: u32,
    /// Decisions that can transfer without publishing PC and NPC.
    pub edges: u32,
    /// Forward transfers that can skip a dead condition-register store.
    #[cfg(feature = "research")]
    pub deferred: u32,
    /// Disjoint pairs of blocks with a local backedge.
    #[cfg(feature = "research")]
    pub cycles: u32,
    /// Indirect exits guarded by a dispatch range check.
    pub escapes: u32,
    /// Scalar word loads with a byte reversal replaced by a vector shuffle.
    pub swaps: u32,
    /// Identical pairs of FPR lane writes replaced by one vector store.
    #[cfg(feature = "research")]
    pub lanes: u32,
    /// MEM1 word guards that fold the sign bit into the heap base.
    #[cfg(feature = "research")]
    pub biases: u32,
}

/// Replace a sparse chain of PC comparisons with a shorter table.
///
/// This independent pass has the same buffer contract as [`lower`].
pub fn lower_tables(code: &mut [u8], offsets: &mut [u32], scratch: &mut [u8]) -> Option<Summary> {
    crate::tables::lower(code, offsets, scratch)
}

/// Lower one unassembled fragment from the pinned Dolphin translator.
///
/// `code` is a complete function body without its length prefix. Parameter
/// zero must point to a live PowerPCState throughout the call. GPR loads
/// from that state are ordinary, aligned and cannot trap. The function's
/// locals are private even when it calls another function.
///
/// `offsets` must include every relocation and hint in ascending order.
/// `scratch` needs one bit per code byte. A refusal (including no edits)
/// leaves both input slices unchanged. Success updates offsets in place
/// and leaves the compacted body in the first `output_bytes` bytes.
pub fn lower(code: &mut [u8], offsets: &mut [u32], scratch: &mut [u8]) -> Option<Summary> {
    let mut edits = Edits::new(scratch, code.len())?;
    let mut registers = Registers::default();
    let mut summary = Summary::default();
    for op in instructions(code)? {
        registers.visit(op.ok()?, &mut edits, &mut summary)?;
    }
    if summary.removed_loads == 0 && summary.folded_adds == 0 {
        return None;
    }
    summary.probe_offset = edits.first()?;
    summary.output_bytes = edits.apply(code, offsets, |_| {})?;
    Some(summary)
}

/// Specialize the dispatch after a conditional branch.
///
/// This is a separate candidate with the same buffer contract as [`lower`].
/// It requires the pinned frame and exact dispatch labels. Decline when
/// either successor can still require the original loop or FP guard.
pub fn lower_branches(code: &mut [u8], offsets: &mut [u32], scratch: &mut [u8]) -> Option<Summary> {
    lower_branches_before_repeat(code, offsets, scratch)?.summary
}

/// Results of a complete branch scan, including a scan that made no edits.
pub struct BranchScan {
    /// A publication is due only when the branch pass changed the body.
    pub summary: Option<Summary>,
    /// False rules out a repeat on this exact output. True requires the
    /// full repeat pass, including all its control flow and site checks.
    pub may_repeat: bool,
}

/// As [`lower_branches`], with a self-edge check for the next batch stage.
/// On refusal keep the input and run the ordinary repeat pass.
pub fn lower_branches_before_repeat(
    code: &mut [u8],
    offsets: &mut [u32],
    scratch: &mut [u8],
) -> Option<BranchScan> {
    let mut edits = Edits::new(scratch, code.len())?;
    let branches = Branches::scan(code, offsets, &mut edits)?;
    let summary = if branches.count() == 0 {
        None
    } else {
        Some(Summary {
            probe_offset: branches.probe(),
            redirected: branches.count(),
            output_bytes: edits.apply(code, offsets, |bytes| branches.redirect(bytes))?,
            ..Summary::default()
        })
    };
    Some(BranchScan {
        summary,
        may_repeat: branches.may_repeat,
    })
}

/// Shorten MEM1 predicates without changing the guarded memory accesses.
///
/// This independent pass has the same buffer contract as [`lower`].
pub fn lower_guards(code: &mut [u8], offsets: &mut [u32], scratch: &mut [u8]) -> Option<Summary> {
    let mut edits = Edits::new(scratch, code.len())?;
    let guards = Guards::scan(code, offsets, &mut edits)?;
    Some(Summary {
        probe_offset: guards.probe(),
        guards: guards.count(),
        output_bytes: edits.apply(code, offsets, |bytes| guards.rewrite(bytes))?,
        ..Summary::default()
    })
}
