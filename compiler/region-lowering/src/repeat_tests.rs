// SPDX-License-Identifier: GPL-2.0-or-later
use crate::decode::instructions;
use crate::lower_repeat;

const FRAME: &[u8] = &[
    9, 3, 0x7f, 2, 0x7e, 1, 0x7c, 1, 0x7f, 32, 0x7f, 16, 0x7c, 3, 0x7f, 4, 0x7b, 2, 0x7f, 0x20, 0,
    0x2d, 0, 1, 0x41, 2, 0x71, 4, 0x40, 0x41, 1, 0x0f, 0x0b, 0x20, 0, 0x28, 2, 4, 0x21, 56, 0x20,
    0, 0x28, 2, 4, 0x21, 57, 0x20, 0, 0x28, 2, 12, 0x21, 58,
];
const LABELS: &[u8] = &[2, 0x40, 3, 0x40, 2, 0x40, 2, 0x40, 2, 0x40];
const TABLE: &[u8] = &[0x20, 56, 0x41, 4, 0x6b, 0x41, 2, 0x78, 0x0e, 2];
const ENTRIES: &[u8] = &[0, 1, 2, 0x0b]; // PCs 4 and 8, then the miss label
const END: &[u8] = &[0x0b, 0x0b, 0x0b, 0x0b, 0x41, 0, 0x0b];
const R0: &[u8] = &[0x20, 0, 0x28, 2, 20, 0x21, 8];
const R31: &[u8] = &[0x20, 0, 0x28, 2, 0x90, 1, 0x21, 39];
const A: &[u8] = &[0x20, 0, 0x41, 4, 0x21, 57, 0x1a];
const B: &[u8] = &[0x20, 0, 0x41, 8, 0x21, 57, 0x1a];
const IF: &[u8] = &[0x20, 8, 4, 0x40];
const CHARGE: &[u8] = &[
    0x20, 57, 0x21, 56, 0x20, 58, 0x41, 2, 0x6b, 0x22, 58, 0x41, 0, 0x4c, 0x0d,
];
const TO_B: &[u8] = &[0x20, 56, 0x41, 8, 0x46];
const RESET: &[u8] = &[0x41, 0, 0x21, 63];
const LOOP: &[u8] = &[3, 0x40];
const CALL: &[u8] = &[0x10, 0x80, 0x80, 0x80, 0x80, 0];
const FP: &[u8] = &[
    0x20, 0, 0x28, 2, 16, 0x41, 0x80, 0xc0, 0, 0x71, 0x45, 0x21, 64,
];
const CHECK: &[u8] = &[0x20, 64, 4, 0x40, 2, 0x40, 2, 0x40];
const EXIT: &[u8] = &[
    0x0b, 0x20, 0, 0x20, 56, 0x36, 2, 4, 0x20, 0, 0x20, 56, 0x36, 2, 8, 0x20, 0, 0x20, 58, 0x36, 2,
    12, 0x41, 1, 0x0f, 0x0b, 0x0b,
];

fn check(code: &[u8], probe: usize, repeats: usize) {
    let mut loops = 0;
    let mut reached = false;
    for item in instructions(code).unwrap() {
        let op = item.unwrap();
        if op.opcode == 3 {
            loops += 1;
        }
        if op.start == probe {
            assert!(matches!(op.opcode, 0x0c | 0x0d));
            assert_eq!(&code[probe + 1..op.end], &[0]);
            reached = true;
        }
    }
    assert!(reached);
    assert_eq!(loops, repeats + 1); // the original dispatcher is also a loop
}

#[test]
fn carry_only_reestablished_inputs_and_relocate_both_sides_of_the_loop() {
    // The call loses both inputs. Only r31 is in both the entry loads
    // and the unconditional post-call flushes (r1, r31).
    let head = [FRAME, LABELS, TABLE, ENTRIES].concat();
    let flush = &[
        0x20, 0, 0x20, 9, 0x36, 2, 24, 0x20, 0, 0x20, 39, 0x36, 2, 0x90, 1,
    ][..];
    let body = [CALL, IF, A, &[5], B, &[0x0b], flush, CHARGE].concat();
    let heap = &[0x41, 0x80, 0x80, 0x80, 0x80, 0, 0x1a][..];
    let code = [
        head.as_slice(),
        R0,
        R31,
        &body,
        &[3],
        TO_B,
        &[0x0d, 0],
        RESET,
        &[0x0c, 2, 0x0b],
        heap,
        &END[1..],
    ]
    .concat();
    let call = (head.len() + R0.len() + R31.len() + 1) as u32;
    let budget = call + body.len() as u32 - 2;
    let base = (code.len() - END[1..].len() - heap.len() + 1) as u32;
    let mut offsets = [27, call, budget, budget, base];
    let mut out = [0; 256];
    let result = lower_repeat(&code, &mut offsets, &mut out).unwrap();
    let out = &out[..result.output_bytes];
    check(out, result.probe_offset, 1);
    assert_eq!((result.repeats, result.carried), (1, 1));
    assert_eq!(offsets, [27, call + 2, budget + 2, budget + 2, base + 5]);
    // B has already been selected by a forward test. Only A remains.
    let expected = [
        head.as_slice(),
        R31,
        LOOP,
        R0,
        &body,
        &[4],
        TO_B,
        &[0x0d, 1],
        RESET,
        &[0x0c, 0, 0x0b, 0x0c, 2, 0x0b],
        heap,
        &END[1..],
    ]
    .concat();
    assert_eq!(out, expected);
    assert_eq!(out[result.probe_offset], 0x0c);
}

#[test]
fn a_failed_forward_fp_gate_is_not_proof_of_a_self_target() {
    // B requires FP. Its own backedge must repeat the FP check, while
    // A must still distinguish PC=A from PC=B with FP disabled.
    let head = [
        FRAME,
        FP,
        LABELS,
        CHECK,
        TABLE,
        &[1, 0, 1],
        EXIT,
        TABLE,
        ENTRIES,
    ]
    .concat();
    let branch = [IF, A, &[5], B, &[0x0b], CHARGE].concat();
    let gated = [TO_B, &[0x20, 64, 0x45, 0x71, 0x0d]].concat();
    let code = [
        head.as_slice(),
        R0,
        &branch,
        &[3],
        &gated,
        &[0],
        RESET,
        &[0x0c, 2, 0x0b],
        R31,
        B,
        CHARGE,
        &[2],
        RESET,
        &[0x0c, 1],
        &END[1..],
    ]
    .concat();
    let mut out = [0; 320];
    let result = lower_repeat(&code, &mut [], &mut out).unwrap();
    let out = &out[..result.output_bytes];
    check(out, result.probe_offset, 2);
    assert_eq!((result.repeats, result.carried), (2, 2));
    assert_eq!(
        &out[result.probe_offset - 5..result.probe_offset],
        &[0x20, 56, 0x41, 4, 0x46]
    );
    let expected = [
        head.as_slice(),
        R0,
        LOOP,
        &branch,
        &[4],
        &gated,
        &[1],
        RESET,
        &[0x20, 56, 0x41, 4, 0x46, 0x0d, 0, 0x0b, 0x0c, 2, 0x0b],
        R31,
        LOOP,
        B,
        CHARGE,
        &[3],
        RESET,
        &[0x20, 64, 0x45, 0x0d, 0, 0x0b, 0x0c, 1],
        &END[1..],
    ]
    .concat();
    assert_eq!(out, expected);
}

#[test]
fn high_pc_and_fp_check_fit_the_maximum_growth_with_no_proven_inputs() {
    let high = &[0x41, 0x80, 0x80, 0x80, 0x80, 0x78][..];
    let table = [&TABLE[..2], high, &TABLE[4..]].concat();
    let head = [
        FRAME,
        FP,
        LABELS,
        CHECK,
        &table,
        &[0, 1, 1],
        EXIT,
        &table,
        ENTRIES,
    ]
    .concat();
    // The unrecognized store invalidates r0. PC 8 is outside the high table.
    let store = &[0x20, 0, 0x41, 7, 0x36, 2, 20][..];
    let body = [
        R0,
        store,
        IF,
        B,
        &[5, 0x20, 0],
        high,
        &[0x21, 57, 0x1a, 0x0b],
        CHARGE,
    ]
    .concat();
    let code = [head.as_slice(), &body, &[3], RESET, &[0x0c, 2], END].concat();
    let mut out = [0; 256];
    let result = lower_repeat(&code, &mut [], &mut out[..code.len() + 18]).unwrap();
    let out = &out[..result.output_bytes];
    check(out, result.probe_offset, 1);
    assert_eq!((result.repeats, result.carried), (1, 0));
    assert_eq!(out.len(), code.len() + 18);
    assert_eq!(&out[head.len()..][..2], LOOP);
    assert_eq!(
        &out[result.probe_offset - 13..result.probe_offset],
        [&[0x20, 56][..], high, &[0x46, 0x20, 64, 0x45, 0x71]].concat()
    );
}

#[test]
fn refusal_preserves_sites_and_short_output_is_untouched() {
    let head = [FRAME, LABELS, TABLE, ENTRIES].concat();
    let code = [head.as_slice(), R0, A, CHARGE, &[3], RESET, &[0x0c, 2], END].concat();
    let budget = (head.len() + R0.len() + A.len() + CHARGE.len() - 1) as u32;
    let mut sites = [27, budget];
    let mut out = [0xcc; 256];
    assert!(lower_repeat(&code, &mut sites, &mut out[..code.len() + 4]).is_none());
    assert_eq!(sites, [27, budget]);
    assert_eq!(out, [0xcc; 256]);
    for mut bad in [
        [27, budget + 1],
        [27, head.len() as u32 + 4],
        [budget, 27],
        [27, code.len() as u32],
    ] {
        let original = bad;
        assert!(lower_repeat(&code, &mut bad, &mut out).is_none());
        assert_eq!(bad, original);
    }
    for unknown in [
        [
            head.as_slice(),
            R0,
            A,
            CHARGE,
            &[0x83, 0],
            RESET,
            &[0x0c, 2],
            END,
        ]
        .concat(),
        [
            head.as_slice(),
            R0,
            A,
            CHARGE,
            &[3],
            RESET,
            &[0x0c, 0x82, 0],
            END,
        ]
        .concat(),
        [
            head.as_slice(),
            R0,
            B,
            CHARGE,
            &[3],
            TO_B,
            &[0x0d, 0],
            RESET,
            &[0x0c, 2],
            END,
        ]
        .concat(),
        [
            head.as_slice(),
            R0,
            &[0x0c, 0],
            A,
            CHARGE,
            &[3],
            RESET,
            &[0x0c, 2],
            END,
        ]
        .concat(),
    ] {
        assert!(lower_repeat(&unknown, &mut [], &mut out).is_none());
    }
}
