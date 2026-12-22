// SPDX-License-Identifier: GPL-2.0-or-later
use super::RegisterRestore;
use powerpc_ir::RestoreOp;

fn load(multiple: bool, destination: u32, base: u32, offset: i16) -> u32 {
    let opcode = if multiple { 46 } else { 32 };
    (opcode << 26) | (destination << 21) | (base << 16) | u32::from(offset as u16)
}

fn write(source: u32, spr: u32) -> u32 {
    0x7c00_03a6 | (source << 21) | ((spr & 31) << 16) | ((spr >> 5) << 11)
}

#[test]
fn independently_check_overlapping_entries_preserving_repeated_reads_and_order() {
    let single = load(false, 0, 4, -12);
    let words = [
        load(true, 13, 4, 20),
        single,
        write(0, 8),
        load(false, 0, 4, 28),
        0x7c08_0120, // mtcrf
        single,
        write(0, 912),
        single,
        write(0, 919),
        load(false, 0, 4, -8),
    ];
    for start in 0..=1 {
        let suffix = &words[start..];
        let plan = RegisterRestore::plan(suffix).unwrap();
        assert_eq!(plan.operations().len(), suffix.len());
        for (&op, &word) in plan.operations().iter().zip(suffix) {
            assert_eq!(RestoreOp::decode(word), Some(op));
        }
        assert_eq!(plan.base().index(), 4);
        assert_eq!(plan.temporary().index(), 0);
        assert_eq!(plan.minimum(), -12);
        assert_eq!(plan.span(), if start == 0 { 108 } else { 44 });
        assert_eq!(plan.cycles(), if start == 0 { 23 } else { 12 });
        assert_eq!(plan.interpreter_count(), 7 - start);
    }
}

#[test]
fn exclude_any_alias_between_base_temporary_and_multiple_load_outputs() {
    for first in 0..32 {
        for base in 1..32 {
            for temp in 0..32 {
                let single = load(false, temp, base, 0);
                let words = [
                    load(true, first, base, -4),
                    single,
                    write(temp, 913),
                    single,
                ];
                assert_eq!(
                    RegisterRestore::plan(&words).is_some(),
                    base != temp && first > base && first > temp
                );
            }
        }
    }
}

#[test]
fn widen_before_expanding_and_bound_the_number_of_operations() {
    let mut words = [load(false, 0, 1, i16::MIN); 64];
    words[0] = load(true, 2, 1, i16::MAX - 3);
    for i in (2..64).step_by(2) {
        words[i] = write(0, 9);
    }
    words[62] = write(0, 917);
    let plan = RegisterRestore::plan(&words).unwrap();
    assert_eq!(plan.minimum(), -32768);
    assert_eq!(plan.span(), 65652);
    assert_eq!(plan.interpreter_count(), 63);
    assert_eq!(plan.cycles(), 105);
    let extra = [&words[..], &words[62..]].concat();
    assert_eq!(RegisterRestore::plan(&extra), None);
}

#[test]
fn refuse_wrong_order_unaligned_changed_base_or_temporary_and_missing_gqr() {
    let a = load(false, 0, 3, 0);
    let b = load(false, 0, 3, 4);
    let m = load(true, 4, 3, 0);
    let gqr = write(0, 912);
    for words in [
        &[][..],
        &[m],
        &[a, gqr],
        &[m, a, gqr],
        &[a, gqr, b, gqr],
        &[a, write(0, 8), b],
        &[m, m, gqr, b],
        &[a, m, b],
        &[a, gqr, m],
        &[a, gqr, gqr, b],
        &[a, write(1, 912), b],
        &[a, gqr, load(false, 1, 3, 4)],
        &[a, gqr, load(false, 0, 5, 4)],
        &[a, gqr, b | 1],
        &[m | 2, a, gqr, b],
        &[m, a, gqr, b, write(0, 1), b],
        &[a, gqr, b, 0x4e80_0020, a],
    ] {
        assert_eq!(RegisterRestore::plan(words), None);
    }
}
