// SPDX-License-Identifier: GPL-2.0-or-later
use super::RegisterSave;
use powerpc_ir::SaveOp;

const RETURN: u32 = 0x4e80_0020;
const MFCR: u32 = 0x7c00_0026;
const MFMSR: u32 = 0x7c00_00a6;

fn d(op: u32, data: u32, base: u32, offset: i16) -> u32 {
    (op << 26) | (data << 21) | (base << 16) | u32::from(offset as u16)
}

#[test]
fn keeps_overlapping_writes_in_order_and_tracks_values_read_before_definition() {
    let words = [
        MFCR,
        d(36, 0, 3, -8),
        d(14, 28, 4, -7),
        d(47, 27, 3, -4),
        MFMSR | (27 << 21),
        d(36, 27, 3, -8),
        d(14, 3, 0, -5),
        RETURN,
    ];
    let plan = RegisterSave::plan(&words).unwrap();
    assert_eq!(plan.base().index(), 3);
    assert_eq!(plan.minimum(), -8);
    assert_eq!(plan.span(), 24);
    assert_eq!(plan.store_count(), 7);
    assert_eq!(plan.gpr_inputs(), 0xe800_0018);
    assert_eq!(plan.gpr_outputs(), 0x1800_0009);
    assert_eq!(plan.operations().len(), words.len());
    for (&op, word) in plan.operations().iter().zip(words) {
        assert_eq!(Some(op), SaveOp::decode(word));
    }
}

#[test]
fn includes_every_saved_register_and_does_not_read_literal_zero() {
    for base in 1..32 {
        for first in 0..32 {
            let words = [d(47, first, base, 4), d(14, base, 0, 0), RETURN];
            let plan = RegisterSave::plan(&words).unwrap();
            assert_eq!(plan.gpr_inputs(), (u32::MAX << first) | (1 << base));
            assert_eq!(plan.gpr_outputs(), 1 << base);
            assert_eq!(plan.span(), 4 * (32 - first));
            assert_eq!(plan.store_count(), 32 - first);
        }
    }
}

#[test]
fn widens_before_expanding_the_signed_range_and_preserves_gaps() {
    let words = [d(47, 0, 31, i16::MAX - 3), d(36, 0, 31, i16::MIN), RETURN];
    let plan = RegisterSave::plan(&words).unwrap();
    assert_eq!(plan.minimum(), -32768);
    assert_eq!(plan.span(), 65660);
    assert_eq!(plan.store_count(), 33);
    assert_eq!(plan.gpr_inputs(), u32::MAX);
    assert_eq!(plan.gpr_outputs(), 0);
}

#[test]
fn refuses_invalid_addresses_and_any_write_to_the_base_before_a_store() {
    let multiple = d(47, 31, 6, 0);
    let single = d(36, 6, 6, 4);
    for write in [MFCR | (6 << 21), MFMSR | (6 << 21), d(14, 6, 6, 0)] {
        assert!(RegisterSave::plan(&[write, multiple, RETURN]).is_none());
        assert!(RegisterSave::plan(&[multiple, write, single, RETURN]).is_none());
        assert!(RegisterSave::plan(&[single, write, multiple, RETURN]).is_none());
        let plan = RegisterSave::plan(&[multiple, single, write, RETURN]).unwrap();
        assert_eq!(plan.gpr_outputs(), 1 << 6);
    }
    for op in [36, 47] {
        for invalid in [
            d(op, 31, 0, 0),
            d(op, 31, 5, 0),
            d(op, 31, 6, -1),
            d(op, 31, 6, 2),
            d(op, 31, 6, i16::MAX),
        ] {
            assert!(RegisterSave::plan(&[multiple, invalid, RETURN]).is_none());
        }
    }
}

#[test]
fn requires_a_multiple_save_and_exactly_one_final_return() {
    let store = d(47, 8, 1, 0);
    for invalid in [
        &[][..],
        &[RETURN],
        &[store],
        &[store, MFCR],
        &[d(36, 8, 1, 0), RETURN],
        &[store, RETURN, RETURN],
        &[store, RETURN | 1],
        &[store, d(37, 8, 1, 0), RETURN],
    ] {
        assert!(RegisterSave::plan(invalid).is_none());
    }
}

#[test]
fn bounds_guest_length_and_total_expanded_stores_separately() {
    let mut words = [MFCR; RegisterSave::MAX_WORDS + 1];
    words[0] = d(47, 31, 1, 0);
    words[RegisterSave::MAX_WORDS] = RETURN;
    assert!(RegisterSave::plan(&words).is_none());
    assert!(RegisterSave::plan(&words[1..]).is_none()); // no stmw
    words[1] = words[0];
    assert!(RegisterSave::plan(&words[1..]).is_some());

    let all = d(47, 0, 1, 0);
    let words = [d(36, 0, 1, 0), all, all, all, all, RETURN];
    assert!(RegisterSave::plan(&words).is_none());
    let plan = RegisterSave::plan(&words[1..]).unwrap();
    assert_eq!(plan.store_count(), RegisterSave::MAX_STORES);
    assert_eq!(plan.span(), 128);
}
