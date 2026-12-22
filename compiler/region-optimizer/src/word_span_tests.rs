// SPDX-License-Identifier: GPL-2.0-or-later
use super::WordSpan;

const fn d(op: u32, rt_rs: u32, ra: u32, displacement: i16) -> u32 {
    (op << 26) | (rt_rs << 21) | (ra << 16) | displacement as u16 as u32
}

const LOAD: u32 = d(32, 0, 7, -4);
const STORE: u32 = d(36, 0, 7, -4);
const ADD: u32 = d(14, 3, 7, 1);

#[test]
fn counts_mixed_accesses_through_the_last_eligible_word() {
    let words = [
        LOAD,
        STORE,
        ADD,
        d(24, 7, 3, 8), // ori r3,r7,8
        d(36, 7, 7, 8), // store the unchanged base
        d(32, 3, 7, 8),
        d(36, 3, 7, -8),
        d(31, 7, 3, 444 << 1), // or r3,r7,r0
        LOAD,
        ADD,
        ADD,
    ];
    let span = WordSpan::prefix(&words).unwrap();
    assert_eq!(span.length(), 9);
    assert_eq!(span.accesses(), 6);
    assert_eq!(span.loads(), 3);
    assert_eq!(span.adjacent(), 3);
    assert_eq!(span.base().index(), 7);
    assert_eq!(span.minimum(), -8);
    assert_eq!(span.span(), 20);
}

#[test]
fn permits_one_access_but_never_skips_to_find_it() {
    assert_eq!(WordSpan::prefix(&[]), None);
    assert_eq!(WordSpan::prefix(&[ADD, LOAD]), None);
    for word in [LOAD, STORE] {
        let span = WordSpan::prefix(&[word, ADD]).unwrap();
        assert_eq!(span.length(), 1);
        assert_eq!(span.accesses(), 1);
        assert_eq!(span.loads(), usize::from(word == LOAD));
        assert_eq!(span.adjacent(), 1);
        assert_eq!(span.span(), 4);
    }
}

#[test]
fn requires_matching_residues_even_when_the_lowest_displacement_changes() {
    for residue in 0..4 {
        let low = i16::MIN + residue;
        let high = 32764 + residue;
        let words = [
            d(32, 2, 7, high),
            d(36, 3, 7, low),
            d(32, 4, 7, residue - 4),
            d(36, 5, 7, residue + 1),
            d(32, 6, 7, residue),
        ];
        let span = WordSpan::prefix(&words).unwrap();
        assert_eq!(span.length(), 3);
        assert_eq!(span.minimum(), low);
        assert_eq!(span.span(), 65536);
    }
}

#[test]
fn stops_before_base_writes_and_unsupported_effects() {
    for barrier in [
        d(32, 7, 7, 0), // lwz replacing its own base
        d(32, 3, 0, 0), // literal zero address base
        d(36, 3, 0, 0),
        d(33, 3, 7, 4),              // lwzu
        d(37, 3, 7, 4),              // stwu
        d(14, 7, 0, 1),              // addi replacing r7
        d(24, 3, 7, 1),              // ori replacing r7
        d(31, 3, 7, 444 << 1),       // or replacing r7
        d(31, 3, 4, (444 << 1) | 1), // or. records CR0
        d(11, 0, 7, 0),              // cmpi
        0x7c68_02a6,                 // mflr r3
        0x7c69_03a6,                 // mtctr r3
        0x4e80_0020,                 // blr
    ] {
        assert_eq!(WordSpan::prefix(&[barrier, LOAD]), None);
        assert_eq!(
            WordSpan::prefix(&[STORE, ADD, barrier, LOAD]),
            WordSpan::prefix(&[STORE])
        );
    }
}

#[test]
fn a_new_base_starts_a_separate_span() {
    let other = d(32, 3, 8, 0);
    let span = WordSpan::prefix(&[LOAD, ADD, other, STORE]).unwrap();
    assert_eq!(span.length(), 1);
    assert_eq!(WordSpan::prefix(&[other]).unwrap().base().index(), 8);
}

#[test]
fn checks_the_whole_input_bound_before_selecting_a_prefix() {
    let mut words = [STORE; 265];
    let span = WordSpan::prefix(&words[..264]).unwrap();
    assert_eq!(span.length(), 264);
    assert_eq!(span.adjacent(), 264);
    assert_eq!(span.loads(), 0);
    assert_eq!(WordSpan::prefix(&words), None);
    words[1] = 0x4e80_0020;
    assert_eq!(WordSpan::prefix(&words), None);
}
