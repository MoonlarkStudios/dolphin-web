// SPDX-License-Identifier: GPL-2.0-or-later
//! Integer expressions for the original Dolphin region frame.

use dolphin_web_compiler::CapacityError;
use powerpc_ir::{
    Condition, IntegerBlock, IntegerCompare, IntegerExit, IntegerKind, Operand, Register,
};

use crate::body::Body;
use crate::fragment::{CR, condition, slot};

mod path;
pub use path::{emit_expression_path, expression_overlap};

#[cfg(test)]
#[path = "expression_tests.rs"]
mod tests;

/// Emit a complete block between its dispatch label and the cycle charge.
///
/// The caller supplies the pinned region locals and entry guards. The
/// expression reads state through local 0, commits dirty GPRs and the
/// optional comparison field (using i64 scratch local 4), leaves NPC
/// in local 57 and preserves the operand stack. The shell still owns PC,
/// budget checks and transfers. No declarations or final end are emitted.
///
/// Returns the number of bytes written, or `None` if scratch is too small.
/// Discard any partial output on failure.
pub fn emit_expression(block: &IntegerBlock, scratch: &mut [u8]) -> Option<usize> {
    let mut body = Body::new(scratch);
    let mut ready = 0;
    let dirty = evaluate(&mut body, block, &mut ready).ok()?;
    flush(&mut body, dirty).ok()?;
    select_npc(&mut body, block).ok()?;
    Some(body.len())
}

fn local(reg: Register) -> u8 {
    8 + reg.index()
}

// Every dispatch entry starts with unknown locals. Cache the first read
// on the operand stack and in its GPR local, even for two equal inputs.
fn operand(body: &mut Body<'_>, value: Operand, ready: &mut u32) -> Result<(), CapacityError> {
    match value {
        Operand::Constant(value) => body.constant(value as i32),
        Operand::Register(reg) => {
            let bit = 1 << reg.index();
            if *ready & bit != 0 {
                return body.bytes(&[0x20, local(reg)]);
            }
            body.bytes(&[0x20, 0])?;
            body.load_word(slot(reg))?;
            *ready |= bit;
            body.bytes(&[0x22, local(reg)]) // local.tee
        }
    }
}

type Dirty = [Option<Register>; 32];

// Only inline execution can inherit ready locals. Return the registers
// assigned in this block independently of any inherited values.
fn evaluate(
    body: &mut Body<'_>,
    block: &IntegerBlock,
    ready: &mut u32,
) -> Result<Dirty, CapacityError> {
    let mut dirty = [None; 32];
    for op in block.operations() {
        // A destination can also be either source. Publish its new value
        // only after reading both operands in the IR's arithmetic order.
        operand(body, op.left, ready)?;
        operand(body, op.right, ready)?;
        match op.kind {
            IntegerKind::Add => body.bytes(&[0x6a])?,
            IntegerKind::Subtract => body.bytes(&[0x6b])?,
            IntegerKind::Or => body.bytes(&[0x72])?,
            IntegerKind::Xor => body.bytes(&[0x73])?,
            IntegerKind::RotateMask { mask } => {
                body.bytes(&[0x77])?; // i32.rotl
                body.constant(mask as i32)?;
                body.bytes(&[0x71])?; // i32.and
            }
        }
        let reg = op.destination;
        body.bytes(&[0x21, local(reg)])?;
        *ready |= 1 << reg.index();
        dirty[usize::from(reg.index())] = Some(reg);
    }

    if let Some(cmp) = block.comparison() {
        compare(body, cmp, ready)?;
    }
    Ok(dirty)
}

fn flush(body: &mut Body<'_>, dirty: Dirty) -> Result<(), CapacityError> {
    // The integer slice has no helpers or early exits. Only each
    // register's final value can be observed outside this expression.
    for reg in dirty.into_iter().flatten() {
        body.bytes(&[0x20, 0, 0x20, local(reg)])?;
        body.memory(0x36, 2, slot(reg))?;
    }
    Ok(())
}

fn select_npc(body: &mut Body<'_>, block: &IntegerBlock) -> Result<(), CapacityError> {
    match block.exit() {
        IntegerExit::Jump(pc) => body.constant(pc as i32)?,
        IntegerExit::Conditional {
            condition: test,
            taken,
            fallthrough,
        } => {
            body.constant(taken as i32)?;
            body.constant(fallthrough as i32)?;
            predicate(body, block.comparison(), test)?;
            body.bytes(&[0x1b])?; // select
        }
    }
    body.bytes(&[0x21, 57])
}

// Match Dolphin's lazy CR field. The difference of two sign-extended or
// two zero-extended words fits in i64. Save it before encoding the flags.
fn compare(body: &mut Body<'_>, cmp: IntegerCompare, ready: &mut u32) -> Result<(), CapacityError> {
    let extend = if cmp.signed { 0xac } else { 0xad };
    body.bytes(&[0x20, 0])?;
    operand(body, Operand::Register(cmp.left), ready)?;
    body.bytes(&[extend])?;
    operand(body, cmp.right, ready)?;
    body.bytes(&[extend, 0x7d, 0x22, 4])?; // extend, i64.sub, local.tee 4

    // A negative difference sets bit 59. Clear it because the region
    // guard requires XER.SO clear. For equality, set bit 63 so consumers
    // testing only the sign bit cannot mistake zero for GT.
    body.bytes(&[
        0x42, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x77, // i64.const !(1 << 59)
        0x83, 0x20, 4, 0x50, 0xad, // i64.and, local.get 4, i64.eqz, extend_u
        0x42, 63, 0x86, 0x84, // i64.const 63, i64.shl, i64.or
    ])?;
    body.memory(0x37, 3, CR + 8 * u32::from(cmp.field))
}

// A comparison immediately before bc can supply the branch predicate
// directly. A different field still contains its incoming value, even SO.
fn predicate(
    body: &mut Body<'_>,
    comparison: Option<IntegerCompare>,
    test: Condition,
) -> Result<(), CapacityError> {
    let bit = test.mask.leading_zeros();
    if comparison.is_none_or(|cmp| u32::from(cmp.field) != bit / 4) {
        return condition(body, test);
    }
    match bit % 4 {
        0 => body.bytes(&[0x20, 4, 0x42, 0, if test.set { 0x53 } else { 0x59 }]), // LT, GE
        1 => body.bytes(&[0x20, 4, 0x42, 0, if test.set { 0x55 } else { 0x57 }]), // GT, LE
        2 if test.set => body.bytes(&[0x20, 4, 0x50]),                            // EQ
        2 => body.bytes(&[0x20, 4, 0x50, 0x45]),                                  // NE
        _ => body.constant(i32::from(!test.set)),                                 // SO is clear
    }
}
