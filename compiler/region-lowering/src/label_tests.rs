// SPDX-License-Identifier: GPL-2.0-or-later
use super::lower_forward;
use crate::decode::instructions;

const FRAME: &[u8] = &[
    9, 3, 0x7f, 2, 0x7e, 1, 0x7c, 1, 0x7f, 32, 0x7f, 16, 0x7c, 3, 0x7f, 4, 0x7b, 2, 0x7f, 0x20, 0,
    0x2d, 0, 1, 0x41, 2, 0x71, 4, 0x40, 0x41, 1, 0x0f, 0x0b, 0x20, 0, 0x28, 2, 4, 0x21, 56, 0x20,
    0, 0x28, 2, 4, 0x21, 57, 0x20, 0, 0x28, 2, 12, 0x21, 58, 2, 0x40, 3, 0x40, 2, 0x40,
];
const LABELS: &[u8] = &[2, 0x40, 2, 0x40, 2, 0x40];
const TABLE: &[u8] = &[0x20, 56, 0x41, 4, 0x6b, 0x41, 2, 0x78, 0x0e];
const DENSE: &[u8] = &[3, 0, 1, 2, 3, 0x0b];
const END: &[u8] = &[0x0b, 0x0b, 0x0b, 0x41, 0, 0x0b];
const R0: &[u8] = &[0x20, 0, 0x28, 2, 20, 0x21, 8];
const R1: &[u8] = &[0x20, 0, 0x28, 2, 24, 0x21, 9];
const R31: &[u8] = &[0x20, 0, 0x28, 2, 0x90, 1, 0x21, 39];
const NEXT: &[u8] = &[0x0c, 0, 0x0b];

fn check_boundaries(output: &[u8], probe: usize) {
    let mut found = false;
    for op in instructions(output).unwrap() {
        let op = op.unwrap();
        if op.start == probe {
            assert!(matches!(op.opcode, 0x0c | 0x0d));
            found = true;
        }
    }
    assert!(found);
}

#[test]
fn only_a_predecessor_with_the_entire_subset_skips_the_reordered_loads() {
    // A can supply r0 and r31 to C. B can supply only r31.
    let head = [FRAME, LABELS, TABLE, DENSE, R0, R31].concat();
    let a = &[0x20, 58, 0x0d, 4, 0x20, 56, 0x0d, 1, 0x0c, 3, 0x0b][..];
    let tail = &[
        0x41, 0x80, 0x80, 0x80, 0x80, 0, 0x1a, 0x10, 0x80, 0x80, 0x80, 0x80, 0,
    ][..];
    let code = [head.as_slice(), a, R31, NEXT, R0, R1, R31, tail, END].concat();
    let direct = head.len() as u32 + 6;
    let heap = (code.len() - END.len() - tail.len() + 1) as u32;
    let mut sites = [27, direct - 4, direct, direct, heap, heap + 7];
    let mut output = [0; 256];
    let result = lower_forward(&code, &mut sites, &mut output).unwrap();
    let output = &output[..result.output_bytes];
    check_boundaries(output, result.probe_offset);
    assert_eq!(result.probe_offset, direct as usize + 2);
    assert_eq!(result.forwarded, 2);
    assert_eq!(
        sites,
        [27, direct - 2, direct + 2, direct + 2, heap + 3, heap + 10]
    );
    let expected = [
        FRAME,
        LABELS,
        &[2, 0x40],
        TABLE,
        &[3, 0, 1, 2, 4, 0x0b],
        R0,
        R31,
        &[0x20, 58, 0x0d, 5, 0x20, 56, 0x0d, 2, 0x0c, 4, 0x0b],
        R31,
        NEXT,
        R0,
        R31,
        &[0x0b],
        R1,
        tail,
        END,
    ]
    .concat();
    assert_eq!(output, expected);
}

#[test]
fn two_new_labels_keep_nested_jumps_and_tables_on_full_entries() {
    // In A's nested block depth 0 is internal, 1 and 2 name B and C,
    // and 3 is the dispatcher exit. The outer branches can skip reloads.
    let inner = &[
        2, 0x40, 0x20, 56, 0x0d, 2, 0x20, 56, 0x0e, 3, 0, 1, 2, 3, 0x0b,
    ][..];
    let code = [
        FRAME,
        LABELS,
        TABLE,
        DENSE,
        R0,
        inner,
        &[0x20, 56, 0x0d, 1],
        NEXT,
        R0,
        NEXT,
        R0,
        END,
    ]
    .concat();
    let mut output = [0; 256];
    let result = lower_forward(&code, &mut [], &mut output).unwrap();
    let output = &output[..result.output_bytes];
    check_boundaries(output, result.probe_offset);
    assert_eq!(result.forwarded, 2);
    assert_eq!(&output[result.probe_offset..][..2], &[0x0d, 3]);
    let expected = [
        FRAME,
        LABELS,
        &[2, 0x40, 2, 0x40],
        TABLE,
        &[3, 0, 1, 3, 5, 0x0b],
        R0,
        &[
            2, 0x40, 0x20, 56, 0x0d, 3, 0x20, 56, 0x0e, 3, 0, 1, 3, 5, 0x0b,
        ],
        &[0x20, 56, 0x0d, 3, 0x0c, 1, 0x0b],
        R0,
        &[0x0b, 0x0c, 1, 0x0b],
        R0,
        &[0x0b],
        END,
    ]
    .concat();
    assert_eq!(output, expected);
}

#[test]
fn refusal_preserves_sites_and_requires_room_for_the_extra_label() {
    let code = [FRAME, LABELS, TABLE, DENSE, R0, NEXT, R0, &[0x0b], END].concat();
    let target = (code.len() - END.len() - 1 - R0.len()) as u32;
    let mut output = [0; 256];
    for bad in [
        [27, target - 2], // branch operand
        [27, target + 4], // moved GPR offset
        [27, code.len() as u32],
        [target, 27],
    ] {
        let mut sites = bad;
        assert!(lower_forward(&code, &mut sites, &mut output).is_none());
        assert_eq!(sites, bad);
    }
    assert!(lower_forward(&code, &mut [], &mut output[..code.len() + 2]).is_none());
    assert!(lower_forward(&code, &mut [], &mut output[..code.len() + 3]).is_some());
    let disjoint = [FRAME, LABELS, TABLE, DENSE, R0, NEXT, R1, &[0x0b], END].concat();
    assert!(lower_forward(&disjoint, &mut [], &mut output).is_none());
}

#[test]
fn added_labels_must_fit_the_decoder_depth_limit() {
    for skips in [60, 61] {
        let mut code = FRAME.to_vec();
        for _ in 0..64 {
            code.extend([2, 0x40]);
        }
        code.extend(TABLE);
        code.push(64);
        code.extend(0..=64);
        for i in 0..64 {
            code.push(0x0b);
            code.extend(R0);
            if i < skips {
                code.extend([0x0c, 0]);
            }
        }
        code.extend(END);
        let mut output = [0; 2048];
        let result = lower_forward(&code, &mut [], &mut output);
        // The function, $X, $L and $D already occupy four slots.
        if skips == 60 {
            let result = result.unwrap();
            assert_eq!(result.forwarded, 60);
            check_boundaries(&output[..result.output_bytes], result.probe_offset);
        } else {
            assert!(result.is_none());
        }
    }
}
