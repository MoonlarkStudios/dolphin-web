// SPDX-License-Identifier: GPL-2.0-or-later
use super::{Body, condition, emit_fragment};
use powerpc_ir::Region;
use region_optimizer::Plan;

fn region(first: u32, bit: u32, set: bool, second: u32) -> Region {
    let bo = if set { 12 } else { 4 };
    let branch = (16 << 26) | (bo << 21) | (bit << 16) | 12;
    // A taken skips B. B jumps back to the word before A.
    Region::decode(0x8000_3000, [first, branch, second, 0x4bff_fff0]).unwrap()
}

#[test]
fn every_cr_field_uses_the_internal_comparison_and_branch_polarity() {
    for bit in 0..32 {
        let low = 0xa0 + 8 * (bit / 4) as u8; // 672 + 8 * field, ULEB low byte
        let high = low + 4;
        let expected: &[u8] = match bit % 4 {
            0 => &[0x28, 2, high, 5, 0x41, 0x80, 0x80, 0x80, 0x80, 4, 0x71],
            1 => &[0x29, 3, low, 5, 0x42, 0, 0x55],
            2 => &[0x28, 2, low, 5, 0x45],
            _ => &[0x28, 2, high, 5, 0x41, 0x80, 0x80, 0x80, 0xc0, 0, 0x71],
        };
        for set in [false, true] {
            let test = region(0x3863_0001, bit, set, 0x3863_ffff).condition();
            let mut storage = [0; 16];
            let mut body = Body::new(&mut storage);
            condition(&mut body, test).unwrap();
            let end = body.len();
            assert_eq!(&storage[..2], &[0x20, 0]);
            assert_eq!(&storage[2..2 + expected.len()], expected);
            let suffix: &[u8] = if set { &[] } else { &[0x45] };
            assert_eq!(&storage[2 + expected.len()..end], suffix);
        }
    }
}

#[test]
fn dispatch_and_jump_point_into_complete_padded_tail_calls() {
    let mut storage = [0xcc; 512];
    for bit in 0..32 {
        let program = region(0x3bff_8000, bit, bit % 2 == 0, 0x3bff_7fff);
        for plan in [Plan::baseline(program), Plan::optimized(program)] {
            storage.fill(0xcc);
            let body = emit_fragment(plan, &mut storage).unwrap();
            assert!(body.dispatch + 5 < body.jump);
            assert_eq!(body.length, body.jump + 6);
            assert_eq!(storage[body.length - 1], 0x0b);
            assert!(storage[body.length..].iter().all(|&byte| byte == 0xcc));
            for at in [body.dispatch, body.jump] {
                assert_eq!(
                    &storage[at - 3..at + 5],
                    &[0x20, 0, 0x12, 0x80, 0x80, 0x80, 0x80, 0]
                );
            }
        }
    }
}

fn occurrences(code: &[u8], pattern: &[u8]) -> usize {
    code.windows(pattern.len())
        .filter(|bytes| *bytes == pattern)
        .count()
}

#[test]
fn forwarding_retains_direct_entry_and_delayed_stores_cover_both_exits() {
    let program = region(0x3be0_0001, 2, true, 0x3bff_ffff);
    let mut storage = [0; 512];
    for (plan, loads, commits) in [
        (Plan::baseline(program), 2, 1),
        (Plan::optimized(program), 1, 2),
    ] {
        let body = emit_fragment(plan, &mut storage).unwrap();
        let code = &storage[..body.length];
        // Count static sites. At most one first-result commit runs.
        assert_eq!(occurrences(code, &[0x20, 0, 0x28, 2, 0x90, 1]), loads);
        assert_eq!(
            occurrences(code, &[0x20, 0, 0x20, 1, 0x36, 2, 0x90, 1]),
            commits
        );
        assert_eq!(occurrences(code, &[0x6a, 0x36, 2, 0x90, 1]), 1);
    }
    let literal = region(0x3800_0001, 31, false, 0x3800_ffff);
    let body = emit_fragment(Plan::optimized(literal), &mut storage).unwrap();
    assert_eq!(occurrences(&storage[..body.length], &[0x28, 2, 20]), 0);
}

#[test]
fn load_and_short_output_never_publish_a_partial_fragment() {
    let load = region(0x3863_0001, 1, false, 0x8063_0000);
    let mut storage = [0xcc; 512];
    assert_eq!(emit_fragment(Plan::optimized(load), &mut storage), None);
    assert_eq!(storage, [0xcc; 512]);
    let plan = Plan::optimized(region(0x3863_0001, 0, false, 0x3863_0002));
    let expected = emit_fragment(plan, &mut storage).unwrap();
    let mut reused = [0; 512];
    for size in 0..expected.length {
        assert_eq!(emit_fragment(plan, &mut reused[..size]), None);
    }
    assert_eq!(
        emit_fragment(plan, &mut reused[..expected.length]),
        Some(expected)
    );
    assert_eq!(&reused[..expected.length], &storage[..expected.length]);
}
