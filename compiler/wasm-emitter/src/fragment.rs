// SPDX-License-Identifier: GPL-2.0-or-later
//! Encode one unassembled, two-entry Dolphin region for the CPU oracle.

use dolphin_web_compiler::CapacityError;
use powerpc_ir::{AddImmediate, Address, Condition, Register, Second};
use region_optimizer::Plan;

use crate::body::Body;

#[cfg(test)]
#[path = "fragment_tests.rs"]
mod tests;

// Byte offsets from PowerPCState for the pinned wasm32 layout. The
// adapter checks the layout and execution mode before accepting a job.
const PC: u32 = 0;
const NPC: u32 = 4;
const GPR: u32 = 20;
pub(crate) const CR: u32 = 672;
const DOWNCOUNT: u32 = 752;
const XER_SO_OV: u32 = 757;

/// Location of one complete body and its two unpatched tail calls.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Fragment {
    /// Body bytes in scratch, beginning with the local declarations.
    pub length: usize,
    /// First byte of the five-byte dispatch index for A's taken branch.
    pub dispatch: usize,
    /// First byte of the five-byte jump index for B's external target.
    pub jump: usize,
}

/// Emit a `(param i32 state) (result i32)` function body for two adds.
///
/// The caller must bind the dispatch relocation and the jump relocation
/// to the region's exit using Dolphin's assembler. Status 1 refuses entry.
/// Status 0 returns to the CPU on budget expiry. A transfer with remaining
/// cycles propagates the destination's status through a tail call.
///
/// Returns `None` for a load or insufficient space. Discard scratch on
/// failure. The body contains neither a module header nor a length prefix.
pub fn emit_fragment(plan: Plan, scratch: &mut [u8]) -> Option<Fragment> {
    let Second::AddImmediate(second) = plan.region().second() else {
        return None;
    };
    program(&mut Body::new(scratch), plan, second).ok()
}

type Result<T = ()> = core::result::Result<T, CapacityError>;

fn program(body: &mut Body<'_>, plan: Plan, second: AddImmediate) -> Result<Fragment> {
    let region = plan.region();
    let first = region.first();
    let edge = plan.fallthrough();

    // Local 0 is the state pointer. Local 1 holds the entry PC until A
    // replaces it with its result. Local 2 holds the signed cycle budget.
    body.bytes(&[1, 2, 0x7f])?;
    body.bytes(&[0x20, 0])?;
    body.memory(0x2d, 0, XER_SO_OV)?; // i32.load8_u
    body.constant(2)?;
    body.bytes(&[0x71])?; // i32.and
    refuse_if(body)?;
    load(body, DOWNCOUNT)?;
    body.bytes(&[0x21, 2])?;

    // Keep the destination address under the if. Either predecessor
    // supplies exactly one i32 operand for B's add.
    body.bytes(&[0x20, 0])?;
    load(body, PC)?;
    body.bytes(&[0x22, 1])?; // local.tee 1
    body.constant(region.entry().get() as i32)?;
    body.bytes(&[0x46, 4, 0x7f])?; // i32.eq, if (result i32)

    operand(body, first.source)?;
    body.constant(i32::from(first.immediate))?;
    body.bytes(&[0x6a, 0x21, 1])?; // i32.add, local.set 1
    charge(body)?;
    if edge.delayed.is_none() {
        commit_first(body, first.destination)?;
    }

    condition(body, region.condition())?;
    body.bytes(&[4, 0x40])?; // if taken
    if let Some(reg) = edge.delayed {
        commit_first(body, reg)?;
    }
    let dispatch = transfer(body, region.taken())?;
    body.bytes(&[0x0b])?;

    exhausted(body)?;
    body.bytes(&[4, 0x40])?; // if the slice ends before B
    if let Some(reg) = edge.delayed {
        commit_first(body, reg)?;
    }
    publish(body, region.fallthrough())?;
    body.bytes(&[0x41, 0, 0x0f, 0x0b])?; // return 0, end
    if edge.forward {
        body.bytes(&[0x20, 1])?;
    } else {
        operand(body, second.source)?;
    }

    body.bytes(&[5, 0x20, 1])?; // else, local.get entry PC
    body.constant(region.fallthrough().get() as i32)?;
    body.bytes(&[0x47])?; // i32.ne
    refuse_if(body)?;
    operand(body, second.source)?;
    body.bytes(&[0x0b])?;

    body.constant(i32::from(second.immediate))?;
    body.bytes(&[0x6a])?; // i32.add
    body.memory(0x36, 2, slot(second.destination))?;
    charge(body)?;
    let jump = transfer(body, region.exit())?;
    body.bytes(&[0x0b])?;
    Ok(Fragment {
        length: body.len(),
        dispatch,
        jump,
    })
}

pub(crate) fn slot(reg: Register) -> u32 {
    GPR + 4 * u32::from(reg.index())
}

fn load(body: &mut Body<'_>, offset: u32) -> Result {
    body.bytes(&[0x20, 0])?;
    body.load_word(offset)
}

fn operand(body: &mut Body<'_>, source: Option<Register>) -> Result {
    match source {
        Some(reg) => load(body, slot(reg)),
        None => body.constant(0),
    }
}

fn commit_first(body: &mut Body<'_>, reg: Register) -> Result {
    body.bytes(&[0x20, 0, 0x20, 1])?;
    body.memory(0x36, 2, slot(reg)) // i32.store
}

fn refuse_if(body: &mut Body<'_>) -> Result {
    body.bytes(&[4, 0x40, 0x41, 1, 0x0f, 0x0b]) // if, return 1, end
}

// Dolphin keeps each CR field as one lazy 64-bit comparison. In
// particular, the GT predicate uses both halves, while EQ uses only
// the low word. Both if and select take any nonzero mask as true.
pub(crate) fn condition(body: &mut Body<'_>, test: Condition) -> Result {
    let bit = test.mask.leading_zeros();
    let offset = CR + 8 * (bit / 4);
    let kind = bit % 4;
    match kind {
        0 | 3 => {
            load(body, offset + 4)?;
            body.constant(if kind == 0 { 1 << 30 } else { 1 << 27 })?; // LT or SO
            body.bytes(&[0x71])?;
        }
        1 => {
            body.bytes(&[0x20, 0])?;
            body.memory(0x29, 3, offset)?; // i64.load
            body.bytes(&[0x42, 0, 0x55])?; // i64.const 0, i64.gt_s
        }
        _ => {
            load(body, offset)?;
            body.bytes(&[0x45])?; // i32.eqz
        }
    }
    if !test.set {
        body.bytes(&[0x45])?;
    }
    Ok(())
}

fn charge(body: &mut Body<'_>) -> Result {
    // Each add and branch costs one cycle. Wasm subtraction wraps.
    body.bytes(&[0x20, 2, 0x41, 2, 0x6b, 0x21, 2])
}

fn exhausted(body: &mut Body<'_>) -> Result {
    body.bytes(&[0x20, 2, 0x41, 0, 0x4c]) // downcount <= 0, signed
}

fn publish(body: &mut Body<'_>, target: Address) -> Result {
    for offset in [PC, NPC] {
        body.bytes(&[0x20, 0])?;
        body.constant(target.get() as i32)?;
        body.memory(0x36, 2, offset)?;
    }
    body.bytes(&[0x20, 0, 0x20, 2])?;
    body.memory(0x36, 2, DOWNCOUNT)
}

fn transfer(body: &mut Body<'_>, target: Address) -> Result<usize> {
    publish(body, target)?;
    exhausted(body)?;
    body.bytes(&[4, 0x40, 0x41, 0, 0x0f, 0x0b])?; // if, return 0, end
    body.bytes(&[0x20, 0, 0x12])?; // local.get state, return_call
    let at = body.len();
    body.bytes(&[0x80, 0x80, 0x80, 0x80, 0])?;
    Ok(at)
}
