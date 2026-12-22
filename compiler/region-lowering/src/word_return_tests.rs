// SPDX-License-Identifier: GPL-2.0-or-later
extern crate alloc;

use self::alloc::vec::Vec;
use super::word_return_slot;
use crate::exits::{FLUSH, JUMP};

// Small synthetic bodies. The analysis adapter separately checks the
// PowerPC operations that produced the two prefixes.
const HEAD: &[u8] = &[
    9, 3, 0x7f, 2, 0x7e, 1, 0x7c, 1, 0x7f, 32, 0x7f, 16, 0x7c, 3, 0x7f, 4, 0x7b, 2, 0x7f, 0x20, 0,
    0x2d, 0, 0xf5, 5, 0x41, 2, 0x71, 4, 0x40, 0x41, 1, 0x0f, 0x0b, 0x20, 0, 0x28, 2, 0, 0x21, 56,
    0x20, 0, 0x28, 2, 0, 0x21, 57, 0x20, 0, 0x28, 2, 0xf0, 5, 0x21, 58, 2, 0x40, 3, 0x40, 2, 0x40,
    2, 0x40, 2, 0x40, 0x20, 56, 0x41, 4, 0x6b, 0x41, 2, 0x78, 0x0e, 5, 0, 2, 2, 2, 1, 2, 0x0b,
];
const FIRST: &[u8] = &[
    0x20, 0, 0x28, 2, 20, 0x21, 8, 0x41, 1, 0x21, 8, 0x41, 2, 0x21, 39,
];
const EQ: &[u8] = &[
    0x41, 1, 0x20, 0, 0x28, 2, 0xa0, 5, 0x45, 0x41, 1, 0x46, 0x71,
];
const LR: &[u8] = &[
    4, 0x40, 0x20, 0, 0x20, 0, 0x28, 2, 0xe0, 6, 0x41, 0x7c, 0x71, 0x21, 57, 0x1a, 5, 0x20, 0, 0x41,
];
const NPC: &[u8] = &[0x21, 57, 0x1a, 0x0b];
const R0: &[u8] = &[0x20, 0, 0x20, 8, 0x36, 2, 20];
const R31: &[u8] = &[0x20, 0, 0x20, 39, 0x36, 2, 0x90, 1];
const FORWARD: &[u8] = &[
    0x20, 57, 0x21, 56, 0x20, 58, 0x41, 4, 0x6b, 0x22, 58, 0x41, 0, 0x4c, 0x0d, 3, 0x20, 56, 0x41,
    20, 0x46, 0x0d, 0, 0x20, 56, 0x41, 20, 0x47, 0x21, 63, 0x0c, 2, 0x0b,
];
const SECOND: &[u8] = &[0x41, 2, 0x21, 8, 0x41, 1, 0x41, 1, 0x71];
const RETURN: &[u8] = &[
    0x20, 57, 0x21, 56, 0x20, 58, 0x41, 2, 0x6b, 0x22, 58, 0x41, 0, 0x4c, 0x0d, 2, 0x41, 1, 0x21,
    63, 0x0c, 1, 0x0b,
];
const DEPTH: &[u8] = &[
    0x20, 63, 0x20, 0, 0x28, 2, 0xa0, 0x91, 5, 0x41, 0, 0x47, 0x71, 4, 0x40, 0x41, 3, 0x0f, 0x0b,
];

fn code() -> Vec<u8> {
    [
        HEAD,
        FIRST,
        EQ,
        LR,
        &[20],
        NPC,
        R0,
        R31,
        FORWARD,
        SECOND,
        LR,
        &[28],
        NPC,
        R0,
        RETURN,
        FLUSH,
        DEPTH,
        JUMP,
        &[0x0b, 0x0b],
        FLUSH,
        &[0x41, 0, 0x0b],
    ]
    .concat()
}

fn at(code: &[u8], part: &[u8]) -> usize {
    code.windows(part.len()).position(|s| s == part).unwrap()
}

#[test]
fn both_polarities_and_all_eq_fields_preserve_body_order() {
    let mut code = code();
    let eq = at(&code, EQ);
    for field in 0..8 {
        for set in [0, 1] {
            code[eq + 6] = 0xa0 + field * 8;
            code[eq + 10] = set;
            let mut out = [99; 5];
            assert_eq!(word_return_slot(&code, &mut out), Some(2));
            assert_eq!(out, [4, 4, 20, 2, 99]);
        }
    }
}

#[test]
fn high_pcs_and_a_guarded_helper_reload_match_the_frame() {
    let mut code = code();
    // Replace just the five synthetic PC immediates by signed LEBs.
    let forward = at(&code, FORWARD);
    for index in [
        at(&code, SECOND) + SECOND.len() + LR.len(),
        forward + 26,
        forward + 19,
        at(&code, LR) + LR.len(),
        HEAD.len() - 14,
    ] {
        code.splice(index..=index, [code[index] | 128, 128, 128, 128, 0x78]);
    }
    let helper = [
        0x41, 0, 4, 0x40, 0x10, 0x80, 0x80, 0x80, 0x80, 0, 0x20, 0, 0x28, 2, 0xf0, 5, 0x21, 58,
        0x0b,
    ];
    let offset = at(&code, EQ);
    code.splice(offset..offset, helper);
    let mut out = [0; 4];
    assert_eq!(word_return_slot(&code, &mut out), Some(2));
    assert_eq!(out, [0x8000_0004, 4, 0x8000_0014, 2]);
    code[offset + 14] ^= 4;
    assert_eq!(word_return_slot(&code, &mut out), None);
}

#[test]
fn refuse_changed_state_control_or_cycle_protocol_without_publishing() {
    let mut code = code();
    let mut out = [99; 4];
    for (part, field, bad) in [
        (HEAD, 17, 3),                         // saved MSR
        (HEAD, 23, 0xf4),                      // SO field
        (HEAD, 52, 0xf4),                      // downcount
        (HEAD, HEAD.len() - 3, 2),             // second entry absent
        (FIRST, 10, 56),                       // prefix clobbers PC
        (EQ, 6, 0xa4),                         // not EQ
        (LR, 8, 0xe4),                         // CTR
        (LR, 11, 0x7e),                        // unaligned LR mask
        (LR, LR.len(), 24),                    // fallthrough
        (R31, 6, 0x8c),                        // wrong slot
        (FORWARD, 7, 3),                       // wrong charge
        (FORWARD, 15, 2),                      // expiry to head
        (FORWARD, 19, 4),                      // wrong direct target
        (FORWARD, 22, 1),                      // direct to miss
        (FORWARD, 27, 0x46),                   // inverted returning flag
        (SECOND, 7, 0),                        // conditional instead of blr
        (SECOND, SECOND.len() + LR.len(), 24), // second fallthrough
        (RETURN, 7, 1),                        // wrong second charge
        (RETURN, 17, 0),                       // unmarked return
        (DEPTH, 6, 0xa4),                      // wrong depth
        (DEPTH, 16, 2),                        // wrong return status
        (JUMP, 2, 0x10),                       // ordinary call
    ] {
        let index = at(&code, part) + field;
        let original = code[index];
        code[index] = bad;
        assert_eq!(word_return_slot(&code, &mut out), None, "at {index}");
        code[index] = original;
    }
    for end in 0..code.len() {
        assert_eq!(word_return_slot(&code[..end], &mut out), None);
    }
    assert_eq!(word_return_slot(&code, &mut out[..3]), None);
    assert_eq!(out, [99; 4]);
}

#[test]
fn cannot_hide_branches_or_link_updates_in_the_prefix() {
    let code = code();
    for (cut, bytes) in [
        (HEAD.len(), &[0x0c, 1][..]),             // early escape
        (at(&code, EQ), &[0x41, 1, 4, 0x40][..]), // nested branch
        (
            at(&code, LR) + 16,
            &[0x20, 0, 0x41, 20, 0x36, 2, 0xe0, 6][..],
        ), // linked
    ] {
        let changed = [&code[..cut], bytes, &code[cut..]].concat();
        assert_eq!(word_return_slot(&changed, &mut [0; 4]), None);
    }
}
