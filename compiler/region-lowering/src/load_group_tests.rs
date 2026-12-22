// SPDX-License-Identifier: GPL-2.0-or-later
extern crate alloc;

use self::alloc::vec::Vec;
use crate::expression_loads;

const FRAME: &[u8] = &[
    9, 3, 0x7f, 2, 0x7e, 1, 0x7c, 1, 0x7f, 32, 0x7f, 16, 0x7c, 3, 0x7f, 4, 0x7b, 2, 0x7f, 0x20, 0,
    0x2d, 0, 0xf5, 5, 0x41, 2, 0x71, 4, 0x40, 0x41, 1, 0x0f, 0x0b, 0x20, 0, 0x28, 2, 0, 0x21, 56,
    0x20, 0, 0x28, 2, 0, 0x21, 57, 0x20, 0, 0x28, 2, 0xf0, 5, 0x21, 58,
];
const LABELS: &[u8] = &[2, 0x40, 3, 0x40, 2, 0x40, 2, 0x40, 2, 0x40];
const DISPATCH: &[u8] = &[
    0x20, 56, 0x41, 4, 0x6b, 0x41, 2, 0x78, 0x0e, 2, 0, 1, 2, 0x0b,
];
const END: &[u8] = &[0x0b, 0x0b, 0x0b, 0x41, 0, 0x0b];
const R0: &[u8] = &[0x20, 0, 0x28, 2, 20, 0x21, 8];
const R1: &[u8] = &[0x20, 0, 0x28, 2, 24, 0x21, 9];
const R31: &[u8] = &[0x20, 0, 0x28, 2, 0x90, 1, 0x21, 39];
const HEAP: &[u8] = &[0x80, 0x80, 0x80, 0x90, 0];
const IMPORT: &[u8] = &[0x80, 0x80, 0x80, 0x80, 0];

fn lwz(rt: u8, ra: u8, displacement: &[u8]) -> Vec<u8> {
    [
        &[0x20, 8 + ra, 0x41][..],
        displacement,
        &[
            0x6a, 0x21, 1, 0x20, 0, 0x20, 1, 0x41, 0x80, 0x80, 0x80, 0x80, 0x78, 0x73, 0x41, 0xff,
            0xff, 0xff, 0xff, 0x7b, 0x71, 0x22, 3, 0x41, 0xfc, 0xff, 0xff, 0x0b, 0x4d, 4, 0x7f,
            0x41,
        ],
        HEAP,
        &[
            0x20, 3, 0x6a, 0x28, 0, 0, 0x21, 2, 0x20, 2, 0x41, 8, 0x77, 0x41, 0xff, 0x81, 0xfc, 7,
            0x71, 0x20, 2, 0x41, 8, 0x78, 0x41, 0x80, 0xfe, 0x83, 0x78, 0x71, 0x72, 5, 0x20, 0,
            0x20, 1, 0x20, 0, 0x20, 58, 0x36, 2, 0xf0, 5, 0x10,
        ],
        IMPORT,
        &[
            0x20,
            0,
            0x28,
            2,
            0xf0,
            5,
            0x21,
            58,
            0x0b,
            0x21,
            8 + rt,
            0x1a,
        ],
    ]
    .concat()
}

fn body(first: &[u8], second: &[u8]) -> Vec<u8> {
    [FRAME, LABELS, DISPATCH, first, &[0x0b], second, END].concat()
}

fn scan(code: &[u8]) -> [u32; 32] {
    let mut out = [99; 32];
    assert_eq!(expression_loads(code, &mut out), Some(2));
    out
}

#[test]
fn reconstructs_words_and_absolute_immediates_for_each_dispatch_entry() {
    let low = lwz(31, 1, &[0x80, 0x80, 0x7e]); // -32768
    let high = lwz(0, 1, &[0xff, 0xff, 1]); // 32767
    let first = [R0, R1, R31, &low, &high, &[1]].concat();
    let read = lwz(0, 31, &[0x7c]); // -4
    let second = [R0, R31, &read.repeat(5)].concat();
    let code = body(&first, &second);
    let out = scan(&code);
    let start =
        (FRAME.len() + LABELS.len() + DISPATCH.len() + R0.len() + R1.len() + R31.len()) as u32;
    let end = start + (low.len() + high.len()) as u32;
    assert_eq!(out[..8], [4, start, end, 2, 0x83e1_8000, 0x8001_7fff, 0, 0]);
    assert_eq!(out[12..16], [0; 4]);
    let start = end + 2 + (R0.len() + R31.len()) as u32;
    let end = start + 4 * read.len() as u32;
    assert_eq!(out[16..20], [8, start, end, 4]);
    assert_eq!(out[20..24], [0x801f_fffc; 4]);
    for row in out.chunks_exact(16) {
        let mut last = row[1];
        for sites in row[8..].chunks_exact(2).take(row[3] as usize) {
            let [heap, helper] = [sites[0] as usize, sites[1] as usize];
            assert!(last < sites[0] && sites[0] < sites[1] && sites[1] + 5 < row[2]);
            assert_eq!(code[heap - 1], 0x41);
            assert_eq!(&code[heap..heap + 5], HEAP);
            assert_eq!(code[helper - 1], 0x10);
            assert_eq!(&code[helper..helper + 5], IMPORT);
            last = sites[1];
        }
    }
    assert_eq!(expression_loads(&code, &mut [0; 31]), None);
    assert_eq!(
        expression_loads(&code[..code.len() - 1], &mut [0; 32]),
        None
    );
}

#[test]
fn requires_a_canonical_prologue_and_a_contiguous_prefix_without_updates() {
    let read = lwz(0, 1, &[4]);
    let pair = read.repeat(2);
    let expected = scan(&body(&[], &[]));
    assert_eq!(expected[0], 4);
    assert_eq!(expected[16], 8);
    assert_eq!(expected[1..16], [0; 15]);
    assert_eq!(expected[17..], [0; 15]);
    for first in [
        [R0, &pair].concat(),                          // missing base
        [R1, &pair].concat(),                          // missing destination
        [R1, R0, &pair].concat(),                      // descending
        [R0, R1, R1, &pair].concat(),                  // duplicate
        [R0, R1, &[1], &pair].concat(),                // leading instruction
        [R0, R1, &read, &[1], &pair].concat(),         // interrupted
        [R0, R1, &[2, 0x40], &pair, &[0x0b]].concat(), // nested
        [R0, R1, R31, &read, &lwz(0, 31, &[0])].concat(),
        [R0, R1, &read, &lwz(1, 1, &[0])].concat(),
        [R0, R1, &read, &lwz(1, 0, &[0])].concat(),
        [R0, R1, &read, &lwz(0, 1, &[0x80, 0])].concat(),
        [R0, R1, &pair, &[0x20, 0, 0x20, 1, 0x21, 9, 0x1a]].concat(),
    ] {
        assert_eq!(scan(&body(&first, &[])), expected);
    }
}

#[test]
fn downcount_is_pinned_in_the_frame_and_in_both_halves_of_the_helper_call() {
    let read = lwz(0, 1, &[0]);
    let mut code = body(&[R0, R1, &read, &read].concat(), &[]);
    let row = scan(&code);
    let helper = row[11] as usize;
    assert_eq!(row[3], 2);
    // The generic access matcher accepts any equal aligned offsets here.
    code[helper - 3] = 0xf4;
    code[helper + 9] = 0xf4;
    assert_eq!(scan(&code)[1..16], [0; 15]);
    code[FRAME.len() - 4] = 0xf4;
    assert_eq!(expression_loads(&code, &mut [0; 32]), None);
}

#[test]
fn a_later_fp_instruction_keeps_its_original_entry_guard() {
    let fp = &[
        0x20, 0, 0x28, 2, 16, 0x41, 0x80, 0xc0, 0, 0x71, 0x45, 0x21, 64,
    ][..];
    let gate = &[
        0x20, 64, 4, 0x40, 2, 0x40, 2, 0x40, 0x20, 56, 0x41, 4, 0x6b, 0x41, 2, 0x78, 0x0e, 2, 1, 0,
        1, 0x0b, 0x20, 0, 0x20, 56, 0x36, 2, 0, 0x20, 0, 0x20, 56, 0x36, 2, 4, 0x20, 0, 0x20, 58,
        0x36, 2, 0xf0, 5, 0x41, 1, 0x0f, 0x0b, 0x0b,
    ][..];
    let suffix = &[0x20, 6, 0x20, 6, 0xa0, 0x1a][..]; // f64.add, drop
    let pair = lwz(0, 1, &[0]).repeat(2);
    let code = [
        FRAME,
        fp,
        LABELS,
        gate,
        DISPATCH,
        &[0x0b],
        R0,
        R1,
        &pair,
        suffix,
        END,
    ]
    .concat();
    let out = scan(&code);
    assert_eq!(out[19], 2);
    assert_eq!(&code[out[17] as usize..out[18] as usize], pair);
}
