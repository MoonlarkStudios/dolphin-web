// SPDX-License-Identifier: GPL-2.0-or-later
use super::{ScalarPrefix, ScalarSpan};

const LOAD0: u32 = 0xc001_0000; // lfs f0,0(r1)
const LOAD1: u32 = 0xc021_0004; // lfs f1,4(r1)
const ADD: u32 = 0xec00_002a; // fadds f0,f0,f0
const MUL: u32 = 0xec00_0032; // fmuls f0,f0,f0
const MUL1: u32 = 0xec00_0072; // fmuls f0,f0,f1

fn load(base: u32, displacement: i16) -> u32 {
    0xc000_0000 | (base << 16) | u32::from(displacement as u16)
}

#[test]
fn counts_only_local_arithmetic_before_a_trailing_store_run() {
    const STORE: u32 = 0xd01f_0000;
    for fused in [0xec00_0038, 0xec00_003a, 0xec00_003c, 0xec00_003e] {
        let words = [LOAD0, ADD, fused, STORE, STORE];
        let span = ScalarPrefix::before_stores(&words).unwrap();
        assert_eq!(span, ScalarSpan::prefix(&words[..3]).unwrap());
        assert_eq!((span.stores, span.fused, span.local_fused), (0, 1, 1));
        assert!(ScalarPrefix::new(&words[..3]).is_none());
        assert!(ScalarPrefix::new(&words).is_none());
    }
    for words in [
        &[STORE][..],
        &[LOAD0, STORE, ADD, MUL, STORE],
        &[LOAD0, ADD, MUL, LOAD1, STORE],
        &[LOAD0, ADD, MUL1, STORE],
        &[LOAD0, load(1, 2), ADD, MUL, STORE],
        &[LOAD0, ADD, MUL, STORE | 0x0400_0000],
        &[ADD; ScalarSpan::MAX_WORDS + 1],
    ] {
        assert!(ScalarPrefix::before_stores(words).is_none());
    }
    let mut words = [ADD; 66];
    words[0] = LOAD0;
    words[65] = STORE;
    assert!(ScalarPrefix::before_stores(&words).is_none());
    words[64] = STORE;
    assert_eq!(ScalarPrefix::before_stores(&words).unwrap().length, 64);
}

#[test]
fn keeps_register_provenance_through_aliases_and_a_final_load() {
    let words = [
        LOAD0,
        LOAD1,
        MUL1,
        0xec21_002a, // fadds f1,f1,f0
        0xec01_0028, // fsubs f0,f1,f0
        LOAD0,
    ];
    let prefix = ScalarPrefix::new(&words).unwrap();
    assert_eq!(prefix.words(), words);
    assert_eq!(prefix.span(), &ScalarSpan::prefix(&words).unwrap());
    assert_eq!(prefix.span().last_flag_write, Some(2));
    assert_eq!(prefix.span().arithmetic_outputs, 1 << 1);
    assert_eq!(prefix.ranges().len(), 1);
}

#[test]
fn groups_by_first_seen_base_and_checks_alignment_independently() {
    let mut words = [
        load(31, 9),
        load(3, -2),
        load(31, -11),
        load(2, i16::MAX),
        load(3, 6),
        load(1, i16::MIN),
        load(1, i16::MAX - 3),
        load(31, 1),
        ADD,
        MUL,
    ];
    let prefix = ScalarPrefix::new(&words).unwrap();
    let ranges = prefix.ranges();
    assert_eq!(ranges.len(), 4);
    for (range, expected) in ranges.iter().zip([
        (31, -11, 9),
        (3, -2, 6),
        (2, i16::MAX, i16::MAX),
        (1, i16::MIN, i16::MAX - 3),
    ]) {
        assert_eq!((range.base.index(), range.low, range.high), expected);
    }
    words[7] = load(31, 2);
    assert!(ScalarPrefix::new(&words).is_none());
    words[7] = load(7, 1);
    assert!(ScalarPrefix::new(&words).is_none());
}

#[test]
fn rejects_incoming_values_even_when_later_overwritten() {
    for words in [
        [MUL, LOAD0, ADD, MUL],
        [LOAD0, MUL1, LOAD1, ADD],
        [LOAD1, ADD, LOAD0, MUL],
    ] {
        assert!(ScalarPrefix::new(&words).is_none());
    }
}

#[test]
fn refuses_the_whole_span_on_an_ineligible_suffix() {
    for suffix in [
        0x4e80_0020, // blr
        0xc000_0000, // literal base
        0xc401_0000, // lfsu
        0xd001_0000, // stfs
        0xec00_0024, // fdivs
        ADD | 1,     // fadds.
        0xec00_0038, // fmsubs
        0xec00_003a, // fmadds
        0xec00_003c, // fnmsubs
        0xec00_003e, // fnmadds
    ] {
        assert!(ScalarPrefix::new(&[LOAD0, ADD, MUL, suffix]).is_none());
    }
}

#[test]
fn requires_two_arithmetic_operations_and_never_truncates_at_the_limit() {
    assert!(ScalarPrefix::new(&[]).is_none());
    assert!(ScalarPrefix::new(&[ADD, MUL]).is_none());
    assert!(ScalarPrefix::new(&[LOAD0, LOAD1, LOAD0]).is_none());
    assert!(ScalarPrefix::new(&[LOAD0, LOAD1, MUL1]).is_none());
    assert!(ScalarPrefix::new(&[LOAD0, ADD, MUL]).is_some());
    let mut words = [ADD; 65];
    words[0] = LOAD0;
    assert!(ScalarPrefix::new(&words[..64]).is_some());
    assert!(ScalarPrefix::new(&words).is_none());
}
