// SPDX-License-Identifier: GPL-2.0-or-later
use super::WordReturn;

// lwz r0,-32768(r31); lwz r31,32767(r31); cmplw r31,r0; beqlr; li r0,-1; blr.
const WORDS: [u32; 6] = [
    0x801f_8000,
    0x83ff_7fff,
    0x7c1f_0040,
    0x4d82_0020,
    0x3800_ffff,
    0x4e80_0020,
];

#[test]
fn decode_both_polarities_and_all_fields_without_special_casing_r0() {
    for field in 0..8 {
        for equal in [true, false] {
            let mut words = WORDS;
            words[2] |= field << 23;
            words[3] |= field << 18;
            if !equal {
                words[3] ^= 8 << 21;
            }
            let path = WordReturn::decode(&words).unwrap();
            let [a, b] = path.loads();
            assert_eq!(a.source, b.source);
            assert_eq!(a.source.unwrap().index(), 31);
            assert_eq!(a.destination.index(), 0);
            assert_eq!(b.destination.index(), 31);
            assert_eq!([a.displacement, b.displacement], [i16::MIN, i16::MAX]);
            assert_eq!(path.operands().map(|reg| reg.index()), [31, 0]);
            assert_eq!(path.field(), field as u8);
            assert_eq!(path.return_on_equal(), equal);
            assert_eq!(path.add().destination.index(), 0);
            assert_eq!(path.add().source, None);
            assert_eq!(path.add().immediate, -1);
        }
    }
}

#[test]
fn allow_overwrites_and_literal_bases_but_refuse_a_dependent_address() {
    let mut words = WORDS;
    words[1] = 0x8000_0008; // r0 is a destination, not a base
    words[2] = 0x7c01_f840; // compare unrelated r1 to r31
    words[4] = 0x3bff_0001; // addi r31,r31,1
    let path = WordReturn::decode(&words).unwrap();
    assert_eq!(path.loads()[1].source, None);
    assert_eq!(path.loads()[0].destination, path.loads()[1].destination);
    assert_eq!(path.operands().map(|r| r.index()), [1, 31]);
    assert_eq!(path.add().source, Some(path.add().destination));
    words[0] = 0x83ff_0000;
    words[1] = WORDS[1]; // now the second address would read a loaded r31
    assert_eq!(WordReturn::decode(&words), None);
}

#[test]
fn refuse_control_side_effects_malformed_compares_and_nearby_shapes() {
    for (i, mask) in [
        (0, 1 << 26),
        (1, 1 << 26), // lwzu
        (2, 1 << 22),
        (2, 1 << 21),
        (2, 1),
        (2, 64), // reserved, L, Rc, signed
        (3, 1 << 18),
        (3, 1 << 16), // wrong field or bit
        (3, 4 << 21),
        (3, 1 << 11),
        (3, 1), // CTR, reserved, link
        (4, 1 << 26),
        (5, 1),
        (5, 0x400),
    ] {
        let mut words = WORDS;
        words[i] ^= mask;
        assert_eq!(WordReturn::decode(&words), None);
    }
    assert_eq!(WordReturn::decode(&WORDS[..5]), None);
    assert_eq!(WordReturn::decode(&[0; 7]), None);
}
