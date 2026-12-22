// SPDX-License-Identifier: GPL-2.0-or-later
use super::{Vocabulary, classify};

const PC: u32 = 0x8000_1000;
const ADDI: u32 = 0x3863_0001;
const BLR: u32 = 0x4e80_0020;

#[test]
fn checks_alignment_length_and_exclusive_end() {
    assert_eq!(classify(PC, &[]), None);
    assert_eq!(classify(PC + 2, &[ADDI]), None);
    let words = [ADDI; 4097];
    assert_eq!(classify(PC, &words), None);
    let last = 0xffff_bffc;
    assert_eq!(classify(last, &words[..4096]), Some(Vocabulary::Immediate));
    assert_eq!(classify(last + 4, &words[..4096]), None);
}

#[test]
fn direct_requires_the_exact_integer_region() {
    let words = [ADDI, 0x4182_000c, ADDI, 0x4bff_fff0];
    assert_eq!(classify(PC, &words), Some(Vocabulary::Direct));
    assert_eq!(classify(0, &words), Some(Vocabulary::Immediate)); // wrapping target
    let [a, bc, b, jump] = words;
    for (input, expected) in [
        ([a, bc, 0x8063_0000, jump], Vocabulary::Memory), // decoded lwz
        ([a, bc, b, 0x4800_0000], Vocabulary::Immediate), // self edge
        ([a, bc, b, jump | 1], Vocabulary::Control),      // bl
        ([a, bc | 2, b, jump], Vocabulary::Control),      // bca
        ([a, bc, b, BLR], Vocabulary::Return),
    ] {
        assert_eq!(classify(PC, &input), Some(expected));
    }
}

#[test]
fn counts_every_word_including_unreachable_suffixes() {
    let words = [
        ADDI,
        BLR,
        0x2c83_0001,
        0x8063_0000,
        0x4200_fff0,
        0x9421_fff0,
        0xc021_0004,
        0xe021_0004,
        0x4400_0002,
    ];
    let levels = [
        Vocabulary::Immediate,
        Vocabulary::Return,
        Vocabulary::Compare,
        Vocabulary::Memory,
        Vocabulary::Control,
        Vocabulary::Integer,
        Vocabulary::Floating,
        Vocabulary::Paired,
        Vocabulary::Other,
    ];
    assert_eq!(Vocabulary::Direct as u32, 1);
    for (i, expected) in levels.into_iter().enumerate() {
        assert_eq!(expected as usize, i + 2);
        assert_eq!(classify(PC, &words[..=i]), Some(expected));
        assert_eq!(classify(PC, &[words[i], ADDI]), Some(expected));
    }
}

#[test]
fn separates_simple_branches_from_counter_and_link_register_operations() {
    for bo in 0..32 {
        let expected = if matches!(bo, 4 | 12) {
            Vocabulary::Immediate
        } else {
            Vocabulary::Control
        };
        assert_eq!(classify(PC, &[0x4000_0000 | (bo << 21)]), Some(expected));
    }
    for word in [BLR | 1, 0x4e80_0420, 0x7c08_02a6, 0x7c09_03a6] {
        assert_eq!(classify(PC, &[word]), Some(Vocabulary::Control));
    }
    for word in [0x4c00_0420, 0x7c01_02a6, 0x7c08_0aa6, 0x4c00_0064] {
        assert_eq!(classify(PC, &[word]), Some(Vocabulary::Other));
    }
}

#[test]
fn comparisons_require_32_bit_forms() {
    for word in [0x2800_0001, 0x2c00_ffff, 0x7c00_0000, 0x7c00_0040] {
        assert_eq!(classify(PC, &[word | (7 << 23)]), Some(Vocabulary::Compare));
        for bit in [21, 22] {
            assert_eq!(classify(PC, &[word | (1 << bit)]), Some(Vocabulary::Other));
        }
    }
    assert_eq!(classify(PC, &[0x7c00_0001]), Some(Vocabulary::Other));
}

#[test]
fn uses_each_subtables_opcode_width() {
    for (primary, xo, expected) in [
        (31, 23, Vocabulary::Integer),   // lwzx
        (31, 535, Vocabulary::Floating), // lfsx
        (31, 778, Vocabulary::Integer),  // addo
        (31, 20, Vocabulary::Other),     // lwarx
        (63, 264, Vocabulary::Floating), // fabs
        (63, 711, Vocabulary::Other),    // mtfsf
        (4, 624, Vocabulary::Paired),    // ps_merge11
        (4, 1014, Vocabulary::Other),    // dcbz_l
    ] {
        assert_eq!(classify(PC, &[(primary << 26) | (xo << 1)]), Some(expected));
    }
    for register in 0..32 {
        for primary in [59, 63] {
            let fmadd = (primary << 26) | (register << 6) | (29 << 1);
            assert_eq!(classify(PC, &[fmadd]), Some(Vocabulary::Floating));
        }
        let ps_mul = (4 << 26) | (register << 6) | (25 << 1);
        assert_eq!(classify(PC, &[ps_mul]), Some(Vocabulary::Paired));
    }
}
