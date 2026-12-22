// SPDX-License-Identifier: GPL-2.0-or-later
use super::{CallMode, CallRegion, PAD, emit_call_region};

#[path = "parent_region_tests.rs"]
mod parent;

// Preserve the public function's original local assignments.
const BUDGET: u8 = 1;
const NEXT: u8 = 14;

const CALLER: u32 = 0x8000_0100;
const CALLEE: u32 = 0x8000_0200;
const SPLIT: usize = 7;
const WORDS: [u32; 17] = [
    // stwu r1,-32(r1); mflr r0; stw r0,36(r1); lwz r12,0(r3);
    // or r3,r7,r8; mtctr r12; bctrl.
    0x9421_ffe0,
    0x7c08_02a6,
    0x9001_0024,
    0x8183_0000,
    0x7ce3_4378,
    0x7d89_03a6,
    0x4e80_0421,
    // lwz r0,36(r1); mtlr r0; addi r1,r1,32; blr.
    0x8001_0024,
    0x7c08_03a6,
    0x3821_0020,
    0x4e80_0020,
    // lwz r5,0(r3); lwz r6,0(r4); cmplw r5,r6; beqlr; addi r7,r7,1; blr.
    0x80a3_0000,
    0x80c4_0000,
    0x7c05_3040,
    0x4d82_0020,
    0x38e7_0001,
    0x4e80_0020,
];

fn count(code: &[u8], pattern: &[u8]) -> usize {
    code.windows(pattern.len())
        .filter(|w| *w == pattern)
        .count()
}

#[test]
fn exposes_distinct_commit_branch_continuation_and_refusal_sites() {
    let path = CallRegion::decode(&WORDS, SPLIT).unwrap();
    for mode in [CallMode::Carry, CallMode::Materialize] {
        let mut body = [0xa5; 2048];
        let f = emit_call_region(&path, CALLER, CALLEE, mode, &mut body).unwrap();
        assert!(f.heap < f.hot && f.hot < f.second && f.second < f.continuation);
        assert!(f.continuation < f.dispatch && f.dispatch < f.fallback);
        for site in [f.hot, f.second, f.continuation, f.fallback] {
            assert_eq!(body[site], 0x20);
        }
        assert_eq!(body[f.heap - 1], 0x41);
        for immediate in [f.heap, f.dispatch, f.delegate] {
            assert_eq!(&body[immediate..immediate + 5], PAD);
        }
        for index in [f.dispatch, f.delegate] {
            assert_eq!(&body[index - 3..index], &[0x20, 0, 0x12]);
        }
        assert_eq!(f.fallback + 3, f.delegate);
        assert_eq!(f.delegate + 6, f.length);
        assert_eq!(body[f.length], 0xa5);
        for limit in 0..f.length {
            assert_eq!(
                emit_call_region(&path, CALLER, CALLEE, mode, &mut body[..limit]),
                None
            );
        }
        assert_eq!(
            emit_call_region(&path, CALLER, CALLEE, mode, &mut body[..f.length]),
            Some(f)
        );
    }
}

#[test]
fn reuse_checks_the_span_and_still_reloads_after_both_stores() {
    let mut code = [0; 2048];
    let emit = |words: &[u32], mode, code: &mut [u8]| {
        let path = CallRegion::decode(words, SPLIT).unwrap();
        emit_call_region(&path, CALLER, CALLEE, mode, code)
    };
    let carried = emit(&WORDS, CallMode::Carry, &mut code).unwrap();
    let reused = emit(&WORDS, CallMode::Reuse, &mut code).unwrap();
    assert!(reused.hot < carried.hot);
    let checks = |op| count(&code[..reused.hot], &[op, 0x0d, 0]);
    assert_eq!(checks(0x4f), 4); // One store span, one prefix load, two leaf loads.
    assert_eq!(checks(0x49), 4); // Both stores against both code ranges.
    assert!(code[reused.continuation..].starts_with(&[0x20, 2, 0x20, 8, 0x6a, 0x28, 2, 0]));

    let mut different = WORDS;
    different[SPLIT] = 0x8001_0020;
    assert!(emit(&different, CallMode::Carry, &mut code).is_some());
    assert!(emit(&different, CallMode::Reuse, &mut code).is_none());
}

#[test]
fn refuses_invalid_overlapping_or_aliased_code() {
    let path = CallRegion::decode(&WORDS, SPLIT).unwrap();
    let mut body = [0; 2048];
    for (caller, callee) in [
        (CALLER + 1, CALLEE),
        (CALLER, CALLEE + 2),
        (CALLER, CALLER + 40),
        (CALLER, (CALLER - 20) | 0x4000_0000),
        (CALLER, 0xffff_fffc),
        (0x817f_ffd8, CALLEE),
    ] {
        assert_eq!(
            emit_call_region(&path, caller, callee, CallMode::Carry, &mut body),
            None
        );
    }
    assert!(emit_call_region(&path, CALLER, CALLER + 44, CallMode::Carry, &mut body).is_some());
}

#[test]
fn all_guards_precede_effects_and_carry_eliminates_internal_publication() {
    let path = CallRegion::decode(&WORDS, SPLIT).unwrap();
    let mut materialized = [0; 2048];
    let mut live = [0; 2048];
    let a = emit_call_region(
        &path,
        CALLER,
        CALLEE,
        CallMode::Materialize,
        &mut materialized,
    )
    .unwrap();
    let b = emit_call_region(&path, CALLER, CALLEE, CallMode::Carry, &mut live).unwrap();
    assert_eq!(&materialized[..a.hot], &live[..b.hot]);
    let preflight = &live[..b.hot];
    assert_eq!(count(preflight, &[0x4f, 0x0d, 0]), 6); // all checked addresses
    assert_eq!(count(preflight, &[0x49, 0x0d, 0]), 4); // two stores x two owners
    assert_eq!(count(preflight, &[0x46, 0x0d, 0]), 2); // load vs both pending stores
    assert_eq!(count(preflight, &[0x36, 2]), 0);
    assert_eq!(
        count(preflight, &[0x22, BUDGET, 0x41, 14, 0x4c, 0x0d, 0]),
        1
    );
    let publish_pc = &[0x20, 0, 0x20, NEXT, 0x36, 2, 0];
    assert_eq!(count(&materialized[..a.length], publish_pc), 4);
    assert_eq!(count(&live[..b.length], publish_pc), 1);
    assert_eq!(count(&live[b.hot..b.length], &[0x0d, 0]), 0);
    for cycles in [8, 4, 2, 5] {
        let charge = [0x20, BUDGET, 0x41, cycles, 0x6b, 0x21, BUDGET];
        assert_eq!(count(&materialized[..a.length], &charge), 1);
        assert_eq!(count(&live[..b.length], &charge), 1);
    }
}
