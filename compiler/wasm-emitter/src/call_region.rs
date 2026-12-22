// SPDX-License-Identifier: GPL-2.0-or-later
//! Guarded indirect call shared by a public entry and an inlined parent path.
//!
//! Before the commit point, compute in locals and read only validated MEM1.
//! After it, no operation can fault or require the original caller. The
//! initial budget covers every path up to the start of the continuation.

use core::ops::Range;

use dolphin_web_compiler::CapacityError;
use powerpc_ir::{
    AddImmediate, CallOp, CallRegion, CheckedRestore, Continuation, Register, WordReturn,
};

use crate::body::Body;
use crate::fragment::slot;
use crate::word_state::{
    CALL_DEPTH, DOWNCOUNT, LR, NPC, PAD, PC, guards, lazy_cr, load, swap_word,
};

#[path = "parent_region.rs"]
mod parent;
pub use parent::{ParentRegionCode, ParentSite, emit_parent_frame, emit_parent_region};

#[cfg(test)]
#[path = "call_region_tests.rs"]
mod tests;

type Result<T = ()> = core::result::Result<T, CapacityError>;

const CTR: u32 = LR + 4;
const MEM1: u32 = 24 << 20;

// Local zero is always the state pointer. Both layouts reserve a stable
// slot for each GPR across branches and end with a single i64 difference.
const I32_LOCALS: u8 = 14 + 32;

#[derive(Clone, Copy)]
struct Locals {
    budget: u8,
    ram: u8,
    link: u8,
    count: u8,
    address: u8,
    raw: u8,
    store_offset: u8,
    store_value: u8,
    first: u8,
    second: u8,
    restore: u8,
    next: u8,
    gpr: u8,
    diff: u8,
}

impl Locals {
    const fn new(start: u8) -> Self {
        Self {
            budget: start,
            ram: start + 1,
            link: start + 2,
            count: start + 3,
            address: start + 4,
            raw: start + 5,
            store_offset: start + 6, // two pending stores
            store_value: start + 8,
            first: start + 10,
            second: start + 11,
            restore: start + 12,
            next: start + 13,
            gpr: start + 14,
            diff: start + I32_LOCALS,
        }
    }
}

const PUBLIC: Locals = Locals::new(1);
const INLINE: Locals = Locals::new(65);
const _: () = assert!(INLINE.diff < 128); // one-byte local indices

/// State publication and address checks at internal guest boundaries.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum CallMode {
    /// Publish registers and control state at every exit.
    Materialize,
    /// Carry live values across internal exits, publishing once on return.
    Carry,
    /// Carry values and reuse a statically proven store address on restore.
    Reuse,
}

/// Body-relative relocation and optional instrumentation positions.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct CallRegionCode {
    /// Number of bytes in the output.
    pub length: usize,
    /// First byte of the padded RAM base immediate.
    pub heap: usize,
    /// First byte of the padded private caller index.
    pub delegate: usize,
    /// First byte of the padded module dispatcher index.
    pub dispatch: usize,
    /// Commit point after all refusals.
    pub hot: usize,
    /// Optional second leaf block.
    pub second: usize,
    /// Caller continuation after either leaf return.
    pub continuation: usize,
    /// Original caller invoked with unmodified input state.
    pub fallback: usize,
}

/// Emit a public Wasm function with signature `(state: i32) -> i32`.
/// Both owners must share the same invalidation and dispatch lifetime.
/// The host checks cycle metadata, state layout and standard MEM1 mapping.
///
/// Returns `None` on overlapping code, invalid addresses, insufficient
/// space or a missing address proof in [`CallMode::Reuse`]. Discard
/// partial output if emission fails.
pub fn emit_call_region(
    path: &CallRegion,
    caller_pc: u32,
    callee_pc: u32,
    mode: CallMode,
    scratch: &mut [u8],
) -> Option<CallRegionCode> {
    let code = code_ranges(path, caller_pc, callee_pc)?;
    let reuse = if mode == CallMode::Reuse {
        Some(path.checked_restore()?)
    } else {
        None
    };
    let mut body = Body::new(scratch);
    body.bytes(&[2, I32_LOCALS, 0x7f, 1, 0x7e]).ok()?;
    let sites = execute(
        &mut body,
        path,
        caller_pc,
        callee_pc,
        &code,
        Entry::Function { mode, reuse },
    )
    .ok()?;
    finish_function(&mut body, sites).ok()
}

fn code_ranges(path: &CallRegion, caller_pc: u32, callee_pc: u32) -> Option<[Range<u32>; 2]> {
    let caller = code_range(caller_pc, (path.prefix().len() as u32 + 5) * 4)?;
    let callee = code_range(callee_pc, 24)?;
    if caller.start < callee.end && callee.start < caller.end {
        return None;
    }
    Some([caller, callee])
}

fn code_range(pc: u32, length: u32) -> Option<Range<u32>> {
    let start = (pc ^ 0x8000_0000) & 0xbfff_ffff;
    let end = start.checked_add(length)?;
    (start & 3 == 0 && length != 0 && length & 3 == 0 && end <= MEM1).then_some(start..end)
}

// Only an embedded call can hand PC, NPC and the budget to another frame.
#[derive(Clone, Copy, Eq, PartialEq)]
enum FramePublication {
    Immediate,
    ParentExit,
}

#[derive(Clone, Copy)]
enum Entry {
    Function {
        mode: CallMode,
        reuse: Option<CheckedRestore>,
    },
    Parent(FramePublication),
}

struct Sites {
    heap: usize,
    hot: usize,
    second: usize,
    continuation: usize,
}

// Both entry points share every guard and guest instruction. The public
// function loads PC and budget from state. The parent has already charged
// its own block and holds the current values in its region frame.
fn execute(
    body: &mut Body<'_>,
    path: &CallRegion,
    caller_pc: u32,
    callee_pc: u32,
    code: &[Range<u32>],
    entry: Entry,
) -> Result<Sites> {
    let (locals, mode, reuse, frame) = match entry {
        Entry::Function { mode, reuse } => (PUBLIC, mode, reuse, FramePublication::Immediate),
        Entry::Parent(frame) => (INLINE, CallMode::Carry, None, frame),
    };
    // mtctr and mtlr each cost two cycles. All other admitted words cost one.
    let split = path.prefix().len() as u8 + 1;
    let caller_cycles = split + 1;
    let resume = caller_pc + 4 * u32::from(split);
    body.bytes(&[2, 0x40])?; // block $refuse
    guards(body)?;
    match entry {
        Entry::Function { .. } => load(body, PC)?,
        Entry::Parent(_) => body.bytes(&[0x20, 56])?,
    }
    body.constant(caller_pc as i32)?;
    body.bytes(&[0x47, 0x0d, 0])?;
    load(body, CALL_DEPTH)?;
    body.bytes(&[0x0d, 0])?;
    match entry {
        Entry::Function { .. } => load(body, DOWNCOUNT)?,
        Entry::Parent(_) => body.bytes(&[0x20, 58])?,
    }
    body.bytes(&[0x22, locals.budget, 0x41, caller_cycles + 6, 0x4c, 0x0d, 0])?;
    body.bytes(&[0x41])?;
    let heap = body.len();
    body.bytes(PAD)?;
    body.bytes(&[0x21, locals.ram])?;

    let mut live = Live {
        locals,
        frame,
        dirty: [None; 32],
    };
    let (restore_offset, span) = reuse.map_or((locals.restore, 0), |proof| {
        (locals.store_offset + proof.store, proof.span)
    });
    let stores = prepare_caller(body, &mut live, path.prefix(), code, span)?;
    body.bytes(&[0x20, locals.count, 0x41, 0x7c, 0x71])?; // CTR & ~3
    body.constant(callee_pc as i32)?;
    body.bytes(&[0x47, 0x0d, 0])?;
    let [a, b] = path.leaf().loads();
    for (word, local) in [(a, locals.first), (b, locals.second)] {
        live.address(body, word.source, word.displacement, local, None)?;
    }
    if reuse.is_none() {
        let word = path.continuation().load;
        live.address(body, word.source, word.displacement, locals.restore, None)?;
    }

    let hot = body.len();
    // These stores may overlap one another and any later leaf or restore
    // load. Preserve guest ordering even for a saved LR read back at once.
    for i in 0..stores {
        pointer(body, locals, locals.store_offset + i)?;
        body.bytes(&[0x20, locals.store_value + i])?;
        swap_word(body, locals.raw)?;
        body.memory(0x36, 2, 0)?;
    }
    body.constant(resume as i32)?;
    body.bytes(&[0x21, locals.link])?;
    charge(body, locals, caller_cycles)?;
    if mode == CallMode::Materialize {
        body.constant(callee_pc as i32)?;
        body.bytes(&[0x21, locals.next])?;
        live.publish(body)?;
    }
    let second = leaf(body, &mut live, path.leaf(), callee_pc, mode)?;
    let continuation = body.len();
    restore(body, &mut live, path.continuation(), restore_offset)?;
    charge(body, locals, 5)?;
    body.bytes(&[0x20, locals.link, 0x41, 0x7c, 0x71, 0x21, locals.next])?;
    live.publish(body)?;
    Ok(Sites {
        heap,
        hot,
        second,
        continuation,
    })
}

fn finish_function(body: &mut Body<'_>, sites: Sites) -> Result<CallRegionCode> {
    body.bytes(&[
        0x20,
        PUBLIC.budget,
        0x41,
        0,
        0x4c,
        4,
        0x40,
        0x41,
        0,
        0x0f,
        0x0b,
    ])?;
    // Positive budgets always re-enter the group's public dispatch map,
    // including returns to this caller, its continuation or either leaf PC.
    let dispatch = tail_call(body)?;
    body.bytes(&[0x0b])?; // end $refuse
    let fallback = body.len();
    let delegate = tail_call(body)?;
    body.bytes(&[0x0b])?;
    Ok(CallRegionCode {
        length: body.len(),
        heap: sites.heap,
        delegate,
        dispatch,
        hot: sites.hot,
        second: sites.second,
        continuation: sites.continuation,
        fallback,
    })
}

fn tail_call(body: &mut Body<'_>) -> Result<usize> {
    body.bytes(&[0x20, 0, 0x12])?;
    let index = body.len();
    body.bytes(PAD)?;
    Ok(index)
}

fn charge(body: &mut Body<'_>, locals: Locals, cycles: u8) -> Result {
    body.bytes(&[0x20, locals.budget, 0x41, cycles, 0x6b, 0x21, locals.budget])
}

fn pointer(body: &mut Body<'_>, locals: Locals, offset: u8) -> Result {
    body.bytes(&[0x20, locals.ram, 0x20, offset, 0x6a])
}

fn prepare_caller(
    body: &mut Body<'_>,
    live: &mut Live,
    prefix: &[CallOp],
    code: &[Range<u32>],
    span: u16,
) -> Result<u8> {
    let locals = live.locals;
    let mut pending = 0;
    for &op in prefix {
        match op {
            CallOp::Load(word) => {
                live.address(body, word.source, word.displacement, locals.address, None)?;
                // All words are aligned and physical offsets already fold
                // both aliases. Refuse a read requiring store forwarding.
                for i in 0..pending {
                    body.bytes(&[
                        0x20,
                        locals.address,
                        0x20,
                        locals.store_offset + i,
                        0x46,
                        0x0d,
                        0,
                    ])?;
                }
                live.read(body, locals.address, word.destination)?;
            }
            CallOp::Store {
                source,
                base,
                displacement,
                update,
            } => {
                let local = locals.store_offset + pending;
                if pending == 1 && span != 0 {
                    // The first check covered both aligned cached words.
                    // Keep both code checks and every pending-load conflict.
                    body.bytes(&[0x20, locals.store_offset])?;
                    body.constant(i32::from(span))?;
                    body.bytes(&[0x6a, 0x21, local])?;
                } else {
                    live.address(body, base, displacement, local, Some(span))?;
                }
                for range in code {
                    body.bytes(&[0x20, local])?;
                    body.constant(range.start as i32)?;
                    body.bytes(&[0x6b])?;
                    body.constant((range.end - range.start) as i32)?;
                    body.bytes(&[0x49, 0x0d, 0])?; // (offset - start) < length
                }
                live.get(body, source)?;
                body.bytes(&[0x21, locals.store_value + pending])?;
                pending += 1;
                if let (true, Some(reg)) = (update, base) {
                    // stwu r1,...(r1) stores the old value, then updates r1.
                    body.bytes(&[0x20, local])?;
                    body.constant(i32::MIN)?;
                    body.bytes(&[0x73])?;
                    live.set(body, reg)?;
                }
            }
            CallOp::ReadLink(reg) => {
                load(body, LR)?;
                live.set(body, reg)?;
            }
            CallOp::WriteCount(reg) => {
                live.get(body, reg)?;
                body.bytes(&[0x21, locals.count])?;
            }
            CallOp::Or {
                operands: [a, b],
                destination,
            } => {
                live.get(body, a)?;
                if a != b {
                    live.get(body, b)?;
                    body.bytes(&[0x72])?;
                }
                live.set(body, destination)?;
            }
        }
    }
    Ok(pending)
}

fn leaf(
    body: &mut Body<'_>,
    live: &mut Live,
    path: WordReturn,
    pc: u32,
    mode: CallMode,
) -> Result<usize> {
    let locals = live.locals;
    let [a, b] = path.loads();
    live.read(body, locals.first, a.destination)?;
    live.read(body, locals.second, b.destination)?;
    body.bytes(&[0x20, 0])?;
    for op in path.operands() {
        live.get(body, op)?;
        body.bytes(&[0xad])?;
    }
    lazy_cr(body, locals.diff, path.field())?;
    charge(body, locals, 4)?;
    let add = path.add();
    if mode == CallMode::Materialize {
        body.bytes(&[0x20, locals.link])?;
        body.constant((pc + 16) as i32)?;
        taken(body, locals, path)?;
        body.bytes(&[0x1b, 0x21, locals.next])?; // select LR or second entry
        live.publish(body)?;
    } else if !live.contains(add.destination) {
        // At the join, the skipped path needs the old destination.
        live.get(body, add.destination)?;
        live.set(body, add.destination)?;
    }
    taken(body, locals, path)?;
    body.bytes(&[0x45, 4, 0x40])?; // if the leaf didn't return
    let second = body.len();
    live.add(body, add)?;
    charge(body, locals, 2)?;
    if mode == CallMode::Materialize {
        body.bytes(&[0x20, locals.link, 0x21, locals.next])?;
        live.publish(body)?;
    }
    body.bytes(&[0x0b])?;
    Ok(second)
}

fn taken(body: &mut Body<'_>, locals: Locals, path: WordReturn) -> Result {
    body.bytes(&[0x20, locals.diff, 0x50])?;
    if !path.return_on_equal() {
        body.bytes(&[0x45])?;
    }
    Ok(())
}

fn restore(body: &mut Body<'_>, live: &mut Live, path: Continuation, offset: u8) -> Result {
    let locals = live.locals;
    live.read(body, offset, path.load.destination)?;
    if path.add_first {
        live.add(body, path.add)?;
    }
    live.get(body, path.link)?;
    body.bytes(&[0x21, locals.link])?;
    if !path.add_first {
        live.add(body, path.add)?;
    }
    Ok(())
}

// A present register has its current value in the corresponding Wasm
// local. Publication empties this map, forcing later GPR reads from state.
struct Live {
    locals: Locals,
    frame: FramePublication,
    dirty: [Option<Register>; 32],
}

impl Live {
    fn contains(&self, reg: Register) -> bool {
        self.dirty[usize::from(reg.index())].is_some()
    }

    fn get(&self, body: &mut Body<'_>, reg: Register) -> Result {
        if self.contains(reg) {
            body.bytes(&[0x20, self.locals.gpr + reg.index()])
        } else {
            load(body, slot(reg))
        }
    }

    fn set(&mut self, body: &mut Body<'_>, reg: Register) -> Result {
        self.dirty[usize::from(reg.index())] = Some(reg);
        body.bytes(&[0x21, self.locals.gpr + reg.index()])
    }

    fn sum(&self, body: &mut Body<'_>, base: Option<Register>, value: i32) -> Result {
        if let Some(base) = base {
            self.get(body, base)?;
            if value != 0 {
                body.constant(value)?;
                body.bytes(&[0x6a])?;
            }
            Ok(())
        } else {
            body.constant(value)
        }
    }

    fn add(&mut self, body: &mut Body<'_>, add: AddImmediate) -> Result {
        self.sum(body, add.source, i32::from(add.immediate))?;
        self.set(body, add.destination)
    }

    fn address(
        &self,
        body: &mut Body<'_>,
        base: Option<Register>,
        displacement: i16,
        local: u8,
        store_span: Option<u16>,
    ) -> Result {
        // Flip the sign bit by adding 2^31 modulo 2^32. Only reads may
        // use the uncached alias. Rotate low bits to the top to reject
        // unaligned words and out-of-range offsets with one comparison.
        self.sum(body, base, i32::from(displacement) ^ i32::MIN)?;
        if store_span.is_none() {
            body.constant(0xbfff_ffff_u32 as i32)?;
            body.bytes(&[0x71])?;
        }
        body.bytes(&[0x22, local, 0x41, 2, 0x78])?;
        // A nonzero span is a positive multiple of four. The low word
        // must leave room for the high word in the same cached mapping.
        let limit = MEM1 - u32::from(store_span.unwrap_or(0));
        body.constant((limit / 4) as i32)?;
        body.bytes(&[0x4f, 0x0d, 0]) // i32.ge_u, br_if $refuse
    }

    fn read(&mut self, body: &mut Body<'_>, offset: u8, destination: Register) -> Result {
        let locals = self.locals;
        pointer(body, locals, offset)?;
        body.load_word(0)?;
        swap_word(body, locals.raw)?;
        self.set(body, destination)
    }

    fn publish(&mut self, body: &mut Body<'_>) -> Result {
        let locals = self.locals;
        for reg in self.dirty.iter_mut().filter_map(Option::take) {
            body.bytes(&[0x20, 0, 0x20, locals.gpr + reg.index()])?;
            body.memory(0x36, 2, slot(reg))?;
        }
        for (offset, local) in [
            (PC, locals.next),
            (NPC, locals.next),
            (LR, locals.link),
            (CTR, locals.count),
            (DOWNCOUNT, locals.budget),
        ] {
            // The parent's frame owns only these three fields. Keep the
            // LR and CTR stores even when the return PC matches.
            if self.frame == FramePublication::ParentExit && matches!(offset, PC | NPC | DOWNCOUNT)
            {
                continue;
            }
            body.bytes(&[0x20, 0, 0x20, local])?;
            body.memory(0x36, 2, offset)?;
        }
        Ok(())
    }
}
