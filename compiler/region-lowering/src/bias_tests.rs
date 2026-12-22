// SPDX-License-Identifier: GPL-2.0-or-later
use super::{ORIGINAL, STORE_SWAP, lower_bias};
use crate::decode::instructions;

// Two dispatch entries, an optional hint in the prologue and the shared exit.
const HEAD: &[u8] = &[
    9, 3, 0x7f, 2, 0x7e, 1, 0x7c, 1, 0x7f, 32, 0x7f, 16, 0x7c, 3, 0x7f, 4, 0x7b, 2, 0x7f, 0x20, 0,
    0x2d, 0, 1, 0x41, 2, 0x71, 4, 0x40, 0x41, 1, 0x0f, 0x0b, 0x20, 0, 0x28, 2, 4, 0x21, 56, 0x20,
    0, 0x28, 2, 4, 0x21, 57, 0x20, 0, 0x28, 2, 12, 0x21, 58, 2, 0x40, 3, 0x40, 2, 0x40, 2, 0x40, 2,
    0x40, 0x20, 56, 0x41, 4, 0x6b, 0x41, 2, 0x78, 0x0e, 2, 0, 1, 2, 0x0b,
];
const END: &[u8] = &[0x0b, 0x0b, 0x0b, 0x0b, 0x41, 0, 0x0b];
const HEAP: &[u8] = &[0x41, 0x80, 0x80, 0x80, 0x90, 0];
const LOAD: &[u8] = &[0x20, 3, 0x6a, 0x28, 0, 0];
const COLD: &[u8] = &[5, 0x41, 0, 0x0b, 0x1a];
const READ: &[u8] = &[0x20, 3, 0x1a];
const SET: &[u8] = &[0x41, 0, 0x21, 3];
const IF: &[u8] = &[0x20, 8, 4, 0x40];
const BRANCH: u32 = (HEAD.len() + ORIGINAL.len()) as u32;
const BASE: u32 = BRANCH + 3;

#[test]
fn word_access_shifts_only_the_local_hint_and_heap_constant() {
    let load = [ORIGINAL.as_slice(), &[4, 0x7f], HEAP, LOAD, COLD].concat();
    let store = [
        ORIGINAL.as_slice(),
        &[4, 0x40],
        STORE_SWAP,
        HEAP,
        &[
            0x20, 3, 0x6a, 0x20, 2, 0x36, 0, 0, 5, 0x10, 0x80, 0x80, 0x80, 0x80, 0, 0x0b,
        ],
    ]
    .concat();
    let code = [HEAD, &load, &store, END].concat();
    let second = BASE + (load.len() + STORE_SWAP.len()) as u32;
    let call = (code.len() - END.len() - 6) as u32;
    let mut offsets = [27, BRANCH, BASE, second, call];
    let mut output = [0; 300];
    let report = lower_bias(&code, &mut offsets, &mut output).unwrap();
    assert_eq!(report.biases, 2);
    assert_eq!(report.probe_offset, HEAD.len());
    assert_eq!(report.output_bytes, code.len());
    assert_eq!(offsets, [27, BRANCH - 6, BASE - 6, second - 6, call]);

    let check = &[
        0x20, 1, 0x41, 0xff, 0xff, 0xff, 0xff, 0x7b, 0x71, 0x22, 3, 0x41, 0xfc, 0xff, 0xff, 0x8b,
        0x78, 0x4c,
    ][..];
    let bias = &[0x41, 1, 0x41, 0x1f, 0x74, 0x6a][..];
    let expected = [
        HEAD,
        check,
        &[4, 0x7f],
        HEAP,
        bias,
        LOAD,
        COLD,
        check,
        &[4, 0x40],
        STORE_SWAP,
        HEAP,
        bias,
        &code[second as usize + 5..],
    ]
    .concat();
    assert_eq!(&output[..code.len()], expected);
    let ops = instructions(&expected).unwrap().map(Result::unwrap);
    assert_eq!(
        ops.filter(|op| op.opcode == 0x41 && op.argument == 0x817f_fffc)
            .count(),
        2
    );
}

#[test]
fn signed_bound_and_heap_bias_preserve_both_aliases_and_wrapping() {
    let bound = 0x017f_fffcu32;
    let sign = 1u32 << 31;
    for view in [0, 0x4000_0000, sign, 0xc000_0000] {
        for delta in [0, 1, bound - 1, bound, bound + 1, 0x3fff_ffff] {
            let ea = view | delta;
            let normal = (ea ^ sign) & 0xbfff_ffff;
            let masked = ea & 0xbfff_ffff;
            assert_eq!(normal <= bound, (masked as i32) <= ((bound ^ sign) as i32));
            for heap in [0, 0x0200_0000, 0x7fff_ffff, sign, u32::MAX] {
                assert_eq!(
                    normal.wrapping_add(heap),
                    heap.wrapping_add(sign).wrapping_add(masked)
                );
            }
        }
    }
}

fn admitted(suffix: &[u8]) -> bool {
    let code = [HEAD, ORIGINAL, &[4, 0x7f], HEAP, LOAD, suffix].concat();
    lower_bias(&code, &mut [BASE], &mut [0; 300]).is_some()
}

#[test]
fn unprotected_reads_in_either_arm_after_a_join_or_across_entries_refuse() {
    for suffix in [
        [READ, COLD, END].concat(),
        [&[5][..], READ, &COLD[1..], END].concat(),
        [COLD, READ, END].concat(),
        [COLD, IF, SET, &[5], READ, &[0x0b], END].concat(),
        [COLD, IF, SET, &[0x0b], READ, END].concat(),
        [COLD, &[2, 0x40, 0x20, 8, 0x0d, 0], SET, &[0x0b], READ, END].concat(),
        [COLD, &[3, 0x40], READ, SET, &[0x0c, 0, 0x0b], END].concat(),
        [COLD, &[0x0c, 0, 0x0b], READ, &END[1..]].concat(),
        [COLD, &END[..2], READ, &END[2..]].concat(),
        [COLD, &END[..4], READ, &END[4..]].concat(),
    ] {
        assert!(!admitted(&suffix));
    }
}

#[test]
fn nested_definitions_protect_only_their_own_arm_and_children() {
    for suffix in [
        [COLD, SET, READ, END].concat(),
        [COLD, IF, SET, READ, &[5], SET, READ, &[0x0b], END].concat(),
        [COLD, &[3, 0x40], SET, READ, &[0x0c, 0, 0x0b], END].concat(),
        [
            COLD,
            &[0x0b],
            IF,
            SET,
            IF,
            READ,
            &[0x0b],
            READ,
            &[0x0b, 0x0c, 1],
            &END[1..],
        ]
        .concat(),
    ] {
        assert!(admitted(&suffix));
    }
}

#[test]
fn skip_live_offsets_without_suppressing_later_candidates() {
    let load = [ORIGINAL.as_slice(), &[4, 0x7f], HEAP, LOAD, COLD].concat();
    let code = [HEAD, &load, READ, &load, END].concat();
    let stride = load.len() + READ.len();
    let mut offsets = [BASE, BASE + stride as u32];
    let mut output = [0; 300];
    let result = lower_bias(&code, &mut offsets, &mut output).unwrap();
    assert_eq!(result.biases, 1);
    assert_eq!(result.probe_offset, HEAD.len() + stride);
    assert_eq!(offsets, [BASE, BASE + stride as u32 - 6]);
    assert_eq!(&output[..result.probe_offset], &code[..result.probe_offset]);
}

#[test]
fn invalid_sites_or_templates_cannot_publish_partial_offsets() {
    let code = [HEAD, ORIGINAL, &[4, 0x7f], HEAP, LOAD, COLD, END].concat();
    let mut output = [0; 300];
    for original in [
        [27, 27, BRANCH],
        [BRANCH, BRANCH, BASE],
        [BRANCH, BASE, BASE],
        [BASE, BRANCH, BASE],
        [27, BASE, BASE + 1],
        [27, BASE, code.len() as u32],
        [27, BRANCH - 10, BASE],
        [27, BASE, BASE + 9],
    ] {
        let mut offsets = original;
        assert!(lower_bias(&code, &mut offsets, &mut output).is_none());
        assert_eq!(offsets, original);
    }
    let mut offsets = [BASE];
    for (at, byte) in [
        (BRANCH - 1, 0x4c),
        (BRANCH - 5, 0xfb),
        (BRANCH + 1, 0x40),
        (BASE, 0),
        (BASE + 6, 2),
        (BASE + 8, 0x29),
        (BASE + 10, 4),
    ] {
        let mut invalid = code.clone();
        invalid[at as usize] = byte;
        assert!(lower_bias(&invalid, &mut offsets, &mut output).is_none());
    }
    assert!(lower_bias(&code, &mut offsets, &mut output[..code.len() - 1]).is_none());
    assert!(lower_bias(&code[..code.len() - 1], &mut offsets, &mut output).is_none());
    let nested = [
        HEAD,
        IF,
        &code[HEAD.len()..code.len() - END.len()],
        &[0x0b],
        END,
    ]
    .concat();
    assert!(lower_bias(&nested, &mut [BASE + IF.len() as u32], &mut output).is_none());
    assert_eq!(offsets, [BASE]);
}
