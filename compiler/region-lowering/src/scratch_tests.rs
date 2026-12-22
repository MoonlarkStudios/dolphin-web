// SPDX-License-Identifier: GPL-2.0-or-later
use super::{dead, independent};
use crate::decode::instructions;
use crate::dispatch::Dispatch;

// Two dispatch entries. The first end after body A opens B, then come
// the dispatcher miss, loop end, shared budget exit and function end.
const HEAD: &[u8] = &[
    9, 3, 0x7f, 2, 0x7e, 1, 0x7c, 1, 0x7f, 32, 0x7f, 16, 0x7c, 3, 0x7f, 4, 0x7b, 2, 0x7f, 0x20, 0,
    0x2d, 0, 1, 0x41, 2, 0x71, 4, 0x40, 0x41, 1, 0x0f, 0x0b, 0x20, 0, 0x28, 2, 4, 0x21, 56, 0x20,
    0, 0x28, 2, 4, 0x21, 57, 0x20, 0, 0x28, 2, 12, 0x21, 58, 2, 0x40, 3, 0x40, 2, 0x40, 2, 0x40, 2,
    0x40, 0x20, 56, 0x41, 4, 0x6b, 0x41, 2, 0x78, 0x0e, 2, 0, 1, 2, 0x0b,
];
const END: &[u8] = &[0x0b, 0x0b, 0x0b, 0x0b, 0x41, 0, 0x0b];
const SET: &[u8] = &[0x20, 9, 0x41, 4, 0x6a, 0x21, 1];
const TEE: &[u8] = &[0x41, 7, 0x22, 1, 0x1a];
const READ: &[u8] = &[0x20, 1, 0x1a];
const IF: &[u8] = &[0x20, 8, 4, 0x40];
const LOOP: &[u8] = &[3, 0x40];

fn check(code: &[u8]) -> Option<()> {
    independent(code, &Dispatch::parse(code)?)
}

fn after_access(suffix: &[u8]) -> bool {
    // Model the original access's address write and its own read. Only
    // the code *after* the complete access is relevant to this proof.
    let code = [HEAD, SET, READ, suffix, END].concat();
    check(&code).unwrap();
    let end = HEAD.len() + SET.len() + READ.len();
    let mut ops = instructions(&code).unwrap();
    ops.find(|item| item.unwrap().end == end).unwrap().unwrap();
    dead(ops)
}

#[test]
fn same_body_needs_a_new_address_before_any_use() {
    assert!(after_access(&[]));
    assert!(!after_access(READ));
    for write in [SET, TEE] {
        assert!(after_access(&[write, READ].concat()));
        assert!(!after_access(&[READ, write].concat()));
    }
    // Opcode-looking bytes in an i32 immediate and the following nop.
    assert!(after_access(&[0x41, 0x20, 1, 0x1a]));
}

#[test]
fn nested_writes_cannot_hide_a_use_on_a_different_path() {
    for suffix in [
        [IF, SET, &[5], READ, &[0x0b]].concat(),
        [IF, TEE, &[0x0b], READ].concat(),
        [LOOP, IF, READ, &[0x0b, 0x0c, 0, 0x0b], SET].concat(),
        [&[2, 0x40, 0x20, 8, 0x0d, 0][..], SET, &[0x0b], READ].concat(),
    ] {
        assert!(!after_access(&suffix));
    }
    assert!(after_access(&[IF, SET, &[0x0b], TEE, READ].concat()));
}

#[test]
fn each_body_requires_its_own_dominating_assignment() {
    let jump = &[0x0c, 0, 0x0b][..]; // A to B
    let back = &[0x0c, 1][..]; // B to loop head
    for bad in [
        [HEAD, SET, jump, READ, &END[1..]].concat(),
        [HEAD, READ, jump, TEE, back, &END[1..]].concat(),
        [HEAD, IF, SET, &[0x0b], READ, END].concat(),
        [HEAD, SET, &END[..2], TEE, READ, &END[2..]].concat(), // dispatcher miss
        [HEAD, SET, &END[..4], READ, &END[4..]].concat(),      // budget exit
    ] {
        assert!(check(&bad).is_none());
    }
    let good = [HEAD, SET, jump, TEE, READ, back, &END[1..]].concat();
    assert_eq!(check(&good), Some(()));
}

#[test]
fn malformed_streams_fail_closed_even_after_an_early_overwrite() {
    let code = [HEAD, SET, TEE, END].concat();
    let head = Dispatch::parse(&code).unwrap();
    for cut in HEAD.len() + SET.len()..code.len() {
        assert!(independent(&code[..cut], &head).is_none());
    }
    let invalid = [HEAD, SET, &[0xff], END].concat();
    assert!(check(&invalid).is_none());
    let mut ops = instructions(&invalid).unwrap();
    ops.find(|item| item.unwrap().end == HEAD.len() + SET.len())
        .unwrap()
        .unwrap();
    assert!(!dead(ops));
}
