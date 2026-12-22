// SPDX-License-Identifier: GPL-2.0-or-later
use super::{SaveOp, SaveSource};
use crate::Register;

fn read(destination: u32, xo: u32, operands: u32) -> u32 {
    (31 << 26) | (destination << 21) | (operands << 11) | (xo << 1)
}

#[test]
fn decodes_only_supported_special_registers_with_the_correct_half_order() {
    for spr in 0..1024 {
        let source = match spr {
            1 => Some(SaveSource::Xer),
            8 => Some(SaveSource::Lr),
            9 => Some(SaveSource::Ctr),
            912..=919 => Some(SaveSource::Gqr((spr - 912) as u8)),
            _ => None,
        };
        for dst in 0..32 {
            let word = read(dst, 339, ((spr & 31) << 5) | (spr >> 5));
            let expected = source.map(|source| SaveOp::Read {
                destination: Register::target(dst << 21),
                source,
            });
            assert_eq!(SaveOp::decode(word), expected);
            assert_eq!(SaveOp::decode(word | 1), None);
        }
    }
}

#[test]
fn state_reads_reject_reserved_fields_record_bits_and_other_extended_operations() {
    for (xo, source) in [(19, SaveSource::Cr), (83, SaveSource::Msr)] {
        for dst in 0..32 {
            let word = read(dst, xo, 0);
            let op = SaveOp::Read {
                destination: Register::target(dst << 21),
                source,
            };
            assert_eq!(SaveOp::decode(word), Some(op));
            assert_eq!(SaveOp::decode(word | 1), None);
        }
        for operands in 1..1024 {
            assert_eq!(SaveOp::decode(read(3, xo, operands)), None);
        }
    }
    for xo in 0..1024 {
        let decoded = SaveOp::decode(read(1, xo, 0));
        assert_eq!(decoded.is_some(), matches!(xo, 19 | 83));
    }
}

#[test]
fn preserves_signed_store_fields_and_accepts_register_zero_as_data_only() {
    for op in [36, 47] {
        for source in 0..32 {
            for base in 0..32 {
                for displacement in [i16::MIN, -1, 0, i16::MAX] {
                    let word =
                        (op << 26) | (source << 21) | (base << 16) | u32::from(displacement as u16);
                    let expected = (base != 0).then_some(SaveOp::Store {
                        source: Register::target(source << 21),
                        base: Register::target(base << 21),
                        displacement,
                        multiple: op == 47,
                    });
                    assert_eq!(SaveOp::decode(word), expected);
                }
            }
        }
    }
}

#[test]
fn accepts_only_the_plain_return_and_expected_primary_forms() {
    const RETURN: u32 = 0x4e80_0020;
    assert_eq!(SaveOp::decode(RETURN), Some(SaveOp::Return));
    for bit in 0..26 {
        assert_eq!(SaveOp::decode(RETURN ^ (1 << bit)), None);
    }
    for op in 0..64 {
        let word = (op << 26) | (1 << 16) | 4;
        assert_eq!(SaveOp::decode(word).is_some(), matches!(op, 14 | 36 | 47));
    }
}
