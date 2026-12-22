// SPDX-License-Identifier: GPL-2.0-or-later
use super::{IntegerBlock, IntegerCompare, IntegerExit, IntegerKind, IntegerOp, Operand};
use crate::{Condition, Register};

const START: u32 = 0x8000_1000;
const ADDI: u32 = 0x3863_0001;
const JUMP: u32 = 0x4800_0000;

fn op(word: u32) -> IntegerOp {
    IntegerBlock::decode(START, &[word, JUMP])
        .unwrap()
        .operations()[0]
}

fn reg(index: u32) -> Operand {
    Operand::Register(Register::target(index << 21))
}

#[test]
fn bounds_assignments_and_includes_the_branch_in_cycles() {
    for words in [
        &[][..],
        &[JUMP],
        &[ADDI],
        &[ADDI, ADDI],
        &[JUMP, ADDI, JUMP],
    ] {
        assert!(IntegerBlock::decode(START, words).is_none());
    }
    let mut words = [ADDI; 65];
    words[64] = JUMP;
    assert!(IntegerBlock::decode(START, &words).is_none());
    let block = IntegerBlock::decode(START, &words[1..]).unwrap();
    assert_eq!(block.start(), START);
    assert_eq!(block.cycles(), 64);
    assert_eq!(block.operations(), &[op(ADDI); 63]);
    assert_eq!(block.comparison(), None);
    assert_eq!(block.exit(), IntegerExit::Jump(START + 252));
}

#[test]
fn compares_registers_including_r0_in_every_cr_field() {
    for field in 0..8 {
        for ra in 0..32 {
            let rb = 31 - ra;
            for (opcode, signed) in [(0x7c00_0000, true), (0x7c00_0040, false)] {
                let word = opcode | (field << 23) | (ra << 16) | (rb << 11);
                let block = IntegerBlock::decode(START, &[word, JUMP]).unwrap();
                assert!(block.operations().is_empty());
                assert_eq!(block.cycles(), 2);
                assert_eq!(block.exit(), IntegerExit::Jump(START + 4));
                assert_eq!(
                    block.comparison(),
                    Some(IntegerCompare {
                        field: field as u8,
                        signed,
                        left: Register::target(ra << 21),
                        right: reg(rb),
                    })
                );
            }
        }
    }
}

#[test]
fn sign_extends_only_signed_comparison_immediates() {
    for (word, signed, value) in [
        (0x2c00_8000, true, 0xffff_8000),
        (0x2c00_7fff, true, 0x7fff),
        (0x2c00_ffff, true, u32::MAX),
        (0x2800_ffff, false, 0xffff),
        (0x2800_8000, false, 0x8000),
        (0x2800_0000, false, 0),
    ] {
        let block = IntegerBlock::decode(START, &[word, 0x4182_fffc]).unwrap();
        let cmp = block.comparison().unwrap();
        assert_eq!(cmp.left.index(), 0);
        assert_eq!(cmp.signed, signed);
        assert_eq!(cmp.right, Operand::Constant(value));
        assert!(block.operations().is_empty());
        assert_eq!(block.cycles(), 2);
    }
}

#[test]
fn counts_the_comparison_before_resolving_the_branch() {
    // The compare writes CR7 and the branch reads a different field.
    let cmp = 0x2f83_ffff;
    let block = IntegerBlock::decode(START, &[ADDI, cmp, 0x4082_fff8]).unwrap();
    assert_eq!(block.operations(), &[op(ADDI)]);
    assert_eq!(block.comparison().unwrap().field, 7);
    assert_eq!(block.comparison().unwrap().left.index(), 3);
    assert_eq!(block.cycles(), 3);
    assert_eq!(
        block.exit(),
        IntegerExit::Conditional {
            condition: Condition {
                mask: 1 << 29,
                set: false
            },
            taken: START,
            fallthrough: START + 12,
        }
    );
    let mut words = [ADDI; 65];
    words[63] = cmp;
    words[64] = JUMP;
    assert!(IntegerBlock::decode(START, &words).is_none());
    let full = IntegerBlock::decode(START, &words[1..]).unwrap();
    assert_eq!(full.operations().len(), 62);
    assert_eq!(full.cycles(), 64);
    assert_eq!(full.exit(), IntegerExit::Jump(START + 252));
}

#[test]
fn rejects_reserved_wide_repeated_and_misplaced_comparisons() {
    for word in [0x2803_0001, 0x2c03_0001, 0x7c03_0800, 0x7c03_0840] {
        for bits in [1 << 21, 1 << 22, 3 << 21] {
            assert!(IntegerBlock::decode(START, &[word | bits, JUMP]).is_none());
        }
        assert!(IntegerBlock::decode(START, &[word, word, JUMP]).is_none());
        assert!(IntegerBlock::decode(START, &[word, ADDI, JUMP]).is_none());
        assert!(IntegerBlock::decode(START, &[ADDI, word]).is_none());
        assert!(IntegerBlock::decode(START, &[word, JUMP | 1]).is_none());
    }
    for invalid in [0x7c03_0801, 0x7c03_0841] {
        assert!(IntegerBlock::decode(START, &[invalid, JUMP]).is_none());
    }
}

#[test]
fn normalizes_signed_adds_and_unsigned_logical_immediates() {
    let block = IntegerBlock::decode(
        START,
        &[
            0x3800_8000, // addi r0, 0, -32768
            0x3fe3_ffff, // addis r31, r3, -1
            0x601f_8000, // ori r31, r0, 32768
            0x67e0_ffff, // oris r0, r31, 65535
            0x6800_ffff, // xori r0, r0, 65535
            0x6c1e_8000, // xoris r30, r0, 32768
            JUMP,
        ],
    )
    .unwrap();
    let expected = [
        (IntegerKind::Add, 0, Operand::Constant(0), 0xffff_8000),
        (IntegerKind::Add, 31, reg(3), 0xffff_0000),
        (IntegerKind::Or, 31, reg(0), 0x8000),
        (IntegerKind::Or, 0, reg(31), 0xffff_0000),
        (IntegerKind::Xor, 0, reg(0), 0xffff),
        (IntegerKind::Xor, 30, reg(0), 0x8000_0000),
    ];
    assert_eq!(block.operations().len(), expected.len());
    for (actual, (kind, dest, left, value)) in block.operations().iter().zip(expected) {
        assert_eq!((actual.kind, actual.destination.index()), (kind, dest));
        assert_eq!(
            (actual.left, actual.right),
            (left, Operand::Constant(value))
        );
    }
}

#[test]
fn handles_register_fields_and_reverses_subtract_operands() {
    let fields = (31 << 26) | (31 << 21) | (3 << 11);
    for (xo, kind, dest, left, right) in [
        (266, IntegerKind::Add, 31, 0, 3),
        (40, IntegerKind::Subtract, 31, 3, 0),
        (444, IntegerKind::Or, 0, 31, 3),
        (316, IntegerKind::Xor, 0, 31, 3),
    ] {
        let actual = op(fields | (xo << 1));
        assert_eq!((actual.kind, actual.destination.index()), (kind, dest));
        assert_eq!((actual.left, actual.right), (reg(left), reg(right)));
    }
    for suffix in 0..2048 {
        let accepted = matches!(suffix >> 1, 266 | 40 | 444 | 316) && suffix & 1 == 0;
        assert_eq!(
            IntegerBlock::decode(START, &[fields | suffix, JUMP]).is_some(),
            accepted
        );
    }
}

#[test]
fn rotation_masks_include_both_ends_and_wrap_across_the_high_bit() {
    let fields = (21 << 26) | (3 << 21) | (31 << 11);
    for begin in 0..32 {
        let mut mask = 0;
        for width in 0..32 {
            let end = (begin + width) % 32;
            mask |= 0x8000_0000 >> end;
            let actual = op(fields | (begin << 6) | (end << 1));
            assert_eq!(actual.kind, IntegerKind::RotateMask { mask });
            assert_eq!(actual.destination.index(), 0);
            assert_eq!(actual.left, reg(3));
            assert_eq!(actual.right, Operand::Constant(31));
        }
    }
    assert!(IntegerBlock::decode(START, &[fields | 1, JUMP]).is_none());
}

#[test]
fn only_relative_nonlinking_branches_on_one_condition_bit_are_allowed() {
    for bo in 0..32 {
        let branch = 0x401f_fffc | (bo << 21);
        let exit = IntegerBlock::decode(START, &[ADDI, branch]).map(|block| block.exit());
        let expected = matches!(bo, 4 | 12).then_some(IntegerExit::Conditional {
            condition: Condition {
                mask: 1,
                set: bo == 12,
            },
            taken: START,
            fallthrough: START + 8,
        });
        assert_eq!(exit, expected);
    }
    for branch in [JUMP, 0x4080_0000] {
        for bits in 1..=3 {
            assert!(IntegerBlock::decode(START, &[ADDI, branch | bits]).is_none());
        }
    }
    for unsupported in [0x4e80_0020, 0x8063_0000, 0x2c23_0000, 0x7063_ffff] {
        assert!(IntegerBlock::decode(START, &[unsupported, JUMP]).is_none());
        assert!(IntegerBlock::decode(START, &[ADDI, unsupported]).is_none());
    }
}

#[test]
fn checks_ranges_and_targets_relative_to_the_final_instruction() {
    for (word, target) in [
        (0x4a00_0000, START + 8 - 0x0200_0000),
        (0x49ff_fffc, START + 8 + 0x01ff_fffc),
    ] {
        let block = IntegerBlock::decode(START, &[ADDI, ADDI, word]).unwrap();
        assert_eq!(block.exit(), IntegerExit::Jump(target));
    }
    for (start, word) in [
        (START + 2, JUMP),
        (0xffff_fff8, JUMP),
        (0xffff_fff4, JUMP | 8),
        (0xffff_fff4, 0x4182_0008),
        (0, 0x4bff_fff8),
        (0, 0x4182_fff8),
    ] {
        assert!(IntegerBlock::decode(start, &[ADDI, word]).is_none());
    }
}
