// SPDX-License-Identifier: GPL-2.0-or-later
extern crate alloc;

use self::alloc::vec::Vec;
use super::multi_entry;
use crate::exits::{FLUSH, JUMP};

const FRAME: &[u8] = &[
    9, 3, 0x7f, 2, 0x7e, 1, 0x7c, 1, 0x7f, 32, 0x7f, 16, 0x7c, 3, 0x7f, 4, 0x7b, 2, 0x7f, 0x20, 0,
    0x2d, 0, 0xf5, 5, 0x41, 2, 0x71, 4, 0x40, 0x41, 1, 0x0f, 0x0b, // SO
    0x20, 0, 0x28, 2, 0, 0x21, 56, 0x20, 0, 0x28, 2, 0, 0x21, 57, // PC and NPC
    0x20, 0, 0x28, 2, 0xf0, 5, 0x21, 58, // downcount
];
const LABELS: &[u8] = &[2, 0x40, 3, 0x40, 2, 0x40, 2, 0x40, 2, 0x40];
// The lower PC is the second body. A hole between them goes to $D.
const DENSE: &[u8] = &[
    0x20, 56, 0x41, 0x84, 0x80, 0x80, 0x80, 0x78, 0x6b, 0x41, 2, 0x78, 0x0e, 3, 1, 2, 0, 2, 0x0b,
];
const NESTED: &[u8] = &[
    0x41, 1, 4, 0x40, 0x41, 3, 0x0f, 0x0b, // caller propagates status 3
    0x0c, 0, 0x0b, // direct to the next block
];
const RETURN_CHECK: &[u8] = &[
    0x20, 63, 0x20, 0, 0x28, 2, 0x80, 8, 0x41, 0, 0x47, 0x71, 4, 0x40, 0x41, 3, 0x0f, 0x0b,
];

fn exits() -> Vec<u8> {
    [
        FLUSH,
        RETURN_CHECK,
        JUMP,
        &[0x0b, 0x0b],
        FLUSH,
        &[0x41, 0, 0x0b],
    ]
    .concat()
}

#[test]
fn actual_pcs_include_direct_targets_and_skip_immediate_bytes_and_tail_calls() {
    let head = [FRAME, LABELS, DENSE].concat();
    let second = [&[0x41, 0x0f, 0x1a][..], JUMP, &[0x0b]].concat();
    let code = [head.as_slice(), NESTED, &second, &exits()].concat();
    let a = head.len() as u32;
    let b = a + NESTED.len() as u32;
    let miss = b + second.len() as u32;
    let mut out = [0; 12];
    assert_eq!(multi_entry(&code, &mut out), Some(6));
    assert_eq!(
        out,
        [
            19,
            1,
            32,
            3,
            a,
            0x8000_000c,
            a + 6,
            3,
            b,
            0x8000_0004,
            miss,
            2
        ]
    );
    assert_eq!(multi_entry(&code, &mut out[..11]), None);
}

#[test]
fn sparse_fp_refusal_and_body_halt_are_explicit_returns() {
    let mask = &[
        0x20, 0, 0x28, 2, 0xe0, 5, 0x41, 0x80, 0xc0, 0, 0x71, 0x45, 0x21, 64,
    ][..];
    let fp = &[
        0x20, 64, 4, 0x40, 2, 0x40, 2, 0x40, 0x20, 56, 0x41, 4, 0x46, 0x0d, 0, 0x0c, 1, 0x0b,
    ][..];
    let head = [FRAME, mask, LABELS, fp, FLUSH, &[0x41, 1, 0x0f, 0x0b, 0x0b]].concat();
    let sparse = &[
        0x20, 56, 0x41, 48, 0x46, 0x0d, 0, 0x20, 56, 0x41, 4, 0x46, 0x0d, 1, 0x0c, 2, 0x0b,
    ][..];
    let bodies = &[0x0c, 2, 0x0b, 0x41, 2, 0x0f, 0x0b][..];
    let code = [head.as_slice(), sparse, bodies, &exits()].concat();
    let a = (head.len() + sparse.len()) as u32;
    let mut out = [0; 14];
    assert_eq!(multi_entry(&code, &mut out), Some(7));
    assert_eq!(
        out,
        [
            19,
            1,
            32,
            3,
            head.len() as u32 - 3,
            3,
            a,
            48,
            a + 3,
            4,
            a + 5,
            3,
            a + 7,
            2
        ]
    );
}

#[test]
fn reject_ambiguous_transfers_damaged_exits_and_single_entry() {
    let head = [FRAME, LABELS, DENSE].concat();
    let mut out = [0; 24];
    let exit = exits();
    let code = [head.as_slice(), NESTED, &[0x0c, 1, 0x0b], &exit].concat();
    assert_eq!(multi_entry(&code, &mut out), Some(6));
    for end in 0..code.len() {
        assert_eq!(multi_entry(&code[..end], &mut out), None);
    }
    let miss = code.len() - exit.len();
    for (at, value) in [
        (FRAME.len() + LABELS.len() + 3, 0x85), // unaligned PC
        (head.len() + 9, 1),                    // direct bypass to $D
        (miss - 3, 0xff),                       // unsupported instruction
        (miss - 2, 0),                          // fall through the miss label via a branch
        (miss + FLUSH.len() + 15, 2),           // changed post-miss status
        (code.len() - 2, 1),                    // changed budget result
    ] {
        let mut changed = code.clone();
        changed[at] = value;
        assert_eq!(multi_entry(&changed, &mut out), None);
    }
    for ambiguous in [&[0x0f, 0x0b][..], &[1, 0x0b], &[0x0c, 0x80, 0, 0x0b]] {
        let changed = [head.as_slice(), ambiguous, &[0x0c, 1, 0x0b], &exit].concat();
        assert_eq!(multi_entry(&changed, &mut out), None);
    }
    let mut extra = code;
    extra.push(0x0b);
    assert_eq!(multi_entry(&extra, &mut out), None);
    let one = &[
        0x20, 56, 0x41, 4, 0x6b, 0x41, 2, 0x78, 0x0e, 1, 0, 1, 0x0b, 0x0c, 1, 0x0b,
    ][..];
    let single = [FRAME, &LABELS[..8], one, &exit].concat();
    assert_eq!(multi_entry(&single, &mut out), None);
}
