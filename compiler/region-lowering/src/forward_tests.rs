// SPDX-License-Identifier: GPL-2.0-or-later
use super::{Block, analyze, load_bytes};
use crate::dispatch::Dispatch;

// Three bodies, each independently reachable from the dense head.
const HEAD: &[u8] = &[
    9, 3, 0x7f, 2, 0x7e, 1, 0x7c, 1, 0x7f, 32, 0x7f, 16, 0x7c, 3, 0x7f, 4, 0x7b, 2, 0x7f, 0x20, 0,
    0x2d, 0, 1, 0x41, 2, 0x71, 4, 0x40, 0x41, 1, 0x0f, 0x0b, 0x20, 0, 0x28, 2, 4, 0x21, 56, 0x20,
    0, 0x28, 2, 4, 0x21, 57, 0x20, 0, 0x28, 2, 12, 0x21, 58, 2, 0x40, 3, 0x40, 2, 0x40, 2, 0x40, 2,
    0x40, 2, 0x40, 0x20, 56, 0x41, 4, 0x6b, 0x41, 2, 0x78, 0x0e, 3, 0, 1, 2, 3, 0x0b,
];
const END: &[u8] = &[0x0b, 0x0b, 0x0b, 0x41, 0, 0x0b];
const R0: &[u8] = &[0x20, 0, 0x28, 2, 20, 0x21, 8];
const R1: &[u8] = &[0x20, 0, 0x28, 2, 24, 0x21, 9];
const R31: &[u8] = &[0x20, 0, 0x28, 2, 0x90, 1, 0x21, 39];
const FLUSH: &[u8] = &[0x20, 0, 0x20, 8, 0x36, 2, 20];
const WRITE: &[u8] = &[0x41, 7, 0x21, 8];
const IF: &[u8] = &[0x20, 56, 4, 0x40];
const NEXT: &[u8] = &[0x0c, 0];
const MAYBE: &[u8] = &[0x20, 56, 0x0d, 0];
const CALL: &[u8] = &[0x10, 0x80, 0x80, 0x80, 0x80, 0];

fn blocks(a: &[u8], b: &[u8], c: &[u8]) -> Option<[Block; 64]> {
    let code = [HEAD, a, &[0x0b], b, &[0x0b], c, END].concat();
    analyze(&code, &Dispatch::parse(&code)?)
}

#[test]
fn facts_start_empty_even_at_a_direct_successor() {
    let a = [R0, R31, NEXT].concat();
    let b = [R1, NEXT].concat();
    let c = [R31, &[0x0c, 1]].concat(); // back to the loop head
    let found = blocks(&a, &b, &c).unwrap();
    assert_eq!(found[0].start, HEAD.len());
    assert_eq!(found[1].start, HEAD.len() + a.len() + 1);
    assert_eq!(found[2].start, found[1].start + b.len() + 1);
    assert_eq!(found[0].loaded, 0x8000_0001);
    assert_eq!(found[0].available, 0x8000_0001);
    assert_eq!(found[0].targets, 2);
    assert_eq!(found[1].available, 2);
    assert_eq!(found[1].targets, 4);
    assert_eq!(found[2].loaded, 1 << 31);
    assert_eq!(found[2].targets, 0);
    assert_eq!(found[2].available, 0);
}

#[test]
fn only_the_ascending_canonical_prefix_can_be_skipped() {
    let mut msr = [
        HEAD,
        &[0x20, 0, 0x28, 2, 16, 0x21, 65],
        R0,
        NEXT,
        &[0x0b, 0x0b],
        END,
    ]
    .concat();
    msr[17] = 3;
    let found = analyze(&msr, &Dispatch::parse(&msr).unwrap()).unwrap();
    assert_eq!(found[0].loaded, 0);
    assert_eq!(found[0].available, 1);
    let a = [R1, R0, R31, NEXT].concat();
    assert_eq!(blocks(&a, &[], &[]).unwrap()[0].loaded, 2);
    for bad in [
        &[0x20, 0, 0x28, 1, 20, 0x21, 8][..],  // wrong alignment
        &[0x20, 0, 0x28, 2, 20, 0x21, 9],      // wrong local
        &[0x20, 0, 0x28, 2, 0x94, 0, 0x21, 8], // padded offset
        &[0x20, 1, 0x28, 2, 20, 0x21, 8],      // wrong base
    ] {
        let a = [bad, R31, NEXT].concat();
        let first = blocks(&a, &[], &[]).unwrap()[0];
        assert_eq!(first.loaded, 0);
        assert_eq!(first.available, 1 << 31);
    }
}

#[test]
fn direct_edges_intersect_even_when_the_same_target_repeats() {
    let a = [R0, R1, MAYBE, WRITE, &[0x0c, 1]].concat();
    let first = blocks(&a, &[], &[]).unwrap()[0];
    assert_eq!(first.targets, 6);
    assert_eq!(first.available, 2);
    let a = [R0, WRITE, MAYBE, FLUSH, NEXT].concat();
    assert_eq!(blocks(&a, &[], &[]).unwrap()[0].available, 0);
}

#[test]
fn resume_needs_fresh_evidence_after_a_nested_helper() {
    let a = [R0, R1, MAYBE, IF, CALL, &[0x0b], FLUSH, &[0x0c, 3]].concat();
    let b = [R0, R1, IF, CALL, FLUSH, &[0x0b, 0x0c, 2]].concat();
    let c = [R31, &[0x0c, 1]].concat();
    let found = blocks(&a, &b, &c).unwrap();
    assert_eq!(found[0].available, 3); // earlier forward edge
    assert_eq!(found[0].on_resume, 1); // unconditional flush
    assert_eq!(found[1].on_resume, 0); // flush only on the helper arm
    assert_eq!(found[2].on_resume, 1 << 31);
}

#[test]
fn prologue_keeps_load_order_within_both_groups_and_preserves_long_offsets() {
    let r27 = &[0x20, 0, 0x28, 2, 0x80, 1, 0x21, 35][..];
    let loads = [R0, R1, r27, R31].concat();
    let code = [HEAD, &loads, NEXT, &[0x0b, 0x0b], END].concat();
    let block = analyze(&code, &Dispatch::parse(&code).unwrap()).unwrap()[0];
    assert_eq!(load_bytes(block.loaded), loads.len());
    let separator = &[0x03, 0x40][..];
    for (skip, expected) in [
        (0, [separator, &loads].concat()),
        (block.loaded, [&loads[..], separator].concat()),
        (0x8000_0002, [R1, R31, separator, R0, r27].concat()),
    ] {
        let mut out = [0xff; 33];
        let len = block.prologue(&code, skip, separator, &mut out).unwrap();
        assert_eq!(&out[..len], expected);
        assert_eq!(out[len], 0xff);
    }
}

#[test]
fn prologue_refuses_unknown_registers_and_short_buffers_before_writing() {
    let code = [HEAD, R0, NEXT, &[0x0b, 0x0b], END].concat();
    let block = analyze(&code, &Dispatch::parse(&code).unwrap()).unwrap()[0];
    let mut out = [0xff; 8];
    assert_eq!(block.prologue(&code, 2, &[0x0b], &mut out), None);
    assert_eq!(block.prologue(&code, 1, &[0x03, 0x40], &mut out), None);
    let short = &code[..block.start + R0.len() - 1];
    assert_eq!(block.prologue(short, 1, &[0x0b], &mut out), None);
    assert_eq!(out, [0xff; 8]);
}

#[test]
fn nested_effects_can_kill_but_cannot_prove_equality_after_a_join() {
    for effect in [WRITE, CALL, &[0x41, 5, 0x22, 8, 0x1a]] {
        let a = [R0, IF, effect, FLUSH, &[5], R0, &[0x0b], NEXT].concat();
        assert_eq!(blocks(&a, &[], &[]).unwrap()[0].available, 0);
    }
    // A nested jump to body 2, a table and the budget exit are all
    // ineligible. Only the final top-level branch can bypass a load.
    let a = [
        R0,
        IF,
        FLUSH,
        &[0x0c, 2, 5, 0x41, 0, 0x0e, 0, 1, 0x0b],
        &[0x20, 58, 0x0d, 4],
        NEXT,
    ]
    .concat();
    let first = blocks(&a, &[], &[]).unwrap()[0];
    assert_eq!(first.targets, 2);
    assert_eq!(first.available, 1);
}

#[test]
fn calls_and_unknown_stores_require_fresh_evidence() {
    for barrier in [
        CALL,
        &[0x20, 0, 0x20, 8, 0x36, 2, 24],
        &[0x20, 0, 0x20, 8, 0x3b, 1, 20],
        &[0x20, 0, 0x20, 59, 0xfd, 0x0b, 4, 20],
        &[0x20, 0, 0x20, 59, 0xfd, 0x5b, 3, 20, 0],
    ] {
        let a = [R0, R1, R31, barrier, FLUSH, R31, NEXT].concat();
        assert_eq!(blocks(&a, &[], &[]).unwrap()[0].available, 0x8000_0001);
    }
}

#[test]
fn decode_the_entire_fragment_before_trusting_a_forward_edge() {
    let a = [R0, NEXT].concat();
    assert!(blocks(&a, &[], &[0x20, 8, 0x21, 0]).is_none());
    assert!(blocks(&[0x0c, 0x80, 0], &[], &[]).is_none());
    let code = [HEAD, &a, &[0x0b, 0x0b], END, &[0xff]].concat();
    let head = Dispatch::parse(&code).unwrap();
    assert!(analyze(&code, &head).is_none());
    assert!(analyze(&code[..code.len() - 2], &head).is_none());
}
