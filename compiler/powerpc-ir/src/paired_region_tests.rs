// SPDX-License-Identifier: GPL-2.0-or-later
use super::{PairedAccess, PairedAccessKind::*, PairedRange, PairedRegion};
use crate::Register;

const RETURN: u32 = 0x4e80_0020;

fn reg(i: u32) -> Option<Register> {
    Some(Register::target(i << 21))
}

fn d(opcode: u32, target: u32, base: u32, offset: i16) -> u32 {
    let mask = if matches!(opcode, 56 | 60) {
        0xfff
    } else {
        0xffff
    };
    (opcode << 26) | (target << 21) | (base << 16) | (offset as u32 & mask)
}

#[test]
fn follows_stack_updates_and_register_copies_without_reordering_memory() {
    let plan = PairedRegion::decode(&[
        d(14, 3, 1, 4),
        d(37, 1, 1, -32),
        d(54, 31, 1, 8),
        d(56, 2, 3, -5),
        d(60, 2, 1, 31),
        d(50, 31, 1, 8),
        d(37, 0, 1, 32),
        RETURN,
    ])
    .unwrap();
    let root = reg(1);
    assert_eq!(
        plan.accesses(),
        &[
            PairedAccess {
                op: 1,
                kind: StoreWordUpdate,
                root,
                offset: -32
            },
            PairedAccess {
                op: 2,
                kind: StoreDouble,
                root,
                offset: -24
            },
            PairedAccess {
                op: 3,
                kind: PsqLoad,
                root,
                offset: -1
            },
            PairedAccess {
                op: 4,
                kind: PsqStore,
                root,
                offset: -1
            },
            PairedAccess {
                op: 5,
                kind: LoadDouble,
                root,
                offset: -24
            },
            PairedAccess {
                op: 6,
                kind: StoreWordUpdate,
                root,
                offset: 0
            },
        ]
    );
    assert_eq!(
        plan.ranges(),
        &[PairedRange {
            root,
            minimum: -32,
            span: 39,
            aligned_offset: Some(-24),
        }]
    );
    assert_eq!(plan.paired_count(), 2);
    assert_eq!(plan.arithmetic_count(), 0);
}

#[test]
fn keeps_constant_addresses_separate_from_register_roots_including_after_a_write_to_r0() {
    let plan = PairedRegion::decode(&[
        d(37, 31, 31, -5),
        d(14, 0, 31, 4),
        d(15, 4, 0, i16::MIN),
        d(14, 4, 4, -8),
        d(54, 0, 4, 0),
        d(56, 0, 3, 2),
        d(14, 3, 4, 8),
        d(60, 31, 3, 1),
        RETURN,
    ])
    .unwrap();
    assert_eq!(
        plan.ranges(),
        &[
            PairedRange {
                root: None,
                minimum: 0x7fff_fff8,
                span: 17,
                aligned_offset: Some(0x7fff_fff8)
            },
            PairedRange {
                root: reg(3),
                minimum: 2,
                span: 8,
                aligned_offset: None
            },
            PairedRange {
                root: reg(31),
                minimum: -5,
                span: 4,
                aligned_offset: None
            },
        ]
    );
    assert_eq!(plan.accesses()[3].offset, i32::MIN + 1);
}

#[test]
fn spans_signed_wrap_in_either_order_and_rejects_ambiguous_distances() {
    let first = d(56, 3, 5, -8);
    let second = d(56, 4, 5, 8);
    for [a, b] in [[first, second], [second, first]] {
        let plan = PairedRegion::decode(&[d(15, 5, 31, i16::MIN), a, b, RETURN]).unwrap();
        assert_eq!(
            plan.ranges(),
            &[PairedRange {
                root: reg(31),
                minimum: 0x7fff_fff8,
                span: 24,
                aligned_offset: None,
            }]
        );
    }
    assert!(PairedRegion::decode(&[first, d(15, 5, 5, i16::MIN), first, RETURN]).is_none());
}

#[test]
fn symbolic_addresses_match_sequential_effective_addresses_when_roots_alias() {
    let plan = PairedRegion::decode(&[
        d(15, 5, 3, -1),
        d(14, 5, 5, 11),
        d(56, 1, 5, -3),
        d(37, 4, 4, -4),
        d(60, 1, 4, 12),
        d(50, 2, 5, -7),
        RETURN,
    ])
    .unwrap();
    for r3 in [0u32, u32::MAX, 0x8001_0000, 0xc001_0000] {
        let r4 = r3.wrapping_sub(65536);
        let r5 = r4.wrapping_add(11);
        let expected = [
            r5.wrapping_sub(3),
            r4.wrapping_sub(4),
            r4.wrapping_add(8),
            r5.wrapping_sub(7),
        ];
        assert_eq!(plan.accesses().len(), expected.len());
        for (access, ea) in plan.accesses().iter().zip(expected) {
            let base = match access.root.unwrap().index() {
                3 => r3,
                4 => r4,
                _ => panic!("Expected one of the entry registers"),
            };
            assert_eq!(base.wrapping_add_signed(access.offset), ea);
            let range = plan
                .ranges()
                .iter()
                .find(|r| r.root == access.root)
                .unwrap();
            let first = base.wrapping_add_signed(range.minimum);
            assert!(ea.wrapping_sub(first) <= range.span - access.kind.width());
        }
    }
}

#[test]
fn one_alignment_witness_checks_only_double_accesses_on_the_same_root() {
    let load = d(50, 3, 1, -3);
    let pair = d(56, 2, 1, -12);
    for offset in 0..8 {
        let store = d(54, 7, 1, offset);
        let plan = PairedRegion::decode(&[load, pair, store, RETURN]);
        assert_eq!(plan.is_some(), offset % 4 == 1);
        if let Some(plan) = plan {
            assert_eq!(plan.ranges()[0].minimum, -12);
            assert_eq!(plan.ranges()[0].aligned_offset, Some(-3));
        }
        let literal = d(54, 7, 0, offset);
        assert_eq!(
            PairedRegion::decode(&[load, literal, RETURN]).is_some(),
            offset % 4 == 0
        );
    }
}

#[test]
fn displacements_keep_their_own_sign_and_width() {
    for (opcode, min, max, width) in [
        (56, -2048, 2047, 8),
        (60, -2048, 2047, 8),
        (50, i16::MIN, i16::MAX, 8),
        (54, i16::MIN, i16::MAX, 8),
        (37, i16::MIN, i16::MAX, 4),
    ] {
        for offset in [min, -1, 0, max] {
            let plan = PairedRegion::decode(&[d(opcode, 31, 31, offset), RETURN]).unwrap();
            assert_eq!(plan.accesses()[0].offset, i32::from(offset));
            assert_eq!(plan.accesses()[0].kind.width(), width);
            assert_eq!(plan.ranges()[0].span, width);
        }
    }
}

#[test]
fn requires_nonrecording_scalar_lane_forms_and_unchanged_quantization_fields() {
    for bits in 0..64 {
        for fb in [0, 31] {
            let op = (4 << 26) | (31 << 21) | (31 << 16) | (fb << 11) | (31 << 6) | bits;
            let plan = PairedRegion::decode(&[op, RETURN]);
            let valid = matches!(bits, 28 | 30) || (fb == 0 && matches!(bits, 24 | 26));
            assert_eq!(plan.map(|p| p.arithmetic_count()), valid.then_some(1));
        }
    }
    for opcode in [56, 60] {
        for fields in 0..16 {
            let word = d(opcode, 0, 1, -1) | (fields << 12);
            assert_eq!(PairedRegion::decode(&[word, RETURN]).is_some(), fields == 0);
        }
    }
}

#[test]
fn requires_an_unconditional_unlinked_return_after_only_supported_forms() {
    for bo in 0..32 {
        let branch = (19 << 26) | (bo << 21) | (31 << 16) | 32;
        assert_eq!(PairedRegion::decode(&[branch]).is_some(), bo & 20 == 20);
    }
    for word in [RETURN | 1, RETURN | (1 << 11), 0x4e80_0420, 0x4800_0000, 0] {
        assert!(PairedRegion::decode(&[word]).is_none());
    }
    for op in [
        RETURN,
        d(37, 1, 0, 4),
        d(32, 1, 2, 0),
        d(51, 1, 2, 0),
        d(55, 1, 2, 0),
        d(57, 1, 2, 0),
        d(61, 1, 2, 0),
    ] {
        assert!(PairedRegion::decode(&[op, RETURN]).is_none());
    }
}

#[test]
fn bounds_the_input_and_covers_every_root() {
    assert!(PairedRegion::decode(&[]).is_none());
    let empty = PairedRegion::decode(&[RETURN]).unwrap();
    assert!(empty.accesses().is_empty());
    assert!(empty.ranges().is_empty());
    let mut words = [RETURN; 257];
    for (i, word) in words[..256].iter_mut().enumerate() {
        *word = d(56, 1, i as u32 % 32, 0);
    }
    assert!(PairedRegion::decode(&words).is_none());
    let full = PairedRegion::decode(&words[1..]).unwrap();
    assert_eq!(full.ranges().len(), 32);
    assert_eq!(full.paired_count(), 255);
    assert_eq!(full.accesses()[254].op, 254);
}
