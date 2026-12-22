// SPDX-License-Identifier: GPL-2.0-or-later
use crate::{DecodeError, Region, Register, Second};

const PC: u32 = 0x8000_1000;
// addi r0, 0, -32768 / beq pc+16 / addi r31, r31, 32767 / b pc-4
const WORDS: [u32; 4] = [0x3800_8000, 0x4182_000c, 0x3bff_7fff, 0x4bff_fff0];

#[test]
fn preserves_operands_and_uses_each_branch_address() {
    let region = Region::decode(PC, WORDS).expect("two external exits");
    assert_eq!(region.entry().get(), PC);
    assert_eq!(region.fallthrough().get(), PC + 8);
    assert_eq!(region.first().destination.index(), 0);
    assert_eq!(region.first().source, None);
    assert_eq!(region.first().immediate, i16::MIN);
    assert!(matches!(region.second(), Second::AddImmediate(_)));
    assert_eq!(region.second().destination().index(), 31);
    assert_eq!(region.second().source().expect("reads r31").index(), 31);
    assert_eq!(region.second().displacement(), i16::MAX);
    assert_eq!(region.condition().mask, 0x2000_0000);
    assert!(region.condition().set);
    assert_eq!(region.taken().get(), PC + 16);
    assert_eq!(region.exit().get(), PC - 4);
}

#[test]
fn accepts_all_registers_and_decodes_literal_zero_only_for_sources() {
    for destination in 0..32_u8 {
        for source in 0..32_u8 {
            let fields = (u32::from(destination) << 21) | (u32::from(source) << 16) | 0xffff;
            let mut words = WORDS;
            words[0] = 0x3800_0000 | fields;
            words[2] = 0x8000_0000 | fields;
            let region = Region::decode(PC, words).expect("valid addi and lwz fields");
            let add = region.first();
            let load = region.second();
            assert!(matches!(load, Second::LoadWord(_)));
            assert_eq!(add.destination.index(), destination);
            assert_eq!(
                add.source.map(Register::index),
                (source != 0).then_some(source)
            );
            assert_eq!(add.immediate, -1);
            assert_eq!(load.destination(), add.destination);
            assert_eq!(load.source(), add.source);
            assert_eq!(load.displacement(), -1);

            words[2] = words[0];
            let second = Region::decode(PC, words)
                .expect("matching addi fields")
                .second();
            assert_eq!(second, Second::AddImmediate(add));
        }
    }
}

#[test]
fn preserves_every_signed_immediate_and_load_displacement() {
    for value in i16::MIN..=i16::MAX {
        for opcode in [14, 32] {
            let mut words = WORDS;
            words[2] = (opcode << 26) | u32::from(value as u16);
            let op = Region::decode(PC, words)
                .expect("valid D-form displacement")
                .second();
            assert_eq!(op.displacement(), value, "opcode {opcode}");
        }
    }
}

#[test]
fn checks_every_branch_option_and_condition_bit() {
    for option in 0..32 {
        for bit in 0..32 {
            let mut words = WORDS;
            words[1] = 0x4000_000c | (option << 21) | (bit << 16);
            let result = Region::decode(PC, words);
            if matches!(option, 4 | 12) {
                let condition = result
                    .expect("branch on a single condition bit")
                    .condition();
                assert_eq!(condition.mask, 0x8000_0000 >> bit);
                assert_eq!(condition.set, option == 12);
            } else {
                assert_eq!(result, Err(DecodeError::UnsupportedInstruction));
            }
        }
    }
}

#[test]
fn accepts_extreme_signed_displacements_and_shared_successors() {
    let mut words = WORDS;
    words[1] = 0x4080_8000;
    words[3] = 0x4a00_0000;
    let back = Region::decode(PC, words).expect("most negative displacements");
    assert_eq!(back.taken().get(), PC + 4 - 0x8000);
    assert_eq!(back.exit().get(), PC + 12 - 0x0200_0000);
    words[1] = 0x4080_7ffc;
    words[3] = 0x49ff_fffc;
    let ahead = Region::decode(PC, words).expect("largest positive displacements");
    assert_eq!(ahead.taken().get(), PC + 4 + 0x7ffc);
    assert_eq!(ahead.exit().get(), PC + 12 + 0x01ff_fffc);
    words[3] = 0x4800_7ff4;
    let shared = Region::decode(PC, words).expect("both blocks can exit to one target");
    assert_eq!(shared.taken(), shared.exit());
}

#[test]
fn accepts_only_the_supported_opcodes_in_each_position() {
    for index in 0..4 {
        for opcode in 0..64 {
            let mut words = WORDS;
            words[index] = (opcode << 26) | (words[index] & 0x03ff_ffff);
            let result = Region::decode(PC, words);
            if matches!((index, opcode), (0, 14) | (1, 16) | (2, 14 | 32) | (3, 18)) {
                assert!(result.is_ok(), "index {index}, opcode {opcode}");
            } else {
                assert_eq!(
                    result,
                    Err(DecodeError::UnsupportedInstruction),
                    "index {index}, opcode {opcode}"
                );
            }
        }
    }
}

#[test]
fn rejects_absolute_branches_and_links() {
    for index in [1, 3] {
        for flags in 1..=3 {
            let mut words = WORDS;
            words[index] |= flags;
            assert_eq!(
                Region::decode(PC, words),
                Err(DecodeError::UnsupportedInstruction)
            );
        }
    }
}

#[test]
fn rejects_all_internal_targets() {
    for offset in [0_u32, 4, 8, 12] {
        let mut words = WORDS;
        words[1] = 0x4182_0000 | (offset.wrapping_sub(4) & 0xfffc);
        assert_eq!(Region::decode(PC, words), Err(DecodeError::InternalTarget));
        let mut words = WORDS;
        words[3] = 0x4800_0000 | (offset.wrapping_sub(12) & 0x03ff_fffc);
        assert_eq!(Region::decode(PC, words), Err(DecodeError::InternalTarget));
    }
}

#[test]
fn rejects_unaligned_entries_and_wrapping_ranges_or_targets() {
    for offset in 1..4 {
        assert_eq!(
            Region::decode(PC + offset, WORDS),
            Err(DecodeError::UnalignedEntry)
        );
    }
    for (pc, conditional, branch) in [
        (0xffff_fff0, 0x4080_fff8, 0x4bff_fff0), // end of source range
        (0, 0x4080_fff8, 0x4800_0004),           // conditional underflow
        (0, 0x4080_000c, 0x4bff_fff0),           // unconditional underflow
        (0xffff_ffec, 0x4080_0010, 0x4bff_fff0), // conditional overflow
        (0xffff_ffec, 0x4080_000c, 0x4800_0008), // unconditional overflow
    ] {
        let words = [WORDS[0], conditional, WORDS[2], branch];
        assert_eq!(Region::decode(pc, words), Err(DecodeError::AddressOverflow));
    }
}
