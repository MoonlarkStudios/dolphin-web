// SPDX-License-Identifier: GPL-2.0-or-later
use super::LoadGroup;

fn lwz(destination: u32, base: u32, displacement: i16) -> u32 {
    (32 << 26) | (destination << 21) | (base << 16) | u32::from(displacement as u16)
}

#[test]
fn keeps_original_order_across_signed_extremes_and_repeated_destinations() {
    let words = [
        lwz(31, 3, 5),
        lwz(0, 3, i16::MAX),
        lwz(31, 3, i16::MIN),
        lwz(1, 3, 5),
    ];
    for n in 2..=4 {
        let group = LoadGroup::decode(&words[..n]).unwrap();
        assert_eq!(group.base().index(), 3);
        assert_eq!(group.loads().len(), n);
        assert_eq!(group.minimum(), if n == 2 { 5 } else { i16::MIN });
        assert_eq!(group.maximum(), i16::MAX);
        for (load, &word) in group.loads().iter().zip(&words) {
            assert_eq!(load.source, Some(group.base()));
            assert_eq!(u32::from(load.destination.index()), (word >> 21) & 31);
            assert_eq!(load.displacement, word as i16);
        }
    }
}

#[test]
fn rejects_literal_bases_base_changes_and_aliases_in_every_position() {
    for base in 0..32 {
        for dest in 0..32 {
            let word = lwz(dest, base, -1);
            assert_eq!(
                LoadGroup::decode(&[word; 2]).is_some(),
                base != 0 && base != dest
            );
        }
    }
    for i in 0..4 {
        for invalid in [lwz(1, 4, 5), lwz(1, 0, 5), lwz(3, 3, 5)] {
            let mut words = [lwz(1, 3, 5); 4];
            words[i] = invalid;
            assert!(LoadGroup::decode(&words).is_none());
        }
    }
}

#[test]
fn refuses_invalid_lengths_and_every_other_primary_opcode() {
    let word = lwz(0, 31, 0);
    for n in [0, 1, 5] {
        assert!(LoadGroup::decode(&[word; 5][..n]).is_none());
    }
    for opcode in 0..64 {
        let other = (opcode << 26) | (word & 0x03ff_ffff);
        assert_eq!(LoadGroup::decode(&[word, other]).is_some(), opcode == 32);
    }
}
