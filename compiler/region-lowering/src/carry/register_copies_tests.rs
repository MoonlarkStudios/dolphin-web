// SPDX-License-Identifier: GPL-2.0-or-later
extern crate alloc;

use super::register_copies;

const LOCALS: &[u8] = &[1, 39, 0x7f];
const R0: &[u8] = &[0x20, 0, 0x28, 2, 20, 0x21, 8];
const R31: &[u8] = &[0x20, 0, 0x28, 2, 0x90, 1, 0x21, 39];
const STORE: &[u8] = &[0x20, 0, 0x20, 39, 0x36, 2, 0x90, 1];
const END: &[u8] = &[0x41, 0, 0x0b];
const LOAD: u32 = 1 << 31;

#[test]
fn splits_on_direction_and_repeat_and_keeps_nested_copies() {
    let code = [LOCALS, R0, R31, STORE, STORE, &[2, 0x40], R0, &[0x0b], END].concat();
    let mut records = [0; 8];
    assert_eq!(register_copies(&code, &mut records), Some(4));
    assert_eq!(
        records,
        [
            LOAD | 3,
            0x8000_0001,
            18,
            1 << 31,
            26,
            1 << 31,
            LOAD | 36,
            1
        ]
    );
    assert_eq!(register_copies(&code, &mut records[..7]), None);
}

#[test]
fn final_get_of_the_state_pointer_does_not_hide_a_complete_run() {
    let code = [LOCALS, R31, &[0x20, 0, 0x0b]].concat();
    let mut records = [0; 2];
    assert_eq!(register_copies(&code, &mut records), Some(1));
    assert_eq!(records, [LOAD | 3, 1 << 31]);
}

#[test]
fn refuses_reassigned_state_and_invalid_tails_even_after_a_copy() {
    for tail in [
        &[0x20, 0, 0x21, 0, 0x41, 0, 0x0b][..],
        &[0x20, 0, 0x22, 0x80, 0, 0x0b],
        &[0x20, 0, 0x28, 2, 0x80],
        &[0x20, 0, 0x0b, 0x01],
        &[0xff, 0x0b],
        &[],
    ] {
        let code = [LOCALS, R0, tail].concat();
        assert_eq!(register_copies(&code, &mut [0; 2]), None);
    }
}

#[test]
fn ignores_padded_or_mismatched_copies_and_refuses_an_empty_result() {
    let wrong = &[0x20, 0, 0x28, 2, 20, 0x21, 9][..];
    let padded = &[0x20, 0, 0x28, 2, 0x94, 0, 0x21, 8][..];
    let code = [LOCALS, wrong, padded, END].concat();
    assert_eq!(register_copies(&code, &mut [0; 4]), None);
}
