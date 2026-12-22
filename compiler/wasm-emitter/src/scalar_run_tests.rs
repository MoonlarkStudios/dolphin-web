// SPDX-License-Identifier: GPL-2.0-or-later
use region_optimizer::ScalarRun;

use super::{FI, FPR, MAXIMUM, MINIMUM, OVERFLOW, RAW, emit_scalar_run};

const ADD: u32 = 0xec00_002a;
const MUL: u32 = 0xec00_0032;
const MADD: u32 = 0xec00_003a;
const LOAD: u32 = 0xc01f_0000; // lfs f0,0(r31)

fn occurrences(code: &[u8], pattern: &[u8]) -> usize {
    code.windows(pattern.len())
        .filter(|w| *w == pattern)
        .count()
}

#[test]
fn external_values_must_be_exact_finite_promoted_normals_or_signed_zero() {
    for exponent in 0..2048u64 {
        for fraction in [
            0,
            1,
            (1 << 29) - 1,
            1 << 29,
            (1 << 52) - (1 << 29),
            (1 << 52) - 1,
        ] {
            for sign in [0, 1u64 << 63] {
                let bits = sign | (exponent << 52) | fraction;
                let value = f64::from_bits(bits);
                let single = value as f32;
                let expected =
                    (value == 0.0 || single.is_normal()) && f64::from(single).to_bits() == bits;
                let shifted = bits << 1;
                let distance = shifted.wrapping_sub(MINIMUM << 1);
                assert_eq!(
                    shifted == 0 || distance.rotate_right(30) <= (MAXIMUM - MINIMUM) >> 29,
                    expected
                );
                let in_range = value == 0.0
                    || (value.abs() >= f64::from(f32::MIN_POSITIVE) && single.is_finite());
                assert_eq!(
                    shifted == 0 || distance < (OVERFLOW - MINIMUM) << 1,
                    in_range
                );
            }
        }
    }
    assert_eq!(f64::from_bits(MINIMUM - 1) as f32, f32::MIN_POSITIVE);
    assert_eq!(f64::from_bits(OVERFLOW - 1) as f32, f32::MAX);
    assert!((f64::from_bits(OVERFLOW) as f32).is_infinite());
}

#[test]
fn fused_forms_check_midpoints_and_negate_only_after_demotion() {
    for (word, opcode, negative) in [
        (0xec00_0038, 0xa1, false),
        (0xec00_003a, 0xa0, false),
        (0xec00_003c, 0xa1, true),
        (0xec00_003e, 0xa0, true),
    ] {
        // D aliases C. The original value of C is an external input.
        let words = [word | 31 << 21 | 1 << 16 | 2 << 11 | 31 << 6, ADD];
        let plan = ScalarRun::new(&words).unwrap();
        let mut out = [0; 1024];
        let result = emit_scalar_run(&plan, 0, &mut out).unwrap();
        assert_eq!(result.heap, 0);
        let code = &out[..result.hot];
        let calculation = [
            0x20,
            FPR + 1,
            0x20,
            FPR + 31,
            0xa2,
            0x20,
            FPR + 2,
            opcode,
            0x22,
            RAW,
        ];
        assert_eq!(occurrences(code, &calculation), 1);
        let midpoint = [
            0x20, RAW, 0xbd, 0xa7, 0x41, 3, 0x74, 0x41, 0x80, 0x80, 0x80, 0x80, 0x78, 0x46, 0x72,
        ];
        assert_eq!(occurrences(code, &midpoint), 1);
        let negate = [0xb6, 0x8c, 0xbb, 0x21, FPR + 31];
        assert_eq!(occurrences(code, &negate), usize::from(negative));
        let input_test = [0x42, 30, 0x8a];
        assert_eq!(occurrences(code, &input_test), 4);
    }
}

#[test]
fn only_final_fi_writer_publishes_even_after_an_overwriting_load() {
    for (words, writer, inexact) in [
        ([MADD, MUL, LOAD], true, false),
        ([MUL, MADD, LOAD], true, true),
        ([MADD, 0xec00_003c, ADD], true, true),
        ([0xec00_003e, 0xec00_0038, ADD], false, false),
    ] {
        let plan = ScalarRun::new(&words).unwrap();
        let mut out = [0; 1024];
        let result = emit_scalar_run(&plan, 0, &mut out).unwrap();
        let (checks, stores) = out[..result.length].split_at(result.hot);
        assert!(checks.ends_with(&[0x0d, 0]));
        assert!(stores.ends_with(&[0x0c, 1, 0x0b]));
        assert_eq!(occurrences(checks, &[0x62, 0x21, FI]), usize::from(inexact));
        assert_eq!(
            occurrences(stores, &[0x20, FI, 0x41, 17, 0x74, 0x72]),
            usize::from(inexact)
        );
        assert_eq!(
            occurrences(stores, &[0x36, 2, 0xe4, 5]),
            usize::from(writer)
        );
        assert_eq!(occurrences(stores, &[0x39, 3]), 2);
    }
}

#[test]
fn address_modes_distinguish_local_and_state_bases() {
    let words = [LOAD, ADD, MUL, LOAD | 4];
    let plan = ScalarRun::new(&words).unwrap();
    for mask in [0, 1 << 31] {
        let mut out = [0; 1024];
        let result = emit_scalar_run(&plan, mask, &mut out).unwrap();
        assert!(result.heap > 0);
        assert_eq!(
            &out[result.heap..result.heap + 5],
            [0x80, 0x80, 0x80, 0x80, 0]
        );
        let start = result.heap + 7;
        if mask == 0 {
            assert_eq!(&out[start..start + 6], [0x20, 0, 0x28, 2, 0x90, 1]);
        } else {
            assert_eq!(&out[start..start + 2], [0x20, 39]);
        }
        assert_eq!(occurrences(&out[..result.hot], &[0x20, 68, 0x28, 2]), 2);
    }
}

#[test]
fn bounded_workspace_covers_many_distinct_inputs_and_destinations() {
    let mut words = [MADD; ScalarRun::MAX_WORDS];
    for (i, word) in words.iter_mut().enumerate() {
        *word |= (i as u32 % 32) * ((1 << 21) | (1 << 16) | (1 << 11) | (1 << 6));
    }
    let plan = ScalarRun::new(&words).unwrap();
    let mut out = [0; 8192];
    let report = emit_scalar_run(&plan, 0, &mut out).unwrap();
    assert_eq!(report.heap, 0);
    for length in [0, 64, report.hot - 1, report.hot, report.length - 1] {
        assert!(emit_scalar_run(&plan, 0, &mut out[..length]).is_none());
    }
    assert_eq!(
        emit_scalar_run(&plan, 0, &mut out[..report.length]),
        Some(report)
    );
}
