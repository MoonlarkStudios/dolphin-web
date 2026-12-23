// SPDX-License-Identifier: GPL-2.0-or-later
use super::{MAX_BYTES, MAX_DEPTH, Op, instructions};

fn rejected(code: &[u8]) {
    if let Some(mut ops) = instructions(code) {
        assert!(ops.any(|op| op.is_err()), "accepted {code:x?}");
        assert_eq!(ops.next(), None);
    }
}

#[test]
fn real_frame_and_padded_relocations_keep_byte_offsets() {
    let code = [
        // The 65 locals of a fragment with an MSR guard.
        9, 3, 0x7f, 2, 0x7e, 1, 0x7c, 1, 0x7f, 32, 0x7f, 16, 0x7c, 3, 0x7f, 4, 0x7b, 3, 0x7f, 0x20,
        0, 0x28, 2, 0x8c, 0x01, 0x21, 38, 0x22, 65, 0x41, 0x80, 0x80, 0x80, 0x80, 0x78, 0x36, 2,
        0xff, 0xff, 0xff, 0xff, 0x0f, 0x10, 0x80, 0x80, 0x80, 0x80, 0, 0x12, 0x80, 0x80, 0x80,
        0x80, 0, 0x0b,
    ];
    let mut ops = instructions(&code).unwrap();
    for (start, end, opcode, argument) in [
        (19, 21, 0x20, 0),
        (21, 25, 0x28, 140),
        (25, 27, 0x21, 38),
        (27, 29, 0x22, 65),
        (29, 35, 0x41, 0x8000_0000),
        (35, 42, 0x36, u32::MAX),
        (42, 48, 0x10, 0),
        (48, 54, 0x12, 0),
        (54, 55, 0x0b, 0),
    ] {
        assert_eq!(
            ops.next(),
            Some(Ok(Op {
                start,
                end,
                opcode,
                argument
            }))
        );
    }
    assert_eq!(ops.next(), None);
    for end in 0..code.len() {
        rejected(&code[..end]);
    }
}

#[test]
fn swapped_load_immediates_are_bounded_by_the_access_width_and_lane_count() {
    let code = [0, 0xfd, 0x5c, 2, 0, 0xfd, 0x80, 2, 0xfd, 0x1b, 3, 0x0b];
    let mut ops = instructions(&code).unwrap();
    for end in [5, 8, 11, 12] {
        assert_eq!(ops.next().unwrap().unwrap().end, end);
    }
    assert_eq!(ops.next(), None);
    for (at, value) in [(3, 3), (10, 4)] {
        let mut invalid = code;
        invalid[at] = value;
        rejected(&invalid);
    }
    for end in 0..code.len() {
        rejected(&code[..end]);
    }
}

#[test]
fn signed_constant_bits_include_sign_extension() {
    for (bytes, value) in [
        (&[0x7f][..], u32::MAX),
        (&[0xbf, 0x7f], (-65i32) as u32),
        (&[0xff, 0xff, 0xff, 0xff, 0x07], i32::MAX as u32),
        (&[0xff, 0xff, 0xff, 0xff, 0x7f], u32::MAX),
    ] {
        let mut code = [0, 0x41, 0, 0, 0, 0, 0, 0x0b];
        code[2..2 + bytes.len()].copy_from_slice(bytes);
        let op = instructions(&code).unwrap().next().unwrap().unwrap();
        assert_eq!(op.argument, value);
        assert_eq!(op.end, 2 + bytes.len());
    }
}

#[test]
fn reject_overlong_and_out_of_range_immediates() {
    for code in [
        &[0, 0x10, 0x80, 0x80, 0x80, 0x80, 0x10, 0x0b][..],
        &[0, 0x12, 0x80, 0x80, 0x80, 0x80, 0x80, 0, 0x0b],
        &[0, 0x41, 0x80, 0x80, 0x80, 0x80, 8, 0x0b],
        &[0, 0x41, 0x80, 0x80, 0x80, 0x80, 0x77, 0x0b],
        &[
            0, 0x42, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 1, 0x0b,
        ],
        &[0, 0x28, 3, 0, 0x0b],
        &[0, 0x20, 1, 0x0b],
        &[1, 1, 0x40, 0x0b],
        &[1, 0xff, 0xff, 0xff, 0xff, 0x0f, 0x7f, 0x0b],
    ] {
        rejected(code);
    }
}

#[test]
fn control_depth_and_else_ownership() {
    let code = [
        0, 2, 0x40, 3, 0x40, 4, 0x40, 0x0e, 2, 0, 1, 3, 0x05, 0x0d, 2, 0x0b, 0x0b, 0x0b, 0x0b,
    ];
    assert!(instructions(&code).unwrap().all(|op| op.is_ok()));
    for code in [
        &[0, 0x0b, 0x0b][..],
        &[0, 2, 0x40, 0x0b],
        &[0, 3, 0x40, 5, 0x0b, 0x0b],
        &[0, 4, 0x40, 5, 5, 0x0b, 0x0b],
        &[0, 0x0c, 1, 0x0b],
        &[0, 0x0e, 1, 0, 1, 0x0b],
        &[0, 0x0e, 0xff, 0xff, 0xff, 0xff, 0x0f, 0x0b],
    ] {
        rejected(code);
    }
}

#[test]
fn consume_embedded_opcode_bytes_in_floats_vectors_and_lanes() {
    let code = [
        0, 0x43, 0x28, 2, 20, 0x0b, 0x44, 0x20, 0, 0x28, 2, 20, 0x21, 8, 0x0b, 0xfd, 0x5d, 0, 0x28,
        0xfd, 0x0d, 3, 2, 1, 0, 7, 6, 5, 4, 11, 10, 9, 8, 0, 1, 2, 3, 0xfd, 0x87, 2, 0xfd, 0x5b, 0,
        0, 1, 0xfd, 0x21, 0, 0xfc, 2, 0x0b,
    ];
    let mut ops = instructions(&code).unwrap();
    for end in [6, 15, 19, 37, 40, 45, 48, 50, 51] {
        assert_eq!(ops.next().unwrap().unwrap().end, end);
    }
    assert_eq!(ops.next(), None);
    for end in 0..code.len() {
        rejected(&code[..end]);
    }
    let mut bad = code;
    bad[21] = 32;
    rejected(&bad);
    rejected(&[0, 0xfd, 0x5b, 0, 0, 2, 0x0b]);
    rejected(&[0, 0xfd, 0xff, 0x7f, 0x0b]);
    rejected(&[0, 0xfc, 8, 0x0b]);
    rejected(&[0, 0xff, 0x0b]);
}

#[test]
fn bounded_input_and_control_stack() {
    static TOO_LARGE: [u8; MAX_BYTES + 1] = [0; MAX_BYTES + 1];
    assert!(instructions(&TOO_LARGE).is_none());
    let mut nested = [0x0b; 3 * MAX_DEPTH + 2];
    nested[0] = 0;
    for block in nested[1..=2 * MAX_DEPTH].chunks_exact_mut(2) {
        block.copy_from_slice(&[2, 0x40]);
    }
    rejected(&nested);
}
