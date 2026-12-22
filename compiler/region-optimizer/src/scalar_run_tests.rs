// SPDX-License-Identifier: GPL-2.0-or-later
use super::ScalarRun;
use crate::{ScalarPrefix, ScalarSpan};

const ADD: u32 = 0xec00_002a;
const MUL: u32 = 0xec00_0032;
const MADD: u32 = 0xec00_003a;

fn load(base: u32, displacement: i16) -> u32 {
    0xc000_0000 | base << 16 | u32::from(displacement as u16)
}

#[test]
fn arithmetic_can_read_external_fprs_even_when_aliased_or_overwritten() {
    let words = [
        MADD | (31 << 21) | (31 << 16) | (17 << 11) | (4 << 6),
        ADD | (17 << 21) | (31 << 11),
        MUL,
        MADD,
        0xec00_003e,
    ];
    let plan = ScalarRun::new(&words).unwrap();
    assert_eq!(plan.words(), words);
    assert_eq!(plan.span(), &ScalarSpan::prefix(&words).unwrap());
    assert_eq!(plan.span().inputs, (1 << 31) | (1 << 17) | (1 << 4) | 1);
    assert_eq!(plan.span().last_flag_write, Some(3));
    assert_eq!(plan.span().fused, 3);
    assert!(plan.ranges().is_empty());
    assert!(ScalarPrefix::new(&words).is_none());
}

#[test]
fn arithmetic_can_precede_the_first_load_and_use_four_distinct_bases() {
    let mut words = [
        ADD,
        load(1, 1),
        load(31, i16::MIN),
        MADD,
        load(3, 7),
        load(1, -3),
        load(5, 2),
        load(31, i16::MAX - 3),
    ];
    let plan = ScalarRun::new(&words).unwrap();
    assert_eq!(plan.span().last_flag_write, Some(3));
    assert_eq!(plan.span().arithmetic_outputs, 0);
    assert_eq!(plan.ranges().len(), 4);
    for (range, expected) in plan.ranges().iter().zip([
        (1, -3, 1),
        (31, i16::MIN, i16::MAX - 3),
        (3, 7, 7),
        (5, 2, 2),
    ]) {
        assert_eq!((range.base.index(), range.low, range.high), expected);
    }
    words[7] = load(31, 1);
    assert!(ScalarRun::new(&words).is_none());
    words[7] = load(2, 0);
    assert!(ScalarRun::new(&words).is_none());
}

#[test]
fn reject_truncation_stores_and_runs_without_two_arithmetic_operations() {
    for words in [
        &[][..],
        &[ADD],
        &[load(1, 0), ADD],
        &[ADD, ADD, load(0, 0)],
        &[ADD, MUL, ADD | 1],
        &[MADD, ADD, 0xd001_0000],
        &[MADD, ADD, 0x4e80_0020],
        &[ADD; 65],
    ] {
        assert!(ScalarRun::new(words).is_none());
    }
    assert!(ScalarRun::new(&[MADD, MUL]).is_some());
    assert!(ScalarRun::new(&[MADD; 64]).is_some());
}

#[test]
fn original_prefix_keeps_its_stricter_admission_rules() {
    let words = [load(31, -4), load(31, 4), MUL, ADD];
    let prefix = ScalarPrefix::new(&words).unwrap();
    let run = ScalarRun::new(&words).unwrap();
    assert_eq!(prefix.span(), run.span());
    assert_eq!(prefix.ranges(), run.ranges());
    for fused in [0xec00_0038, MADD, 0xec00_003c, 0xec00_003e] {
        let words = [load(1, 0), ADD, fused];
        assert!(ScalarPrefix::new(&words).is_none());
        assert!(ScalarRun::new(&words).is_some());
    }
}
