// SPDX-License-Identifier: GPL-2.0-or-later
//! Speculate on a read-only scalar prefix and publish final FPRs once.

use dolphin_web_compiler::CapacityError;
use powerpc_ir::{Register, ScalarKind, ScalarOp};
use region_optimizer::{ScalarPrefix, ScalarRange};

use crate::body::Body;
use crate::word_state::{EXCEPTIONS, MSR, PAD, load, swap_word};

type Result = core::result::Result<(), CapacityError>;

// Preserve local 65 even on frames that save the MSR. The caller adds
// six i32s (RAM, scratch, four addresses) and 33 f32s (FPRs and scratch).
pub(super) const RAM: u8 = 66;
const BITS: u8 = 67;
const BASE: u8 = 68;
pub(super) const FPR: u8 = 72;
const VALUE: u8 = 104;
pub(super) const FPSCR: u32 = 740;
const HID2: u32 = 4512;
const MEM1: i32 = 24 << 20;

/// Timing of the numerical refusal. Both layouts check addresses first.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ScalarChecks {
    /// Leave on the first unsupported numerical value.
    Early,
    /// Keep a sticky failure bit and branch once before publication.
    Combined,
}

/// Relative offsets in a scalar prefix, excluding local declarations.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct ScalarCode {
    /// Insert this many bytes before the original prefix.
    pub length: usize,
    /// First byte of a padded RAM base immediate, or zero for a run without loads.
    pub heap: usize,
    /// Point after all guards, immediately before the first state write.
    pub hot: usize,
}

/// Emit inside a verified FP entry, after the GPR cache prologue.
///
/// Require the pinned FPRF-off layout, standard MEM1 mapping and mode
/// guards. Locals 8..39 must hold the current address bases. Append the
/// unchanged, balanced original prefix followed by one end. The original
/// suffix still owns branches, cycles and exits. Discard partial output
/// on refusal. No original locals are changed on either path.
pub fn emit_scalar_prefix(
    plan: &ScalarPrefix<'_>,
    checks: ScalarChecks,
    scratch: &mut [u8],
) -> Option<ScalarCode> {
    let mut body = Body::new(scratch);
    body.bytes(&[2, 0x40, 2, 0x40]).ok()?; // block $done, block $slow
    mode(&mut body).ok()?;
    let heap = addresses(&mut body, plan.ranges(), u32::MAX).ok()?;
    if checks == ScalarChecks::Combined {
        // Accesses are now restricted to side-effect-free RAM and all
        // remaining arithmetic is nontrapping. No value escapes on error.
        body.constant(0).ok()?;
    }
    for &word in plan.words() {
        operation(&mut body, plan, ScalarOp::decode(word)?, checks).ok()?;
    }
    if checks == ScalarChecks::Combined {
        body.bytes(&[0x0d, 0]).ok()?;
    }
    let hot = body.len();
    publish(&mut body, plan).ok()?;
    body.bytes(&[0x0c, 1, 0x0b]).ok()?; // br $done, end $slow
    Some(ScalarCode {
        length: body.len(),
        heap,
        hot,
    })
}

pub(super) fn mode(body: &mut Body<'_>) -> Result {
    // Keep the enclosing region's XER, translation and entry checks.
    // Require FP, IR, DR, big endian, masked exceptions and nearest rounding.
    // The accepted result range works for either value of NI.
    load(body, MSR)?;
    body.bytes(&[0x22, BITS])?;
    body.constant(0x2031)?;
    body.bytes(&[0x71])?;
    body.constant(0x2030)?;
    body.bytes(&[0x47, 0x0d, 0])?;
    load(body, HID2)?;
    body.bytes(&[0x41, 0, 0x4e, 0x0d, 0])?; // signed >= 0 means LSQE off
    // With either FE bit set, the linked continuation core also requires
    // FEX and every exception enable to be clear. Require RN=0 either way.
    load(body, FPSCR)?;
    body.constant(0x4000_00f8 | 3)?;
    body.bytes(&[0x41, 3, 0x20, BITS])?;
    body.constant((1 << 11) | (1 << 8))?;
    body.bytes(&[0x71, 0x1b, 0x71, 0x0d, 0])?; // select mask, and, br_if
    load(body, EXCEPTIONS)?;
    body.bytes(&[0x0d, 0])
}

pub(super) fn addresses(
    body: &mut Body<'_>,
    ranges: &[ScalarRange],
    loaded: u32,
) -> core::result::Result<usize, CapacityError> {
    if ranges.is_empty() {
        return Ok(0);
    }
    body.bytes(&[0x41])?;
    let heap = body.len();
    body.bytes(PAD)?;
    body.bytes(&[0x21, RAM])?;
    for (i, range) in ranges.iter().enumerate() {
        let address = BASE + i as u8;
        // Only the cached alias. Unsigned comparison covers both ends of
        // the interval after wrapping guest addition at its lowest word.
        let base = range.base.index();
        if loaded & (1 << base) != 0 {
            body.bytes(&[0x20, 8 + base])?;
        } else {
            load(body, 20 + 4 * u32::from(base))?;
        }
        body.constant(i32::MIN.wrapping_add(i32::from(range.low)))?;
        body.bytes(&[0x6a, 0x22, address])?;
        let span = i32::from(range.high) - i32::from(range.low);
        body.constant(MEM1 - 4 - span)?;
        body.bytes(&[0x4b, 0x20, address, 0x41, 3, 0x71, 0x72, 0x0d, 0])?;
        body.bytes(&[0x20, RAM, 0x20, address, 0x6a, 0x21, address])?;
    }
    Ok(heap)
}

pub(super) fn load_single(
    body: &mut Body<'_>,
    ranges: &[ScalarRange],
    base: Register,
    displacement: i16,
) -> Result {
    let (index, range) = ranges
        .iter()
        .enumerate()
        .find(|(_, range)| range.base == base)
        .ok_or(CapacityError::Workspace)?;
    let offset = i32::from(displacement) - i32::from(range.low);
    body.bytes(&[0x20, BASE + index as u8])?;
    body.load_word(offset as u32)?;
    swap_word(body, BITS)?;
    body.bytes(&[0xbe]) // f32.reinterpret_i32
}

fn operation(
    body: &mut Body<'_>,
    plan: &ScalarPrefix<'_>,
    op: ScalarOp,
    checks: ScalarChecks,
) -> Result {
    let mut factors = None;
    match op {
        ScalarOp::Load {
            base, displacement, ..
        } => {
            load_single(body, plan.ranges(), base, displacement)?;
        }
        ScalarOp::Arithmetic { a, b, c, kind, .. } => {
            // Every input is a checked zero or normal single. Force25Bit
            // on C is an identity. All operations round once to binary32.
            let (right, opcode) = match (kind, b, c) {
                (ScalarKind::Add, Some(b), None) => (b, 0x92),
                (ScalarKind::Subtract, Some(b), None) => (b, 0x93),
                (ScalarKind::Multiply, None, Some(c)) => {
                    factors = Some((a, c));
                    (c, 0x94)
                }
                _ => return Err(CapacityError::Workspace),
            };
            body.bytes(&[0x20, FPR + a, 0x20, FPR + right, opcode])?;
        }
        ScalarOp::Store { .. } => return Err(CapacityError::Workspace),
    }
    checked_value(body, factors, checks)?;
    let target = op.output().ok_or(CapacityError::Workspace)?;
    body.bytes(&[0x20, VALUE, 0x21, FPR + target])
}

fn checked_value(body: &mut Body<'_>, factors: Option<(u8, u8)>, checks: ScalarChecks) -> Result {
    // One unsigned range test rejects infinities, NaNs and subnormals.
    // For multiplication also reject the smallest normal. An exact value
    // just below it could round up after Dolphin's NI pre-rounding test.
    let minimum = 0x0080_0000 + i32::from(factors.is_some());
    body.bytes(&[0x22, VALUE, 0x8b, 0xbc, 0x22, BITS])?; // tee, abs, reinterpret, tee
    body.constant(minimum)?;
    body.bytes(&[0x6b])?;
    body.constant(0x7f7f_ffff - minimum)?;
    body.bytes(&[0x4b])?; // outside the accepted normal range
    if checks == ScalarChecks::Early {
        body.bytes(&[4, 0x40])?;
    }
    if let Some((a, c)) = factors {
        // A zero factor gives exact signed zero. Refuse a product rounded
        // down to zero from two nonzero inputs, including D == A or C.
        for factor in [a, c] {
            body.bytes(&[0x20, FPR + factor, 0x8b, 0xbc, 0x45])?;
        }
        body.bytes(&[0x72, 0x45])?; // neither operand is zero
    } else {
        // Finite single sums and differences are multiples of 2^-149.
        // A zero result is exact, including cancellation and negative zero.
        body.bytes(&[0x20, BITS])?;
        if checks == ScalarChecks::Combined {
            body.bytes(&[0x45, 0x45])?; // convert nonzero bits to one
        }
    }
    match checks {
        ScalarChecks::Early => body.bytes(&[0x0d, 1, 0x0b]),
        ScalarChecks::Combined => body.bytes(&[0x71, 0x72]), // old | (outside & nonzero)
    }
}

fn publish(body: &mut Body<'_>, plan: &ScalarPrefix<'_>) -> Result {
    let mut outputs = plan.span().outputs;
    while outputs != 0 {
        let reg = outputs.trailing_zeros();
        outputs &= outputs - 1;
        for lane in [0, 8] {
            body.bytes(&[0x20, 0, 0x20, FPR + reg as u8, 0xbb])?; // f64.promote_f32
            body.memory(0x39, 3, 160 + reg * 16 + lane)?;
        }
    }
    if plan.span().flag_writes != 0 {
        // Of the accepted instructions, only fmuls modifies FI/FR.
        // Even an overwritten product clears both bits.
        body.bytes(&[0x20, 0])?;
        load(body, FPSCR)?;
        body.constant(!0x0006_0000)?;
        body.bytes(&[0x71])?;
        body.memory(0x36, 2, FPSCR)?;
    }
    Ok(())
}
