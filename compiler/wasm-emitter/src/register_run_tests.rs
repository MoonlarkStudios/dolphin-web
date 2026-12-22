// SPDX-License-Identifier: GPL-2.0-or-later
use super::{MEM1_BYTES, emit_register_run, emit_register_run_lanes, overlapping_starts};

const PC: u32 = 0x8000_1000;
const BLR: u32 = 0x4e80_0020;

fn access(op: u32, register: u32) -> u32 {
    let displacement = 4 * (register as i32 - 32);
    (op << 26) | (register << 21) | (11 << 16) | (displacement as u16 as u32)
}

#[test]
fn checks_budget_return_and_entire_range_before_the_first_effect() {
    let words = [access(36, 30), access(36, 31), BLR];
    let mut bytes = [0xa5; 512];
    let code = emit_register_run(&words, PC, 1, &mut bytes).unwrap();
    assert_eq!(code.locals, 2);
    assert_eq!(code.heap, code.hot + 1);
    assert_eq!(bytes[code.length], 0xa5);
    assert_eq!(
        &bytes[code.hot..code.heap + 5],
        &[0x41, 128, 128, 128, 128, 0]
    );
    // The complete guard sequence touches only one local, the new base.
    assert_eq!(
        &bytes[..code.hot],
        &[
            2, 0x40, 0x20, 58, 0x41, 1, 0x4c, 0x0d, 0, // signed budget <= singles
            0x20, 0, 0x2d, 0, 0xf5, 5, 0x41, 2, 0x71, 0x0d, 0, // XER.SO
            0x20, 0, 0x28, 2, 0xe0, 5, 0x41, 0x31, 0x71, 0x41, 0x30, 0x47, 0x0d, 0, // MSR
            0x20, 0, 0x28, 2, 0xec, 5, 0x41, 0xa8, 1, 0x71, 0x0d, 0, // pending faults
            0x20, 0, 0x28, 2, 0xe0, 6, 0x41, 0x7c, 0x71, // masked LR
            0x41, 0x80, 0xa0, 0x80, 0x80, 0x78, 0x6b, 0x41, 12, 0x49, 0x0d,
            0, // [PC, PC + 12)
            0x20, 0, 0x28, 2, 64, // r11
            0x41, 0xf8, 0xff, 0xff, 0xff, 7, 0x6a, 0x22, 65, // normalize EA - 8
            0x41, 2, 0x78, 0x41, 0xfe, 0xff, 0xff, 2, 0x4b, 0x0d,
            0, // aligned, room for two words
            0x20, 65, 0x41, 0xf9, 0x1f, 0x6b, 0x41, 19, 0x49, 0x0d, 0, // overlapping code
        ]
    );
}

#[test]
fn store_guard_excludes_code_but_allows_adjacent_words_and_the_end_of_ram() {
    for span in [8, 72] {
        let size = span + 4;
        for start in [0, 0x1000, MEM1_BYTES - size - span, MEM1_BYTES - size] {
            let (first, count) = overlapping_starts(0x8000_0000 + start, size, span);
            assert_eq!(
                overlapping_starts(0xc000_0000 + start, size, span),
                (first, count)
            );
            let last = MEM1_BYTES - span;
            for base in (start.saturating_sub(span)..=(start + size).min(last)).chain([0, last]) {
                assert_eq!(
                    base.wrapping_sub(first) < count,
                    base < start + size && base + span > start,
                );
            }
        }
    }
}

#[test]
fn transfers_only_the_requested_words_and_charges_once_before_returning() {
    for op in [32, 36] {
        let words = [access(op, 30), access(op, 31), BLR];
        let mut bytes = [0; 512];
        let code = emit_register_run(&words, PC, 1, &mut bytes).unwrap();
        let mut body = &bytes[code.heap + 5..code.length];
        body = body.strip_prefix(&[0x20, 65, 0x6a, 0x21, 65]).unwrap();
        for (offset, gpr) in [(0, 0x8c), (4, 0x90)] {
            body = if op == 32 {
                body.strip_prefix(&[0x20, 0, 0x20, 65, 0x28, 2, offset])
            } else {
                body.strip_prefix(&[0x20, 65, 0x20, 0, 0x28, 2, gpr, 1])
            }
            .unwrap();
            body = body
                .strip_prefix(&[
                    0x22, 66, 0x41, 8, 0x77, 0x41, 0xff, 0x81, 0xfc, 7, 0x71, 0x20, 66, 0x41, 8,
                    0x78, 0x41, 0x80, 0xfe, 0x83, 0x78, 0x71, 0x72,
                ])
                .unwrap();
            body = if op == 32 {
                body.strip_prefix(&[0x36, 2, gpr, 1])
            } else {
                body.strip_prefix(&[0x36, 2, offset])
            }
            .unwrap();
        }
        assert_eq!(
            body,
            &[
                0x20, 0, 0x28, 2, 0xe0, 6, 0x41, 0x7c, 0x71, 0x22, 57, 0x21, 56, // NPC and PC
                0x20, 58, 0x41, 3, 0x6b, 0x22, 58, 0x41, 0, 0x4c, 0x0d, 3, // expiry to $X
                0x41, 1, 0x21, 63, 0x0c, 2, 0x0b, // overwrite returning, re-enter $L
            ]
        );
    }
}

#[test]
fn full_run_uses_only_the_intermediate_charges_for_admission() {
    let mut words = [BLR; 19];
    for (i, word) in words[..18].iter_mut().enumerate() {
        *word = access(32, 14 + i as u32);
    }
    let mut bytes = [0; 1024];
    for singles in [1, 8, 17] {
        let code = emit_register_run(&words, 0x8000_1000, singles, &mut bytes).unwrap();
        assert_eq!(
            &bytes[2..9],
            &[0x20, 58, 0x41, singles as u8, 0x4c, 0x0d, 0]
        );
        assert!(bytes[..code.length].ends_with(&[
            0x20, 58, 0x41, 19, 0x6b, 0x22, 58, 0x41, 0, 0x4c, 0x0d, 3, 0x41, 1, 0x21, 63, 0x0c, 2,
            0x0b,
        ]));
    }
}

#[test]
fn rejects_bad_pc_invalid_runs_and_short_buffers() {
    let words = [access(32, 30), access(32, 31), BLR];
    let mut bytes = [0; 512];
    let code = emit_register_run(&words, PC, 1, &mut bytes).unwrap();
    for size in [0, code.hot, code.heap + 4, code.length - 1] {
        assert_eq!(emit_register_run(&words, PC, 1, &mut bytes[..size]), None);
    }
    assert_eq!(
        emit_register_run(&words, PC, 1, &mut bytes[..code.length]),
        Some(code)
    );
    for pc in [PC + 1, u32::MAX - 11] {
        assert_eq!(emit_register_run(&words, pc, 1, &mut bytes), None);
    }
    assert_eq!(emit_register_run(&words, PC, 2, &mut bytes), None);
    assert_eq!(emit_register_run(&words[..2], PC, 1, &mut bytes), None);
}

// Check each guest access and its byte offset in order. Only the GPR
// memory operation may read or write 16 bytes. Its offset can need two
// LEB bytes, including r27 at byte 128.
fn check_four(mut code: &[u8], store: bool, slot: u8, offset: u8) -> &[u8] {
    let encoded = [slot, 1];
    let state = &encoded[..if slot < 128 { 1 } else { 2 }];
    if store {
        code = code.strip_prefix(&[0x20, 0, 0xfd, 0, 2]).unwrap();
        code = code.strip_prefix(state).unwrap();
    } else {
        code = code.strip_prefix(&[0x20, 0]).unwrap();
        for _ in 0..4 {
            code = code.strip_prefix(&[0x20, 65]).unwrap();
        }
        code = code.strip_prefix(&[0xfd, 0x5c, 2, offset]).unwrap();
        for lane in 1..4 {
            code = code
                .strip_prefix(&[0xfd, 0x56, 2, offset + 4 * lane, lane])
                .unwrap();
        }
    }
    code = code
        .strip_prefix(&[0x22, 59, 0x20, 59, 0xfd, 0x0d])
        .unwrap();
    for (byte, &lane) in code[..16].iter().enumerate() {
        assert_eq!(lane, (byte ^ 3) as u8);
    }
    code = &code[16..];
    if store {
        code = code.strip_prefix(&[0x21, 59]).unwrap();
        for lane in 0..4 {
            code = code
                .strip_prefix(&[0x20, 65, 0x20, 59, 0xfd, 0x5a, 2, offset + 4 * lane, lane])
                .unwrap();
        }
    } else {
        code = code.strip_prefix(&[0xfd, 0x0b, 2]).unwrap();
        code = code.strip_prefix(state).unwrap();
    }
    code
}

#[test]
fn lanes_preserve_every_guard_guest_word_scalar_remainder_and_exit() {
    for op in [32, 36] {
        let mut all = [BLR; 19];
        for (i, word) in all[..18].iter_mut().enumerate() {
            *word = access(op, 14 + i as u32);
        }
        for count in 2..=18 {
            let words = &all[18 - count..];
            let mut scalar = [0; 1024];
            let mut lanes = [0xa5; 1024];
            let control = emit_register_run(words, PC, 1, &mut scalar).unwrap();
            let code = emit_register_run_lanes(words, PC, 1, &mut lanes).unwrap();
            assert_eq!(code.locals, control.locals);
            assert_eq!(code.hot, control.hot);
            assert_eq!(code.heap, control.heap);
            let start = code.heap + 5 + 5; // padded RAM immediate, add and set base
            assert_eq!(&lanes[..start], &scalar[..start]);
            let mut body = &lanes[start..code.length];
            for group in 0..count / 4 {
                let slot = 20 + 4 * (32 - count + 4 * group);
                body = check_four(body, op == 36, slot as u8, (16 * group) as u8);
            }
            // The remaining r29..r31 transfers have two-byte state offsets.
            // The unchanged 32-byte exit charges the original cycle total.
            assert_eq!(body.len(), 34 * (count % 4) + 32);
            assert_eq!(body, &scalar[control.length - body.len()..control.length]);
            assert_eq!(lanes[code.length], 0xa5);
        }
    }
}

#[test]
fn lanes_obey_the_same_source_contract_and_exact_output_capacity() {
    let words = [
        access(36, 28),
        access(36, 29),
        access(36, 30),
        access(36, 31),
        BLR,
    ];
    let mut bytes = [0; 512];
    let code = emit_register_run_lanes(&words, PC, 2, &mut bytes).unwrap();
    assert_eq!(
        emit_register_run_lanes(&words, PC, 2, &mut bytes[..code.length]),
        Some(code)
    );
    for len in 0..code.length {
        assert_eq!(
            emit_register_run_lanes(&words, PC, 2, &mut bytes[..len]),
            None
        );
    }
    assert_eq!(emit_register_run_lanes(&words, PC + 1, 2, &mut bytes), None);
    assert_eq!(emit_register_run_lanes(&words, PC, 4, &mut bytes), None);
    assert_eq!(
        emit_register_run_lanes(&words[..4], PC, 2, &mut bytes),
        None
    );
}
