// SPDX-License-Identifier: GPL-2.0-or-later
use super::{Body, CapacityError, load_double, load_pair, store_double, store_pair, store_word};

type Emit = fn(&mut Body<'_>, u8) -> Result<(), CapacityError>;

// All five operations must propagate short buffers, including truncation
// in a shuffle immediate or in the final memory instruction.
fn check(emit: Emit, register: u8, verify: impl FnOnce(&[u8])) {
    let mut scratch = [0xcc; 256];
    let mut body = Body::new(&mut scratch);
    emit(&mut body, register).unwrap();
    let len = body.len();
    verify(&scratch[..len]);
    for capacity in 0..len {
        assert!(emit(&mut Body::new(&mut scratch[..capacity]), register).is_err());
    }
    let mut body = Body::new(&mut scratch[..len]);
    emit(&mut body, register).unwrap();
    assert_eq!(body.len(), len);
    assert_eq!(scratch[len], 0xcc);
}

fn position(code: &[u8], expected: &[u8]) -> usize {
    code.windows(expected.len())
        .position(|s| s == expected)
        .unwrap()
}

#[test]
fn nonfinite_leaves_after_write_and_only_nan_rereads_both_words() {
    check(load_pair, 97, |code| {
        assert!(code.starts_with(&[0x22, 1, 0xfd, 0x5d, 0, 0]));
        let nonfinite = position(
            code,
            &[
                0x41, 0xff, 0xff, 0xff, 0xfb, 7, 0xfd, 0x11, 0xfd, 0x3b, 0x21, 60,
            ],
        );
        let nan = position(
            code,
            &[
                0x41, 0x80, 0x80, 0x80, 0xfc, 7, 0xfd, 0x11, 0xfd, 0x3b, 0xfd, 0x53, 4, 0x40,
            ],
        );
        let reread = position(code, &[0x20, 1, 0x28, 0, 0, 0xad, 0x20, 1, 0x28, 0, 4]);
        assert!(nonfinite < nan && nan < reread);
        assert!(code.ends_with(&[0x21, 97, 0x0c, 1, 0x0b, 0x20, 59, 0xfd, 0x5f, 0x21, 97]));
    });
}

#[test]
fn reconstructs_negative_signaling_and_quiet_nan_payloads() {
    check(load_pair, 66, |code| {
        let shuffle = position(code, &[0xfd, 0x0d, 8, 9, 10, 11]);
        let lanes = &code[shuffle + 2..shuffle + 18];
        let mut words = [0_u8; 16];
        words[..4].copy_from_slice(&0xff81_2345_u32.to_le_bytes());
        words[4..8].copy_from_slice(&0xffc1_2345_u32.to_le_bytes());
        for (lane, result) in lanes
            .chunks_exact(8)
            .zip([0xfff0_2468_a000_0000, 0xfff8_2468_a000_0000])
        {
            let x = u64::from_le_bytes(core::array::from_fn(|i| words[usize::from(lane[i])]));
            assert_eq!((x >> 3) | (x & 0xf000_0000_0000_0000), result);
        }
        assert!(code[shuffle + 18..].starts_with(&[
            0x22, 59, 0x41, 3, 0xfd, 0xcd, 1, 0x20, 59, 0x41, 0x80, 0x80, 0x80, 0x80, 0x7f, 0xfd,
            0x11, 0xfd, 0x4e, 0xfd, 0x50, 0xfd, 0x50
        ]));
    });
}

#[test]
fn truncates_raw_lanes_and_selects_sign_only_through_exponent_896() {
    check(store_pair, 125, |code| {
        let shifts = code
            .windows(7)
            .filter(|s| s[..3] == [0x20, 125, 0x41] && s[4..] == [0xfd, 0xcd, 1])
            .map(|s| s[3]);
        assert!(shifts.eq([32, 29, 32, 52]));
        assert!(code.ends_with(&[
            0x41, 0x80, 7, 0xfd, 0x11, 0xfd, 0x3b, 0xfd, 0x52, 0x22, 59, 0x20, 59, 0xfd, 0x0d, 3,
            2, 1, 0, 11, 10, 9, 8, 0, 1, 2, 3, 4, 5, 6, 7, 0xfd, 0x5b, 0, 0, 0,
        ]));
    });
}

#[test]
fn preserves_high_lane_and_dolphin_double_access_order() {
    check(load_double, 67, |code| {
        assert_eq!(
            code,
            &[
                0x21, 1, 0x20, 1, 0x28, 0, 4, 0xad, 0x20, 1, 0x28, 0, 0, 0xad, 0x42, 32, 0x86,
                0x84, 0xfd, 0x12, 0x20, 67, 0xfd, 0x0d, 3, 2, 1, 0, 7, 6, 5, 4, 24, 25, 26, 27, 28,
                29, 30, 31, 0x21, 67,
            ]
        )
    });
    check(store_double, 68, |code| {
        assert_eq!(
            code,
            &[
                0x22, 1, 0x20, 68, 0x20, 68, 0xfd, 0x0d, 7, 6, 5, 4, 3, 2, 1, 0, 8, 9, 10, 11, 12,
                13, 14, 15, 0x22, 59, 0xfd, 0x1b, 0, 0x36, 0, 0, 0x20, 1, 0x20, 59, 0xfd, 0x1b, 1,
                0x36, 0, 4,
            ]
        )
    });
}

#[test]
fn stores_word_as_four_unaligned_bytes() {
    check(store_word, 39, |code| {
        assert_eq!(
            code,
            &[
                0x20, 39, 0x41, 8, 0x77, 0x41, 0xff, 0x81, 0xfc, 7, 0x71, 0x20, 39, 0x41, 8, 0x78,
                0x41, 0x80, 0xfe, 0x83, 0x78, 0x71, 0x72, 0x36, 0, 0,
            ]
        )
    });
}
