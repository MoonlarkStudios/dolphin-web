// SPDX-License-Identifier: GPL-2.0-or-later
//! Speculative paired arithmetic on the block's private FPR locals.

use dolphin_web_compiler::CapacityError;

use crate::body::Body;

#[cfg(test)]
#[path = "paired_math_tests.rs"]
mod tests;

const RAW: u8 = 59;
const MAGNITUDE: u8 = 60;
const TIED: u8 = 61;
const A_PRIME: u8 = 62;
const FPR_BASE: u8 = 66;

// Round-to-nearest overflows at the midpoint between f32::MAX and 2^128.
const OVERFLOW: u64 = 0x47ef_ffff_f000_0000;

/// Emit a checked ps_muls0/1 or ps_madds0/1 with FPRF disabled.
/// Inputs must be finite promoted singles and relaxed madd must be fused.
/// The enclosing block selects the FP helper on a branch, before this
/// instruction changes the destination or has guest effects.
pub(crate) fn arithmetic(body: &mut Body<'_>, word: u32) -> Result<(), CapacityError> {
    let fpr = |shift: u32| FPR_BASE + ((word >> shift) & 31) as u8;
    let lane = ((word >> 1) & 1) as u8;
    let madd = word & 4 != 0;

    // A promoted single has at most 24 significant bits, so Force25Bit(C)
    // is an identity. Nonzero products lie in [2^-298, 2^256) in magnitude
    // and are exact doubles. This also proves the fused path's range gates.
    let factors = [
        0x20,
        fpr(16),
        0x20,
        fpr(6), // A, C
        0xfd,
        0x21,
        lane,
        0xfd,
        0x14, // f64x2.extract_lane, splat
    ];
    body.bytes(&factors)?;
    if madd {
        body.bytes(&[0x20, fpr(11), 0xfd, 0x87, 2])?; // B, f64x2.relaxed_madd
    } else {
        body.bytes(&[0xfd, 0xf2, 1])?; // f64x2.mul
    }

    // Test the unrounded lanes. Both signs of zero pass, as do magnitudes
    // in [2^-126, OVERFLOW). Ordered comparisons reject NaNs and infinities.
    body.bytes(&[0x22, RAW, 0xfd, 0xec, 1, 0x22, MAGNITUDE])?; // tee, abs, tee
    body.bytes(&[0x42, 0, 0xfd, 0x12, 0xfd, 0x47])?; // i64x2.splat 0, f64x2.eq
    body.bytes(&[0x20, MAGNITUDE])?;
    splat_bits(body, (f32::MIN_POSITIVE as f64).to_bits())?;
    body.bytes(&[0xfd, 0x4c, 0x20, MAGNITUDE])?; // f64x2.ge
    splat_bits(body, OVERFLOW)?;
    body.bytes(&[0xfd, 0x49, 0xfd, 0x4e, 0xfd, 0x50])?; // f64x2.lt, and, or
    body.bytes(&[0xfd, 0xc3, 1, 0x45, 0x0d, 0])?; // i64x2.all_true, eqz, br_if 0
    if madd {
        check_midpoints(body, &factors, fpr(11))?;
    }

    // Read all sources before setting D, including when D aliases C or B.
    body.bytes(&[0x20, RAW, 0xfd, 0x5e, 0xfd, 0x5f, 0x21, fpr(21)])
}

// A sum can round to an f64 exactly halfway between two normal f32s.
// The original sum may be on either side, so check Dolphin's 2Sum residual
// (NI_madd_msub) before trusting nearest-even demotion at such a midpoint.
fn check_midpoints(body: &mut Body<'_>, factors: &[u8], b: u8) -> Result<(), CapacityError> {
    body.bytes(&[0x20, RAW])?;
    splat_low_bits(body, 0x1fff_ffff)?;
    body.bytes(&[0xfd, 0x4e])?; // v128.and
    splat_low_bits(body, 0x1000_0000)?;
    body.bytes(&[0xfd, 0xd6, 1, 0x22, TIED])?; // i64x2.eq, tee
    body.bytes(&[0xfd, 0x53, 0x04, 0x40])?; // if any lane is tied

    // a' = B - raw, b' = raw + a'. The product fits exactly in f64,
    // so fma(A, C, a') + (B - b') recovers the full rounding error.
    body.bytes(factors)?;
    body.bytes(&[0x20, b, 0x20, RAW, 0xfd, 0xf1, 1, 0x22, A_PRIME])?;
    body.bytes(&[0xfd, 0x87, 2])?; // f64x2.relaxed_madd
    body.bytes(&[0x20, b, 0x20, RAW, 0x20, A_PRIME, 0xfd, 0xf0, 1])?;
    body.bytes(&[0xfd, 0xf1, 1, 0xfd, 0xf0, 1])?; // f64x2.sub, add

    // Both signs of zero are exact. A residual on the untied lane
    // cannot change its single rounding. Branch out of the nested if
    // to the enclosing helper only for an inexact midpoint.
    body.bytes(&[0x42, 0, 0xfd, 0x12, 0xfd, 0x48])?; // f64x2.ne zero
    body.bytes(&[0x20, TIED, 0xfd, 0x4e, 0xfd, 0x53, 0x0d, 1, 0x0b])
}

fn splat_bits(body: &mut Body<'_>, bits: u64) -> Result<(), CapacityError> {
    body.bytes(&[0x44])?; // f64.const
    body.bytes(&bits.to_le_bytes())?;
    body.bytes(&[0xfd, 0x14]) // f64x2.splat
}

fn splat_low_bits(body: &mut Body<'_>, bits: i32) -> Result<(), CapacityError> {
    body.constant(bits)?;
    body.bytes(&[0xad, 0xfd, 0x12]) // i64.extend_i32_u, i64x2.splat
}
