// SPDX-License-Identifier: GPL-2.0-or-later
use super::{RestoreOp, RestoreTarget};
use crate::Register;

#[test]
fn only_word_loads_without_address_update_and_with_a_real_base() {
    for first in 0..32 {
        for address in 0..32 {
            for displacement in [i16::MIN, -1, 0, i16::MAX] {
                for major in [32, 33, 46, 47] {
                    let word = (major << 26)
                        | (first << 21)
                        | (address << 16)
                        | u32::from(displacement as u16);
                    let expected =
                        (address != 0 && matches!(major, 32 | 46)).then_some(RestoreOp::Load {
                            destination: Register::target(first << 21),
                            base: Register::target(address << 21),
                            displacement,
                            multiple: major == 46,
                        });
                    assert_eq!(RestoreOp::decode(word), expected);
                    if let Some(op) = expected {
                        assert_eq!(op.cycles(), if major == 46 { 11 } else { 1 });
                    }
                }
            }
        }
    }
}

#[test]
fn accept_only_canonical_mtspr_to_gqrs_lr_or_ctr() {
    for spr in 0..1024 {
        let target = match spr {
            8 => Some(RestoreTarget::Lr),
            9 => Some(RestoreTarget::Ctr),
            912..=919 => Some(RestoreTarget::Gqr((spr - 912) as u8)),
            _ => None,
        };
        for source in 0..32 {
            let word =
                (31 << 26) | (source << 21) | ((spr & 31) << 16) | ((spr >> 5) << 11) | (467 << 1);
            let expected = target.map(|target| RestoreOp::Write {
                source: Register::target(source << 21),
                target,
            });
            assert_eq!(RestoreOp::decode(word), expected);
            assert_eq!(RestoreOp::decode(word | 1), None);
            if let Some(op) = expected {
                assert_eq!(op.cycles(), 2);
            }
        }
    }
}

#[test]
fn retain_the_full_mtcrf_mask_and_refuse_reserved_bits() {
    for source in 0..32 {
        for mask in 0..256 {
            let word = (31 << 26) | (source << 21) | (mask << 12) | (144 << 1);
            let decoded = RestoreOp::decode(word).unwrap();
            assert_eq!(
                decoded,
                RestoreOp::Write {
                    source: Register::target(source << 21),
                    target: RestoreTarget::Cr(mask as u8),
                }
            );
            assert_eq!(decoded.cycles(), 1);
            for reserved in [0, 11, 20] {
                assert_eq!(RestoreOp::decode(word | (1 << reserved)), None);
            }
        }
    }
}
