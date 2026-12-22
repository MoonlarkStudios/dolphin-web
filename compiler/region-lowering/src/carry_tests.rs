// SPDX-License-Identifier: GPL-2.0-or-later
extern crate alloc;

use self::alloc::vec::Vec;
use super::carry;

// Three independently reachable bodies at PCs 4, 8 and 12.
const HEAD: &[u8] = &[
    9, 3, 0x7f, 2, 0x7e, 1, 0x7c, 1, 0x7f, 32, 0x7f, 16, 0x7c, 3, 0x7f, 4, 0x7b, 2, 0x7f, 0x20, 0,
    0x2d, 0, 1, 0x41, 2, 0x71, 4, 0x40, 0x41, 1, 0x0f, 0x0b, 0x20, 0, 0x28, 2, 4, 0x21, 56, 0x20,
    0, 0x28, 2, 4, 0x21, 57, 0x20, 0, 0x28, 2, 12, 0x21, 58, 2, 0x40, 3, 0x40, 2, 0x40, 2, 0x40, 2,
    0x40, 2, 0x40, 0x20, 56, 0x41, 4, 0x6b, 0x41, 2, 0x78, 0x0e, 3, 0, 1, 2, 3, 0x0b,
];
const R0: &[u8] = &[0x20, 0, 0x28, 2, 20, 0x21, 8];
const R31: &[u8] = &[0x20, 0, 0x28, 2, 0x90, 1, 0x21, 39];
const STORE: &[u8] = &[0x20, 0, 0x20, 39, 0x36, 2, 0x90, 1];
const A: &[u8] = &[0x20, 0, 0x41, 4, 0x21, 57, 0x1a];
const B: &[u8] = &[0x20, 0, 0x41, 8, 0x21, 57, 0x1a];
const C: &[u8] = &[0x20, 0, 0x41, 12, 0x21, 57, 0x1a];
const CHARGE: &[u8] = &[
    0x20, 57, 0x21, 56, 0x20, 58, 0x41, 2, 0x6b, 0x22, 58, 0x41, 0, 0x4c, 0x0d,
];
const TO_B: &[u8] = &[0x20, 56, 0x41, 8, 0x46, 0x0d, 0];
const GATED_C: &[u8] = &[0x20, 56, 0x41, 12, 0x46, 0x20, 64, 0x45, 0x71, 0x0d, 1];
const RESUME: &[u8] = &[0x41, 0, 0x21, 63, 0x0c];
const CALL: &[u8] = &[0x10, 0x80, 0x80, 0x80, 0x80, 0];

fn fragment(a: &[u8], b: &[u8], c: &[u8]) -> Vec<u8> {
    let mut code = [HEAD, a, &[0x0b], b, &[0x0b], c, &[0x0b, 0x0b, 0x0b]].concat();
    code.resize(4093, 1); // Nops outside the measured bodies.
    code.extend([0x41, 0, 0x0b]);
    code
}

fn bins(code: &[u8]) -> Vec<u32> {
    let mut pairs = [0; 64];
    let n = carry(code, &mut pairs).unwrap();
    assert_eq!(&pairs[..2], &[19, 0]);
    let mut previous = 0;
    let mut bins = Vec::new();
    for pair in pairs[2..2 * n].chunks_exact(2) {
        let at = pair[0] as usize;
        assert!(at > previous);
        previous = at;
        if pair[1] >= 65 {
            assert!(matches!(code[at], 0x0c | 0x0d));
        } else {
            assert_eq!(&code[at..at + 2], &[0x20, 0]);
        }
        bins.push(pair[1]);
    }
    bins
}

#[test]
fn count_each_typed_successor_at_its_branch_after_budget_and_fp() {
    let a = [
        R0,
        R31,
        &[0x20, 8, 4, 0x40],
        B,
        &[5],
        C,
        &[0x0b],
        STORE,
        CHARGE,
        &[4],
        TO_B,
        GATED_C,
        RESUME,
        &[3],
    ]
    .concat();
    let b = [R0, R31, STORE, A, CHARGE, &[3], RESUME, &[2]].concat();
    let c = [
        R31,
        &[0x20, 8, 4, 0x40],
        STORE,
        CALL,
        &[0x0b],
        A,
        CHARGE,
        &[2],
        RESUME,
        &[1],
    ]
    .concat();
    let code = fragment(&a, &b, &c);
    // B flushes r31 before assigning NPC. C only flushes inside a helper arm.
    assert_eq!(
        bins(&code),
        [2, 33, 65 + 33 + 2, 65 + 33 * 33 + 1, 2, 33, 1, 33]
    );
    let mut pairs = [0; 18];
    assert_eq!(carry(&code, &mut pairs), Some(9));
    let last = HEAD.len() + a.len() - RESUME.len() - 1;
    assert_eq!(pairs[6] as usize, last - GATED_C.len() - 2);
    assert_eq!(pairs[8] as usize, last - 2);
    assert_eq!(carry(&code, &mut pairs[..17]), None);
}

#[test]
fn an_early_return_is_a_barrier_even_without_a_call() {
    let a = [STORE, B, CHARGE, &[4], TO_B, RESUME, &[3]].concat();
    let halt = &[0x20, 39, 4, 0x40, 0x41, 2, 0x0f, 0x0b][..];
    let b = [R31, halt, A, STORE, CHARGE, &[3], RESUME, &[2]].concat();
    assert_eq!(
        bins(&fragment(&a, &b, &[])),
        [33, 65 + (33 + 1) * 33 + 1, 1, 33]
    );
}

#[test]
fn unconditional_edges_to_opaque_targets_only_credit_available_loads() {
    let a = [R0, R31, CALL, STORE, &[0x0c, 0]].concat();
    let b = [R0, R31, STORE, &[0x0c, 2]].concat();
    assert_eq!(
        bins(&fragment(&a, &b, &[])),
        [2, 33, 65 + 2 * 33 * 33 + 1, 2, 33]
    );
    let a = [R31, CALL, &[0x0c, 0]].concat();
    assert_eq!(bins(&fragment(&a, &b, &[])), [1, 2, 33]);
}

#[test]
fn only_canonical_slots_count_and_nested_edges_never_bypass_entry() {
    let wrong = &[0x20, 0, 0x28, 2, 20, 0x21, 9][..];
    let padded = &[0x20, 0, 0x28, 2, 0x94, 0, 0x21, 8][..];
    let nested = &[2, 0x40, 0x0c, 1, 0x0b][..];
    let a = [wrong, padded, R0, R0, R31, nested].concat();
    let code = fragment(&a, R0, &[]);
    assert_eq!(bins(&code), [1, 2, 1]);
    let mut short = code.clone();
    short.remove(short.len() - 4);
    assert_eq!(carry(&short, &mut [0; 8]), None);
    let mut malformed = code;
    malformed[4095] = 0xff;
    assert_eq!(carry(&malformed, &mut [0; 8]), None);
}
