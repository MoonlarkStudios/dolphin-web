// SPDX-License-Identifier: GPL-2.0-or-later
use super::ScalarSpan;

const LOAD0: u32 = 0xc001_0000; // lfs f0,0(r1)
const LOAD1: u32 = 0xc03f_fffc; // lfs f1,-4(r31)
const STORE0: u32 = 0xd001_0000;
const MUL0: u32 = 0xec00_0032; // fmuls f0,f0,f0
const FUSED: u32 = 0xec01_003a; // fmadds f0,f1,f0,f0
const BLR: u32 = 0x4e80_0020;

#[test]
fn distinguishes_local_factor_from_all_local_operands() {
    let span = ScalarSpan::prefix(&[LOAD0, FUSED, LOAD1, FUSED, STORE0]).unwrap();
    assert_eq!(span.length, 5);
    assert_eq!((span.loads, span.stores), (2, 1));
    assert_eq!(span.bases, (1 << 31) | 2);
    assert_eq!((span.inputs, span.outputs), (2, 3));
    assert_eq!(span.arithmetic_outputs, 1);
    assert_eq!((span.products, span.local_factors), (2, 2));
    assert_eq!((span.loaded_factors, span.local_pairs), (1, 1));
    assert_eq!((span.fused, span.local_fused), (2, 1));
    assert_eq!(span.forwarded, 4);
    assert!(!span.load_after_store);
}

#[test]
fn reads_an_aliased_destination_before_marking_it_local() {
    let span = ScalarSpan::prefix(&[MUL0, MUL0, MUL0]).unwrap();
    assert_eq!((span.inputs, span.outputs), (1, 1));
    assert_eq!((span.products, span.local_factors), (3, 2));
    assert_eq!((span.loaded_factors, span.local_pairs), (0, 2));
    assert_eq!(span.forwarded, 2);
    assert_eq!(span.fused, 0);
}

#[test]
fn product_can_be_local_even_when_the_addend_is_external() {
    let external_addend = FUSED | (2 << 11);
    let span =
        ScalarSpan::prefix(&[LOAD1, LOAD0, external_addend, STORE0, MUL0, LOAD0, MUL0]).unwrap();
    assert_eq!((span.products, span.local_factors), (3, 3));
    assert_eq!((span.loaded_factors, span.local_pairs), (2, 3));
    assert_eq!((span.fused, span.local_fused), (1, 0));
    assert_eq!(span.inputs, 1 << 2);
}

#[test]
fn retains_the_store_input_and_respects_aliases_across_bases() {
    for load in [LOAD0, LOAD1] {
        let span = ScalarSpan::prefix(&[STORE0, load, MUL0]).unwrap();
        assert_eq!(span.inputs, 1);
        assert!(span.load_after_store);
    }
}

#[test]
fn rounding_flags_outlive_a_replaced_result() {
    let add = 0xec00_002a;
    let negative = 0xec00_003e;
    let overwritten = ScalarSpan::prefix(&[FUSED, LOAD0, STORE0]).unwrap();
    assert_eq!(overwritten.arithmetic_outputs, 0);
    assert_eq!(overwritten.outputs, 1);
    assert_eq!(overwritten.last_flag_write, Some(0));
    let span = ScalarSpan::prefix(&[MUL0, FUSED, LOAD0, add, negative, STORE0]).unwrap();
    assert_eq!(span.flag_writes, 2);
    assert_eq!(span.last_flag_write, Some(1));
    let span = ScalarSpan::prefix(&[FUSED, MUL0, add]).unwrap();
    assert_eq!(span.last_flag_write, Some(1));
    assert_eq!(
        ScalarSpan::prefix(&[negative, add])
            .unwrap()
            .last_flag_write,
        None
    );
}

#[test]
fn never_joins_through_a_branch_or_unsupported_operation() {
    for stop in [BLR, FUSED | 1, 0xec00_0024, 0xc401_0000, 0x3821_0004] {
        assert_eq!(ScalarSpan::prefix(&[stop, LOAD0]), None);
        let span = ScalarSpan::prefix(&[LOAD1, stop, LOAD0, FUSED]).unwrap();
        assert_eq!(span.length, 1);
        assert_eq!((span.inputs, span.outputs), (0, 2));
    }
    assert_eq!(ScalarSpan::prefix(&[]), None);
    assert_eq!(ScalarSpan::prefix(&[MUL0; ScalarSpan::MAX_WORDS + 1]), None);
    let span = ScalarSpan::prefix(&[MUL0; ScalarSpan::MAX_WORDS]).unwrap();
    assert_eq!(span.length, ScalarSpan::MAX_WORDS);
}
