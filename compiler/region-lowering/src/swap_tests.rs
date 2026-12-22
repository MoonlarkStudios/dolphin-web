// SPDX-License-Identifier: GPL-2.0-or-later
use super::{LOAD, lower_swap};
use crate::decode::instructions;

const FRAME: &[u8] = &[
    9, 3, 0x7f, 2, 0x7e, 1, 0x7c, 1, 0x7f, 32, 0x7f, 16, 0x7c, 3, 0x7f, 4, 0x7b, 2, 0x7f, 0x20, 0,
    0x2d, 0, 1, 0x41, 2, 0x71, 4, 0x40, 0x41, 1, 0x0f, 0x0b, 0x20, 0, 0x28, 2, 0, 0x21, 56, 0x20,
    0, 0x28, 2, 0, 0x21, 57, 0x20, 0, 0x28, 2, 0xf0, 5, 0x21, 58,
];
const FP_MASK: &[u8] = &[
    0x20, 0, 0x28, 2, 16, 0x41, 0x80, 0xc0, 0, 0x71, 0x45, 0x21, 64,
];
const LABELS: &[u8] = &[2, 0x40, 3, 0x40, 2, 0x40, 2, 0x40];
const FP_GUARD: &[u8] = &[
    0x20, 64, 4, 0x40, 2, 0x40, 2, 0x40, 0x20, 56, 0x41, 4, 0x6b, 0x41, 2, 0x78, 0x0e, 1, 0, 1,
    0x0b, 0x20, 0, 0x20, 56, 0x36, 2, 0, 0x20, 0, 0x20, 56, 0x36, 2, 4, 0x20, 0, 0x20, 58, 0x36, 2,
    0xf0, 5, 0x41, 1, 0x0f, 0x0b, 0x0b,
];
const TABLE: &[u8] = &[0x20, 56, 0x41, 4, 0x6b, 0x41, 2, 0x78, 0x0e, 1, 0, 1, 0x0b];
const HEAP: &[u8] = &[0x41, 0x80, 0x80, 0x80, 0x90, 0];
const END: &[u8] = &[0x1a, 0x0b, 0x0b, 0x0b, 0x41, 0, 0x0b];

#[test]
fn hoist_once_preserve_raw_word_and_map_sites_on_both_sides_of_each_edit() {
    let head = [FRAME, FP_MASK, LABELS, FP_GUARD, TABLE].concat();
    let live = &[0x20, 2, 0x73, 0x1a][..]; // observe the original little-endian load
    let guard = &[0x41, 1, 4, 0x7f][..];
    let helper = &[5, 0x20, 0, 0x20, 1, 0x10, 0x80, 0x80, 0x80, 0x80, 0, 0x0b][..];
    let first = head.len() + HEAP.len();
    let second = first + LOAD.len() + live.len() + guard.len() + HEAP.len();
    let fp = (FRAME.len() + FP_MASK.len() + LABELS.len() + 2) as u32;
    let a = (head.len() + 1) as u32;
    let b = (second - HEAP.len() + 1) as u32;
    let hint = b - 3;
    let import = (second + LOAD.len() + 6) as u32;
    for count in [2, 3] {
        let mut code = [&head[..], HEAP, LOAD, live, guard, HEAP, LOAD, helper, END].concat();
        code[17] = count;
        let mut sites = [27, fp, a, a, hint, b, import];
        let mut out = [0; 384];
        let summary = lower_swap(&code, &mut sites, &mut out[..code.len() - 4]).unwrap();
        assert_eq!(summary.swaps, 2);
        assert_eq!(summary.probe_offset, first + 10);
        assert_eq!(summary.output_bytes, code.len() - 4);
        assert_eq!(
            sites,
            [29, fp + 10, a + 10, a + 10, hint + 3, b + 3, import - 4]
        );

        let k = 63 + count;
        let t = k + 1;
        let swap = &[
            0xfd, 0x5c, 0, 0, 0x22, t, 0xfd, 0x1b, 0, 0x21, 2, 0x20, t, 0x20, k, 0xfd, 0x80, 2,
            0xfd, 0x1b, 0,
        ][..];
        let expected = [
            &[10][..],
            &code[1..19],
            &[2, 0x7b],
            &code[19..FRAME.len()],
            FP_MASK,
            &[0x41, 0x83, 0x84, 4, 0xfd, 0x11, 0x21, k],
            LABELS,
            FP_GUARD,
            TABLE,
            HEAP,
            swap,
            live,
            guard,
            HEAP,
            swap,
            helper,
            END,
        ]
        .concat();
        assert_eq!(&out[..summary.output_bytes], expected);
    }
}

#[test]
fn never_rewrite_partial_matches_stores_or_bytes_in_an_immediate() {
    let head = [FRAME, LABELS, TABLE].concat();
    let mut out = [0; 384];
    let mut prefix = [head.as_slice(), HEAP, LOAD, &[0x1a]].concat();
    let only = [head.as_slice(), HEAP, LOAD, END].concat();
    assert_eq!(lower_swap(&only, &mut [], &mut out), None);
    for (at, value) in [(0, 0x2f), (1, 1), (2, 4), (4, 3), (9, 0x78), (27, 0x73)] {
        let mut altered = *LOAD;
        altered[at] = value;
        let code = [prefix.as_slice(), HEAP, &altered, END].concat();
        assert_eq!(lower_swap(&code, &mut [], &mut out), None);
    }
    // An f64 literal contains the five-byte load and set. The following
    // standalone swap starts at a real boundary but consumes no load.
    prefix.extend([0x44, 0, 0, 0]);
    prefix.extend_from_slice(LOAD);
    prefix.extend([0x1a, 0x1a]);
    // A store uses the same rotate pair. Keep it and its scalar address.
    prefix.extend_from_slice(HEAP);
    prefix.extend_from_slice(&LOAD[5..]);
    prefix.extend([0x36, 0, 0]);
    let code = [prefix.as_slice(), HEAP, LOAD, END].concat();
    let summary = lower_swap(&code, &mut [], &mut out).unwrap();
    assert_eq!(summary.swaps, 2);
    let keep = &prefix[head.len() + HEAP.len() + LOAD.len()..];
    let after = summary.probe_offset + 21;
    assert_eq!(&out[after..after + keep.len()], keep);
}

#[test]
fn reject_unknown_locals_late_errors_and_overlapping_sites_without_moving_offsets() {
    let load = [HEAP, LOAD, &[0x1a]].concat();
    let prefix = [FRAME, LABELS, TABLE, &load, HEAP].concat();
    let code = [prefix.as_slice(), LOAD, END].concat();
    let second = prefix.len() as u32;
    let mut out = [0; 320];
    for at in second..second + LOAD.len() as u32 {
        let mut sites = [27, at];
        assert_eq!(lower_swap(&code, &mut sites, &mut out), None);
        assert_eq!(sites, [27, at]);
    }
    for mut sites in [[0, 27], [27, 18], [27, code.len() as u32], [27, u32::MAX]] {
        let old = sites;
        assert_eq!(lower_swap(&code, &mut sites, &mut out), None);
        assert_eq!(sites, old);
    }
    let mut sites = [27];
    assert_eq!(
        lower_swap(&code, &mut sites, &mut out[..code.len() - 5]),
        None
    );
    for end in 0..code.len() {
        assert_eq!(lower_swap(&code[..end], &mut sites, &mut out), None);
    }
    // Validate the input with its original declarations. Adding scratch
    // locals must never make an invalid local reference acceptable.
    let invalid = [prefix.as_slice(), LOAD, &[0x20, 65, 0x1a], END].concat();
    assert!(instructions(&invalid).unwrap().any(|op| op.is_err()));
    assert_eq!(lower_swap(&invalid, &mut sites, &mut out), None);
    assert_eq!(sites, [27]);
}

#[cfg(feature = "research")]
#[test]
fn select_disjoint_reversals_and_share_the_threshold() {
    use super::{lower_all_swaps, lower_other_swaps};

    let head = [FRAME, LABELS, TABLE].concat();
    let one = [head.as_slice(), HEAP, LOAD, &[0x1a]].concat();
    let mixed = [one.as_slice(), &LOAD[5..], END].concat();
    let mut out = [0; 384];
    assert_eq!(lower_other_swaps(&mixed, &mut [], &mut out), None);
    assert_eq!(lower_swap(&mixed, &mut [], &mut out), None);
    let summary = lower_all_swaps(&mixed, &mut [], &mut out).unwrap();
    assert_eq!(summary.output_bytes, mixed.len() - 8);
    assert_eq!(summary.swaps, 2);

    // The five-byte load prefix is part of a constant. A separate
    // reversal follows it, then a store consuming another reversal.
    let prefix = [one.as_slice(), &[0x44, 0, 0, 0], LOAD, &[0x1a, 0x1a]].concat();
    let store = [HEAP, &LOAD[5..], &[0x36, 0, 0]].concat();
    let code = [prefix.as_slice(), &store, HEAP, END].concat();
    let a = prefix.len() as u32 + 1;
    let b = a + store.len() as u32;
    let mut sites = [27, a, a, b];
    let summary = lower_other_swaps(&code, &mut sites, &mut out).unwrap();
    assert_eq!(summary.swaps, 2);
    assert_eq!(summary.output_bytes, code.len() - 12);
    assert_eq!(sites, [29, a - 1, a - 1, b - 12]);
    let first = one.len() + 9 + 10;
    assert_eq!(summary.probe_offset, first);
    assert_eq!(
        &out[first..first + 12],
        &[0x20, 2, 0xfd, 0x11, 0x20, 65, 0xfd, 0x80, 2, 0xfd, 0x1b, 0]
    );
    let second = prefix.len() + HEAP.len();
    for at in second..second + LOAD.len() - 5 {
        let mut overlap = [27, a, at as u32];
        assert_eq!(lower_other_swaps(&code, &mut overlap, &mut out), None);
        assert_eq!(overlap, [27, a, at as u32]);
    }
    let mut late = [27, a, b];
    assert_eq!(
        lower_all_swaps(&code[..code.len() - 1], &mut late, &mut out),
        None
    );
    assert_eq!(late, [27, a, b]);
}
