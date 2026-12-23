// SPDX-License-Identifier: GPL-2.0-or-later
use super::{Arm, Tail, analyze};
use crate::dispatch::Dispatch;

// Three independently dispatched blocks at PCs 4, 8 and 12.
const HEAD: &[u8] = &[
    9, 3, 0x7f, 2, 0x7e, 1, 0x7c, 1, 0x7f, 32, 0x7f, 16, 0x7c, 3, 0x7f, 4, 0x7b, 2, 0x7f, 0x20, 0,
    0x2d, 0, 1, 0x41, 2, 0x71, 4, 0x40, 0x41, 1, 0x0f, 0x0b, 0x20, 0, 0x28, 2, 4, 0x21, 56, 0x20,
    0, 0x28, 2, 4, 0x21, 57, 0x20, 0, 0x28, 2, 12, 0x21, 58, 2, 0x40, 3, 0x40, 2, 0x40, 2, 0x40, 2,
    0x40, 2, 0x40, 0x20, 56, 0x41, 4, 0x6b, 0x41, 2, 0x78, 0x0e, 3, 0, 1, 2, 3, 0x0b,
];
const END: &[u8] = &[0x0b, 0x0b, 0x0b, 0x0b, 0x0b, 0x41, 0, 0x0b];
const SET_A: &[u8] = &[0x20, 0, 0x41, 4, 0x21, 57, 0x1a];
const SET_B: &[u8] = &[0x20, 0, 0x41, 8, 0x21, 57, 0x1a];
const SET_C: &[u8] = &[0x20, 0, 0x41, 12, 0x21, 57, 0x1a];
const FLUSH: &[u8] = &[0x20, 0, 0x20, 39, 0x36, 2, 0x90, 1];
const CHARGE: &[u8] = &[
    0x20, 57, 0x21, 56, 0x20, 58, 0x41, 2, 0x6b, 0x22, 58, 0x41, 0, 0x4c, 0x0d,
];
const TO_B: &[u8] = &[0x20, 56, 0x41, 8, 0x46, 0x0d, 0];
const TO_C: &[u8] = &[0x20, 56, 0x41, 12, 0x46, 0x0d, 1];
const GATED_C: &[u8] = &[0x20, 56, 0x41, 12, 0x46, 0x20, 64, 0x45, 0x71, 0x0d, 1];
const RESUME: &[u8] = &[0x41, 0, 0x21, 63, 0x0c, 3];

fn first(body: &[u8]) -> Option<Tail> {
    let code = [HEAD, body, END].concat();
    analyze(&code, &Dispatch::parse(&code).unwrap()).unwrap()[0].tail
}

#[test]
fn unconditional_successors_preserve_both_flush_orders_and_a_backedge() {
    let a = [FLUSH, SET_B, CHARGE, &[4], TO_B, RESUME].concat();
    let b = [
        SET_C,
        FLUSH,
        CHARGE,
        &[3],
        &TO_C[..6],
        &[0],
        &RESUME[..5],
        &[2],
    ]
    .concat();
    let c = [SET_A, CHARGE, &[2], &RESUME[..5], &[1]].concat();
    let code = [HEAD, &a, &[0x0b], &b, &[0x0b], &c, &END[2..]].concat();
    let blocks = analyze(&code, &Dispatch::parse(&code).unwrap()).unwrap();
    let mut start = HEAD.len();
    for (index, body, pc, direct) in [(0, a, 8, 2), (1, b, 12, 4), (2, c, 4, 0)] {
        let block = blocks[index];
        assert_eq!((block.start, block.end), (start, start + body.len()));
        assert_eq!(code[block.end], 0x0b);
        let tail = block.tail.unwrap();
        assert_eq!(tail.first.pc, pc);
        assert_eq!(
            tail.first.at,
            start + if index == 0 { FLUSH.len() } else { 0 }
        );
        assert_eq!(tail.second, None);
        assert_eq!((tail.direct, tail.gated), (direct, 0));
        start = block.end + 1;
    }
}

#[test]
fn then_and_else_keep_their_order_even_when_dispatch_tests_are_reversed() {
    // A nested helper halt belongs to the untouched prefix.
    let prefix = &[0x20, 1, 4, 0x40, 0x41, 2, 0x0f, 0x0b, 0x20, 8, 4, 0x40][..];
    let body = [
        prefix,
        SET_C,
        &[5],
        SET_B,
        &[0x0b],
        FLUSH,
        CHARGE,
        &[4],
        TO_B,
        GATED_C,
        RESUME,
    ]
    .concat();
    let at = HEAD.len() + prefix.len();
    let charge = at + SET_C.len() + SET_B.len() + 2 + FLUSH.len();
    assert_eq!(
        first(&body),
        Some(Tail {
            first: Arm { pc: 12, at },
            second: Some(Arm {
                pc: 8,
                at: at + SET_C.len() + 1
            }),
            cycles: 2,
            charge,
            budget: charge + CHARGE.len() - 1,
            resume: HEAD.len() + body.len() - RESUME.len(),
            direct: 6,
            gated: 4,
        })
    );
}

#[test]
fn signed_constants_preserve_high_addresses_and_positive_cycle_counts() {
    let external = &[0x20, 0, 0x41, 0x80, 0x80, 0x80, 0x80, 0x78, 0x21, 57, 0x1a][..];
    let body = [
        external,
        &CHARGE[..7],
        &[0xc0, 0],
        &CHARGE[8..],
        &[4],
        RESUME,
    ]
    .concat();
    let tail = first(&body).unwrap();
    assert_eq!(
        (tail.first.pc, tail.cycles, tail.direct),
        (0x8000_0000, 64, 0)
    );
}

#[test]
fn reject_ambiguous_frame_writes_bad_charges_and_unrelated_tests() {
    let valid = [SET_B, FLUSH, CHARGE, &[4], TO_B, RESUME].concat();
    let charge = SET_B.len() + FLUSH.len();
    let test = charge + CHARGE.len() + 1;
    for (at, byte) in [
        (3, 9),                  // unaligned NPC
        (SET_B.len() + 6, 0x8c), // wrong GPR slot
        (charge + 7, 0),         // zero cycles
        (charge + 7, 0x7f),      // negative cycles
        (charge + 13, 0x4d),     // unsigned budget test
        (test - 1, 3),           // budget goes to $L
        (test + 6, 1),           // PC and branch label disagree
        (valid.len() - 5, 1),    // returning flag set
        (valid.len() - 1, 2),    // resume through $D
    ] {
        let mut bad = valid.clone();
        bad[at] = byte;
        assert_eq!(first(&bad), None, "changed byte {at}");
    }
    for unknown in [
        [SET_C, &valid].concat(),
        [FLUSH, SET_B, FLUSH, FLUSH, CHARGE, &[4], RESUME].concat(),
        [SET_B, CHARGE, &[4], TO_C, RESUME].concat(),
        [SET_B, CHARGE, &[4], TO_B, TO_B, RESUME].concat(),
        [SET_B, CHARGE, &[4], TO_B, RESUME, &[1]].concat(),
        [&SET_B[..3], &[0x88, 0], &valid[4..]].concat(),
    ] {
        assert_eq!(first(&unknown), None);
    }
}

#[test]
fn unknown_exits_are_local_but_bad_structure_invalidates_the_fragment() {
    // Extra LR store in the taken arm. Do not mistake the else assignment
    // for a separate unconditional branch.
    let linked = &[0x20, 8, 4, 0x40, 0x20, 0, 0x41, 8, 0x36, 2, 16][..];
    let code = [
        HEAD,
        linked,
        SET_C,
        &[5],
        SET_B,
        &[0x0b],
        CHARGE,
        &[4],
        TO_B,
        TO_C,
        RESUME,
        &[0x0b],
        SET_A,
        CHARGE,
        &[3],
        &RESUME[..5],
        &[2],
        &END[1..],
    ]
    .concat();
    let head = Dispatch::parse(&code).unwrap();
    let blocks = analyze(&code, &head).unwrap();
    assert!(blocks[0].tail.is_none());
    assert_eq!(blocks[1].tail.unwrap().first.pc, 4);
    assert!(analyze(&code[..code.len() - 1], &head).is_none());
    assert!(analyze(&[code.as_slice(), &[0xff]].concat(), &head).is_none());
}
