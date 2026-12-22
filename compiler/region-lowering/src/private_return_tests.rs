// SPDX-License-Identifier: GPL-2.0-or-later
extern crate alloc;

use self::alloc::vec::Vec;
use super::private_return_slot;
use crate::exits::tests::{BCLRL, BLR, HEAD};
use crate::exits::{FLUSH, JUMP};

const FRAME: &[u8] = &[
    0x20, 0, 0x2d, 0, 0xf5, 5, 0x41, 2, 0x71, 4, 0x40, 0x41, 1, 0x0f, 0x0b, 0x20, 0, 0x28, 2, 0,
    0x21, 56, 0x20, 0, 0x28, 2, 0, 0x21, 57, 0x20, 0, 0x28, 2, 0xf0, 5, 0x21, 58,
];
const FP: &[u8] = &[
    0x20, 0, 0x28, 2, 0xe0, 5, 0x41, 0x80, 0xc0, 0, 0x71, 0x45, 0x21, 64,
];
const DEPTH: &[u8] = &[
    0x20, 63, 0x20, 0, 0x28, 2, 0xa0, 0x91, 5, 0x41, 0, 0x47, 0x71, 4, 0x40, 0x41, 3, 0x0f, 0x0b,
];
const RETURN: &[u8] = &[0x41, 1, 0x21, 63, 0x0c, 1];
const DIRTY: &[u8] = &[0x20, 0, 0x20, 39, 0x36, 2, 0x90, 1];

fn fragment(fp: bool, bodies: &[&[u8]]) -> Vec<u8> {
    let mut code = [&HEAD[..19], FRAME].concat();
    if fp {
        code.extend(FP);
    }
    code.extend([2, 0x40, 3, 0x40, 2, 0x40]);
    code.extend([2, 0x40].repeat(bodies.len()));
    let count = bodies.len() as u8;
    let table = [0x20, 56, 0x41, 4, 0x6b, 0x41, 2, 0x78, 0x0e, count];
    if fp {
        code.extend([0x20, 64, 4, 0x40, 2, 0x40, 2, 0x40]);
        code.extend(table);
        code.extend([0].repeat(bodies.len()));
        code.extend([1, 0x0b]);
        code.extend(FLUSH);
        code.extend([0x41, 1, 0x0f, 0x0b, 0x0b]);
    }
    code.extend(table);
    code.extend(0..count);
    code.extend([count, 0x0b]);
    for body in bodies {
        code.extend(*body);
        code.push(0x0b);
    }
    code.extend([FLUSH, DEPTH, JUMP, &[0x0b, 0x0b], FLUSH, &[0x41, 0, 0x0b]].concat());
    code
}

fn body(cycles: &[u8]) -> Vec<u8> {
    let mut code = BLR[..4].concat();
    code.extend(DIRTY);
    let charge = BLR[4];
    code.extend(&charge[..7]);
    code.extend(cycles);
    code.extend(&charge[8..charge.len() - 1]);
    code.push(2); // br_if $X
    code.extend(RETURN);
    code
}

fn at(code: &[u8], part: &[u8]) -> usize {
    code.windows(part.len()).position(|w| w == part).unwrap()
}

#[test]
fn slot_follows_the_budget_test_and_preserves_nested_helper_halts() {
    let helper = &[
        0x41, 1, 4, 0x40, 0x20, 0, 0x10, 0x80, 0x80, 0x80, 0x80, 0, 4, 0x40, 0x41, 2, 0x0f, 0x0b,
        0x20, 0, 0x28, 2, 0xf0, 5, 0x21, 58, 0x0b,
    ][..];
    for fp in [false, true] {
        for cycles in [&[1][..], &[63], &[0xc0, 0], &[0x80, 1]] {
            let tail = body(cycles);
            let code = fragment(fp, &[&[helper, &tail].concat()]);
            let slot = private_return_slot(&code, 4, 0x8000_0000).unwrap();
            assert_eq!(slot, at(&code, RETURN));
            assert_eq!(&code[slot - 2..slot], &[0x0d, 2]);
        }
    }
}

fn prefixed_slot(prefix: &[u8]) -> Option<usize> {
    let code = [prefix, &body(&[4])].concat();
    private_return_slot(&fragment(true, &[&code]), 4, 8)
}

#[test]
fn only_the_canonical_helper_halt_may_return_early() {
    let nested = &[2, 0x40, 0x41, 1, 4, 0x40][..];
    let end = &[0x0f, 0x0b, 0x0b][..];
    assert!(prefixed_slot(&[nested, &[0x41, 2], end].concat()).is_some());
    for producer in [
        &[0x41, 0x7f][..],                     // i32.const -1
        &[0x41, 0x80, 0x80, 0x80, 0x80, 0x78], // i32.const INT_MIN
        &[0x41, 3],                            // nested return status belongs to the miss path
        &[0x41, 0x82, 0],                      // padded 2
        &[0x20, 58],                           // local.get downcount
        &[0x41, 2, 0x41, 3, 0x6b],             // computed -1
    ] {
        let changed = [nested, producer, end].concat();
        assert_eq!(prefixed_slot(&changed), None);
    }
    assert_eq!(prefixed_slot(&[0x41, 2, 0x0f]), None);
    assert_eq!(
        prefixed_slot(&[0x20, 0, 0x12, 0x80, 0x80, 0x80, 0x80, 0]),
        None
    );
}

#[test]
fn decodes_instructions_instead_of_searching_for_return_bytes() {
    // An f64.const payload can contain apparent negative returns, a
    // branch to the function and a tail call without executing any.
    let data = [0x44, 0x41, 0x7f, 0x0f, 0x0c, 3, 0x12, 0, 0, 0x1a];
    assert!(prefixed_slot(&data).is_some());

    // The four bytes before this return spell the canonical halt prefix
    // but are entirely inside the preceding f32.const immediate.
    let disguised = [2, 0x40, 0x43, 4, 0x40, 0x41, 2, 0x0f, 0x0b];
    assert_eq!(prefixed_slot(&disguised), None);
}

#[test]
fn early_branches_cannot_supply_a_result_through_the_function_label() {
    let local = [2, 0x40, 0x41, 1, 4, 0x40, 0x41, 1, 0x0d, 1, 0x0b, 0x0b];
    assert!(prefixed_slot(&local).is_some());
    for escape in [
        &[0x41, 0x7f, 0x0c, 3][..],            // top-level br to the function
        &[2, 0x40, 0x41, 0x7f, 0x0c, 4, 0x0b], // nested br
        &[2, 0x40, 0x41, 0x7f, 0x41, 1, 0x0d, 4, 0x1a, 0x0b], // nested br_if
        &[0x41, 0x7f, 0x41, 0, 0x0e, 0, 3],    // br_table default
        &[0x41, 1, 0x0d, 2],                   // premature budget exit
    ] {
        assert_eq!(prefixed_slot(escape), None);
    }
}

#[test]
fn requires_one_matching_label_and_an_external_word_aligned_continuation() {
    let body = body(&[1]);
    for fp in [false, true] {
        let code = fragment(fp, &[&body]);
        for (entry, continuation) in [(0, 8), (6, 8), (8, 12), (4, 0), (4, 4), (4, 9)] {
            assert_eq!(private_return_slot(&code, entry, continuation), None);
        }
        let two = fragment(fp, &[&BLR.concat(), &body]);
        for entry in [4, 8] {
            assert_eq!(private_return_slot(&two, entry, 12), None);
        }
    }
}

#[test]
fn rejects_changed_prologues_miss_protocol_and_truncated_functions() {
    for fp in [false, true] {
        let code = fragment(fp, &[&body(&[3])]);
        for end in 0..code.len() {
            assert_eq!(private_return_slot(&code[..end], 4, 8), None);
        }
        for (part, offset, byte) in [
            (&code[..19], 17, 3), // saved MSR
            (FRAME, 4, 0xf4),     // XER.SO
            (FRAME, 21, 57),      // PC local
            (FRAME, 33, 0xf4),    // downcount
            (FLUSH, 13, 8),       // NPC store in first flush
            (DEPTH, 6, 0xa4),     // wrong aligned depth field
            (DEPTH, 16, 2),       // wrong return status
            (JUMP, 3, 0x81),      // already linked
        ] {
            let mut changed = code.clone();
            changed[at(&code, part) + offset] = byte;
            assert_eq!(private_return_slot(&changed, 4, 8), None);
        }
        if fp {
            let mut wrong_msr = code.clone();
            wrong_msr[at(&code, FP) + 4] = 0xe4;
            assert_eq!(private_return_slot(&wrong_msr, 4, 8), None);
        }
    }
}

#[test]
fn requires_an_unlinked_unconditional_lr_return_and_signed_positive_charge() {
    for cycles in [0, 0x7f] {
        assert_eq!(
            private_return_slot(&fragment(false, &[&body(&[cycles])]), 4, 8),
            None
        );
    }
    let original = body(&[7]);
    for (part, offset, byte) in [
        (BLR[0], 3, 0),              // altered predicate
        (BLR[1], 8, 0xe4),           // CTR instead of LR
        (BLR[2], 1, 0x7e),           // incorrect target mask
        (DIRTY, 6, 0x8c),            // wrong GPR slot
        (RETURN, 1, 0),              // unmarked exit
        (&[0x4c, 0x0d, 2], 0, 0x4d), // unsigned budget comparison
        (&[0x4c, 0x0d, 2], 2, 1),    // budget branch to loop
    ] {
        let mut changed = original.clone();
        changed[at(&original, part) + offset] = byte;
        assert_eq!(
            private_return_slot(&fragment(false, &[&changed]), 4, 8),
            None
        );
    }
    let mut conditional = original.clone();
    conditional[3] = 0;
    conditional.splice(
        at(&original, RETURN)..,
        [0x20, 56, 0x41, 8, 0x47, 0x21, 63, 0x0c, 1],
    );
    let mut linked = original;
    let link = at(&linked, BLR[3]);
    linked.splice(link..link, BCLRL[3].iter().copied());
    let flag = at(&linked, RETURN) + 1;
    linked[flag] = 0;
    for rejected in [conditional, linked] {
        assert_eq!(
            private_return_slot(&fragment(false, &[&rejected]), 4, 8),
            None
        );
    }
}
