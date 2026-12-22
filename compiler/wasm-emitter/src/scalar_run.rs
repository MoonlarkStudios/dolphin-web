// SPDX-License-Identifier: GPL-2.0-or-later
//! Speculative read-only scalar arithmetic with guarded incoming FPRs.

use dolphin_web_compiler::CapacityError;
use powerpc_ir::{ScalarKind, ScalarOp};
use region_optimizer::ScalarRun;

use crate::body::Body;
use crate::scalar_prefix::{FPR, FPSCR, RAM, ScalarCode, addresses, load_single, mode};
use crate::word_state::load;

#[cfg(test)]
#[path = "scalar_run_tests.rs"]
mod tests;

type Result = core::result::Result<(), CapacityError>;

const FPR_STATE: u32 = 160;
const RAW: u8 = FPR + 32;
// Once all addresses have been formed, the RAM local is available even
// if a load follows the final instruction that writes FI.
const FI: u8 = RAM;
const MINIMUM: u64 = (f32::MIN_POSITIVE as f64).to_bits();
const MAXIMUM: u64 = (f32::MAX as f64).to_bits();
// Midpoint between the largest finite single and 2^128.
const OVERFLOW: u64 = 0x47ef_ffff_f000_0000;

/// Emit a speculative run inside one verified FPRF-off entry.
///
/// Require the pinned mode and MEM1 contracts of [`crate::emit_scalar_prefix`].
/// Each bit of `loaded` selects the live GPR local at 8 + index. All other
/// address bases and every input FPR must be current in PowerPCState.
/// The continuation must see final FPRs and FPSCR there. Supply six private
/// i32 locals at 66..72 and 33 f64 locals at 72..105.
///
/// Append the original balanced sequence followed by one end. It still owns
/// all refusals, including exceptional operations. The caller retains the
/// original cycles, exits and continuation. Discard partial code on refusal.
pub fn emit_scalar_run(
    plan: &ScalarRun<'_>,
    loaded: u32,
    scratch: &mut [u8],
) -> Option<ScalarCode> {
    let mut body = Body::new(scratch);
    body.bytes(&[2, 0x40, 2, 0x40]).ok()?; // block $done, block $slow
    mode(&mut body).ok()?;
    let heap = addresses(&mut body, plan.ranges(), loaded).ok()?;

    // Beyond this point only ordinary RAM reads and nontrapping arithmetic
    // remain. Accumulate numerical failures until the publication boundary.
    body.constant(0).ok()?;
    let mut inputs = plan.span().inputs;
    while inputs != 0 {
        let reg = inputs.trailing_zeros();
        inputs &= inputs - 1;
        body.bytes(&[0x20, 0]).ok()?;
        body.memory(0x2b, 3, FPR_STATE + 16 * reg).ok()?;
        check(&mut body, FPR + reg as u8, Precision::Promoted).ok()?;
    }
    let mut save_fi = false;
    for (index, &word) in plan.words().iter().enumerate() {
        let op = ScalarOp::decode(word)?;
        let dest = FPR + op.output()?;
        match op {
            ScalarOp::Load {
                base, displacement, ..
            } => {
                load_single(&mut body, plan.ranges(), base, displacement).ok()?;
                body.bytes(&[0xbb]).ok()?; // f64.promote_f32
                check(&mut body, dest, Precision::SingleRange).ok()?;
            }
            ScalarOp::Arithmetic { kind, .. } => {
                arithmetic(&mut body, op, dest).ok()?;
                if kind == ScalarKind::MultiplyAdd && plan.span().last_flag_write == Some(index) {
                    // Keep this result even if a later instruction overwrites D.
                    body.bytes(&[0x20, RAW, 0x20, dest, 0x62, 0x21, FI]).ok()?; // f64.ne
                    save_fi = true;
                }
            }
            ScalarOp::Store { .. } => return None,
        }
    }
    body.bytes(&[0x0d, 0]).ok()?;
    let hot = body.len();
    publish(&mut body, plan, save_fi).ok()?;
    body.bytes(&[0x0c, 1, 0x0b]).ok()?; // br $done, end $slow
    Some(ScalarCode {
        length: body.len(),
        heap,
        hot,
    })
}

enum Precision {
    Promoted,
    SingleRange,
}

// The stack holds the accumulated failure flag and the f64 to save.
// Check the unrounded result to preserve NI's pre-rounding underflow test.
fn check(body: &mut Body<'_>, local: u8, precision: Precision) -> Result {
    // x = bits << 1 drops the sign, including on negative zero.
    body.bytes(&[0x22, local, 0xbd, 0x42, 1, 0x86])?;
    positive_i64(body, MINIMUM << 1)?;
    body.bytes(&[0x7d])?; // wrapping subtraction
    match precision {
        Precision::Promoted => {
            // A promoted normal single has 29 trailing zero significand
            // bits. Rotate the low 30 bits of the shifted difference above
            // the bound. Any set bit, including unsigned wrap, then fails.
            body.bytes(&[0x42, 30, 0x8a])?;
            positive_i64(body, (MAXIMUM - MINIMUM) >> 29)?;
            body.bytes(&[0x56])?; // i64.gt_u
        }
        Precision::SingleRange => {
            positive_i64(body, (OVERFLOW - MINIMUM) << 1)?;
            body.bytes(&[0x5a])?; // i64.ge_u
        }
    }
    // Accept either sign of zero. bad |= outside && x != 0.
    body.bytes(&[0x20, local, 0xbd, 0x42, 1, 0x86, 0x50, 0x45, 0x71, 0x72])
}

fn positive_i64(body: &mut Body<'_>, mut value: u64) -> Result {
    body.bytes(&[0x42])?;
    while value >= 64 {
        body.bytes(&[value as u8 | 0x80])?;
        value >>= 7;
    }
    body.bytes(&[value as u8])
}

fn arithmetic(body: &mut Body<'_>, op: ScalarOp, dest: u8) -> Result {
    let ScalarOp::Arithmetic { a, b, c, kind, .. } = op else {
        return Err(CapacityError::Workspace);
    };
    // Checked inputs have at most 24 significant bits. Force25Bit(C) is
    // the identity and A*C is an exact double, including its zero sign.
    // Hence f64.mul followed by f64.add/sub rounds only the sum to f64.
    body.bytes(&[0x20, FPR + a])?;
    if let Some(c) = c {
        body.bytes(&[0x20, FPR + c, 0xa2])?;
    }
    if let Some(b) = b {
        let subtract = matches!(
            kind,
            ScalarKind::Subtract
                | ScalarKind::MultiplySubtract
                | ScalarKind::NegativeMultiplySubtract
        );
        body.bytes(&[0x20, FPR + b, if subtract { 0xa1 } else { 0xa0 }])?;
    }
    check(body, RAW, Precision::SingleRange)?;
    if op.is_fused() {
        // Dolphin corrects binary64 sums at single-precision midpoints.
        // Leave all ties to Dolphin, including those with zero residual.
        // (low_word << 3) == 0x80000000 tests bits 0..28 exactly.
        body.bytes(&[0x20, RAW, 0xbd, 0xa7, 0x41, 3, 0x74])?;
        body.constant(i32::MIN)?;
        body.bytes(&[0x46, 0x72])?;
    }
    body.bytes(&[0x20, RAW, 0xb6])?; // f32.demote_f64
    if matches!(
        kind,
        ScalarKind::NegativeMultiplyAdd | ScalarKind::NegativeMultiplySubtract
    ) {
        body.bytes(&[0x8c])?; // f32.neg after rounding, including zero
    }
    body.bytes(&[0xbb, 0x21, dest])
}

fn publish(body: &mut Body<'_>, plan: &ScalarRun<'_>, save_fi: bool) -> Result {
    let mut outputs = plan.span().outputs;
    while outputs != 0 {
        let reg = outputs.trailing_zeros();
        outputs &= outputs - 1;
        for lane in [0, 8] {
            body.bytes(&[0x20, 0, 0x20, FPR + reg as u8])?;
            body.memory(0x39, 3, FPR_STATE + reg * 16 + lane)?;
        }
    }
    // Only fmuls and fmadds modify these flags on a successful run.
    // Both clear FR. fmuls clears FI, fmadds compares raw and rounded.
    if plan.span().last_flag_write.is_some() {
        body.bytes(&[0x20, 0])?;
        load(body, FPSCR)?;
        body.constant(!0x0006_0000)?;
        body.bytes(&[0x71])?;
        if save_fi {
            body.bytes(&[0x20, FI, 0x41, 17, 0x74, 0x72])?;
        }
        body.memory(0x36, 2, FPSCR)?;
    }
    Ok(())
}
