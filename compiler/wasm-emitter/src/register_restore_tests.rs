// SPDX-License-Identifier: GPL-2.0-or-later
use super::emit_register_restore;

const PC: u32 = 0x8000_1000;
const GQR: u32 = 0x7c10_e3a6; // mtspr GQR0, r0
const CR: u32 = 0x7c08_1120; // mtcrf 0x81, r0
const LMW: u32 = (46 << 26) | (13 << 21) | (3 << 16);

fn lwz(offset: i16) -> u32 {
    (32 << 26) | (3 << 16) | u32::from(offset as u16)
}

fn occurrences(bytes: &[u8], pattern: &[u8]) -> usize {
    bytes
        .windows(pattern.len())
        .filter(|b| *b == pattern)
        .count()
}

#[test]
fn guard_the_entire_window_and_rejoin_before_the_original_charge() {
    let mut bytes = [0; 4096];
    let words = [LMW, lwz(-4), GQR, lwz(4)];
    let mut calls = [0; 3];
    let code = emit_register_restore(&words, PC, 15, true, &mut bytes, &mut calls).unwrap();
    let guard = &bytes[..code.hot];
    assert!(guard.starts_with(&[2, 0x40, 2, 0x40]));
    assert!(guard.ends_with(&[
        0x20, 0, 0x28, 2, 0xe0, 5, 0x41, 0x31, 0x71, 0x41, 0x30, 0x47, 0x0d, 0, // IR, DR, LE
        0x20, 0, 0x28, 2, 0xec, 5, 0x41, 0xa8, 1, 0x71, 0x0d, 0, // pending faults
        0x20, 0, 0x28, 2, 0xe0, 5, 0x41, 0x80, 0x80, 1, 0x71, 0x0d, 0, // PR
        0x20, 0, 0x28, 2, 32, 0x41, 0xfc, 0xff, 0xff, 0xff, 7, 0x6a, 0x22, 1, // bias r3 - 4
        0x41, 2, 0x78, 0x41, 0xec, 0xff, 0xff, 2, 0x4b, 0x0d, 0, // room for 80 bytes
    ]));
    assert_eq!(code.heap, code.hot + 1);
    let fast = &bytes[code.hot..code.fallback];
    assert!(fast.starts_with(&[0x41, 128, 128, 128, 128, 0, 0x20, 1, 0x6a, 0x21, 1]));
    assert!(fast.ends_with(&[
        0x20, 0, 0x20, 3, 0x36, 2, 20, // publish the last load to r0
        0x0c, 1, 0x0b, // br $done, end $original
    ]));
    assert_eq!(occurrences(fast, &[0x20, 0, 0x20, 3, 0x36, 2, 0x80, 35]), 1);
}

#[test]
fn ordered_word_reads_only_with_scalar_remainders_and_no_extra_reads_in_gaps() {
    for count in 1..=28 {
        let multiple = (46 << 26) | ((32 - count) << 21) | (3 << 16);
        let words = [multiple, lwz(300), GQR, lwz(300)];
        for simd in [false, true] {
            let mut bytes = [0; 4096];
            let code =
                emit_register_restore(&words, PC, 15, simd, &mut bytes, &mut [0; 3]).unwrap();
            let fast = &bytes[code.hot..code.fallback];
            let packed = if simd { count / 4 * 4 } else { 0 };
            let mut rest = fast;
            for i in 0..count {
                let offset = (i * 4) as u8;
                let lane = (i % 4) as u8;
                let pattern = if i >= packed {
                    &[0x20, 1, 0x28, 2, offset][..]
                } else if lane == 0 {
                    &[0xfd, 0x5c, 2, offset][..]
                } else {
                    &[0xfd, 0x56, 2, offset, lane][..]
                };
                let index = rest
                    .windows(pattern.len())
                    .position(|b| b == pattern)
                    .unwrap();
                rest = &rest[index + pattern.len()..];
            }
            assert_eq!(
                occurrences(fast, &[0x20, 1, 0x28, 2]),
                (count - packed + 2) as usize
            );
            assert_eq!(occurrences(rest, &[0x20, 1, 0x28, 2, 0xac, 2]), 2);
            assert_eq!(occurrences(fast, &[0xfd, 0x0b, 2]), packed as usize / 4);
            assert_eq!(occurrences(fast, &[0xfd, 0x0d]), packed as usize / 4);
            assert_eq!(occurrences(fast, &[0xfd, 0x00]), 0); // no v128.load
        }
    }
}

#[test]
fn the_short_entry_has_no_multiple_load_and_writes_only_selected_cr_fields() {
    let mut bytes = [0; 1024];
    let mut calls = [0; 2];
    let words = [lwz(4), GQR, lwz(0), CR, lwz(-4)];
    let code = emit_register_restore(&words, PC, 6, true, &mut bytes, &mut calls).unwrap();
    let fast = &bytes[code.hot..code.fallback];
    assert_eq!(occurrences(fast, &[0x20, 1, 0x28, 2]), 3);
    for field in 0..8 {
        for half in [0, 4] {
            let offset = 0xa0 + field * 8 + half;
            assert_eq!(
                occurrences(fast, &[0x36, 2, offset, 5]),
                usize::from(field == 0 || field == 7)
            );
        }
    }
    let mut scalar = [0; 1024];
    let other = emit_register_restore(&words, PC, 6, false, &mut scalar, &mut calls).unwrap();
    assert_eq!(code, other);
    assert_eq!(bytes, scalar);
}

#[test]
fn every_interpreted_op_can_halt_before_the_next_one_with_its_own_charge() {
    let mut bytes = [0; 4096];
    let mut calls = [0; 5];
    let words = [LMW, lwz(-20), CR, lwz(-4), GQR, lwz(4)];
    let code = emit_register_restore(&words, PC, 17, true, &mut bytes, &mut calls).unwrap();
    assert_eq!(code.calls, 5);
    assert!(bytes[code.fallback..].starts_with(&[
        0x20, 0, 0x28, 2, 0xe0, 5, 0x41, 0x80, 0x80, 1, 0x71, 0x45, 0x45, // PR
        0x20, 0, 0x28, 2, 0xec, 5, 0x41, 0xa8, 1, 0x71, 0x45, 0x71, 4, 0x40, // no fault
    ]));
    let mut next = code.fallback;
    for (call, charge) in calls.into_iter().zip([11, 12, 13, 14, 16]) {
        let at = call as usize;
        assert!(at > next);
        assert_eq!(
            &bytes[at - 3..at + 12],
            &[
                0x41, charge, 0x10, 128, 128, 128, 128, 0, 4, 0x40, 0x41, 2, 0x0f, 0x0b, 0x20,
            ]
        );
        next = at + 12;
    }
    assert_eq!(&bytes[code.length - 2..code.length], &[0, 0x0b]);
}

#[test]
fn reject_wrong_charge_invalid_pc_and_short_output_or_import_buffers() {
    let words = [lwz(-4), GQR, lwz(4)];
    let mut bytes = [0xa5; 1024];
    let mut calls = [0; 2];
    let code = emit_register_restore(&words, PC, 4, false, &mut bytes, &mut calls).unwrap();
    assert_eq!(bytes[code.length], 0xa5);
    for (pc, cycles) in [(PC, 3), (PC, 5), (PC + 1, 4), (u32::MAX - 7, 4)] {
        assert_eq!(
            emit_register_restore(&words, pc, cycles, false, &mut bytes, &mut calls),
            None
        );
    }
    assert_eq!(
        emit_register_restore(&words, PC, 4, false, &mut bytes, &mut calls[..1]),
        None
    );
    for n in 0..code.length {
        assert_eq!(
            emit_register_restore(&words, PC, 4, false, &mut bytes[..n], &mut calls),
            None
        );
    }
    assert_eq!(
        emit_register_restore(&words, PC, 4, false, &mut bytes[..code.length], &mut calls),
        Some(code)
    );
}
