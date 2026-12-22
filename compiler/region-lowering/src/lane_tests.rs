// SPDX-License-Identifier: GPL-2.0-or-later
use super::lower_lanes;
use crate::Summary;
use crate::decode::instructions;

const HEAD: &[u8] = &[
    9, 3, 0x7f, 2, 0x7e, 1, 0x7c, 1, 0x7f, 32, 0x7f, 16, 0x7c, 3, 0x7f, 4, 0x7b, 2, 0x7f, 0x20, 0,
    0x2d, 0, 1, 0x41, 2, 0x71, 4, 0x40, 0x41, 1, 0x0f, 0x0b, 0x20, 0, 0x28, 2, 0, 0x21, 56, 0x20,
    0, 0x28, 2, 0, 0x21, 57, 0x20, 0, 0x28, 2, 0xf0, 5, 0x21, 58, 2, 0x40, 3, 0x40, 2, 0x40, 2,
    0x40, 0x20, 56, 0x41, 4, 0x6b, 0x41, 2, 0x78, 0x0e, 1, 0, 1, 0x0b,
];
const END: &[u8] = &[0x0b, 0x0b, 0x0b, 0x41, 0, 0x0b];
const HEAP: &[u8] = &[0x41, 0x80, 0x80, 0x80, 0x90, 0, 0x1a];

fn store(local: u8, offset: u16) -> [u8; 8] {
    [
        0x20,
        0,
        0x20,
        local,
        0x39,
        3,
        offset as u8 | 0x80,
        (offset >> 7) as u8,
    ]
}

#[test]
fn exact_bits_and_first_probe_boundary_for_every_fpr_and_f64_local() {
    let mut out = [0; 160];
    for local in [6].into_iter().chain(40..=55) {
        for offset in (160..672).step_by(16) {
            let a = store(local, offset);
            let b = store(local, offset + 8);
            let code = [HEAD, &a, &b, END].concat();
            let vector = [0x20, 0, 0x20, local, 0xfd, 0x14, 0xfd, 0x0b, 3, a[6], a[7]];
            let expected = [HEAD, &vector, END].concat();
            let summary = lower_lanes(&code, &mut [], &mut out[..expected.len()]).unwrap();
            assert_eq!(
                summary,
                Summary {
                    probe_offset: HEAD.len(),
                    output_bytes: code.len() - 5,
                    lanes: 1,
                    ..Summary::default()
                }
            );
            let result = &out[..summary.output_bytes];
            assert_eq!(result, expected);
            assert_eq!(lower_lanes(result, &mut [], &mut [0; 160]), None);
        }
    }
}

#[test]
fn remap_hints_and_duplicate_sites_while_preserving_guard_and_other_stores() {
    let guard = &[0x41, 1, 4, 0x40];
    let guest = &[
        0x20, 1, 0x20, 6, 0x39, 3, 0xa0, 1, 0x20, 1, 0x20, 6, 0x39, 3, 0xa8, 1,
    ];
    let prefix = [HEAD, HEAP, guest].concat();
    let pair = [store(6, 160), store(6, 168)].concat();
    let vector = &[0x20, 0, 0x20, 6, 0xfd, 0x14, 0xfd, 0x0b, 3, 0xa0, 1];
    let tail = [HEAP, &[0x0b], END].concat();
    let mut code = [&prefix[..], &pair, guard, &pair, &pair, &tail].concat();
    let mut expected = [&prefix[..], vector, guard, vector, vector, &tail].concat();
    code[17] = 3;
    expected[17] = 3;
    let a = HEAD.len() as u32 + 1;
    let hint = (prefix.len() + pair.len() + 2) as u32;
    let b = (code.len() - tail.len() + 1) as u32;
    let mut sites = [27, a, hint, b, b];
    let mut out = [0; 256];
    let summary = lower_lanes(&code, &mut sites, &mut out).unwrap();
    assert_eq!(summary.lanes, 3);
    assert_eq!(summary.probe_offset, prefix.len());
    assert_eq!(sites, [27, a, hint - 5, b - 15, b - 15]);
    assert_eq!(&out[..summary.output_bytes], expected);
}

#[test]
fn ignore_a_complete_pair_inside_a_vector_literal() {
    let pair = [store(55, 656), store(55, 664)].concat();
    let prefix = [HEAD, &[0xfd, 0x0c], &pair, &[0x1a]].concat();
    let code = [&prefix[..], &pair, END].concat();
    let mut out = [0; 160];
    let summary = lower_lanes(&code, &mut [], &mut out).unwrap();
    assert_eq!(summary.lanes, 1);
    assert_eq!(summary.probe_offset, prefix.len());
    assert_eq!(&out[..prefix.len()], prefix);
}

#[test]
fn compose_before_endian_and_decline_its_extended_frame() {
    let reverse = &[
        0x20, 2, 0x41, 8, 0x77, 0x41, 0xff, 0x81, 0xfc, 7, 0x71, 0x20, 2, 0x41, 8, 0x78, 0x41,
        0x80, 0xfe, 0x83, 0x78, 0x71, 0x72, 0x1a,
    ];
    let code = [
        HEAD,
        &store(40, 240),
        &store(40, 248),
        reverse,
        reverse,
        HEAP,
        END,
    ]
    .concat();
    let heap = (code.len() - END.len() - HEAP.len() + 1) as u32;
    let mut sites = [27, heap];
    let mut lanes = [0; 192];
    let mut swapped = [0; 192];
    let first = lower_lanes(&code, &mut sites, &mut lanes).unwrap();
    let input = &lanes[..first.output_bytes];
    let second = crate::lower_all_swaps(input, &mut sites, &mut swapped).unwrap();
    assert_eq!(first.lanes, 1);
    assert_eq!(second.swaps, 2);
    assert_eq!(sites, [29, heap - 5 + 10 - 22]);
    assert_eq!(
        &swapped[first.probe_offset + 10..second.probe_offset],
        &input[first.probe_offset..first.probe_offset + 11]
    );

    let mut sites = [27, heap];
    let reversed = crate::lower_all_swaps(&code, &mut sites, &mut swapped).unwrap();
    let input = &swapped[..reversed.output_bytes];
    assert_eq!(lower_lanes(input, &mut sites, &mut lanes), None);
    assert_eq!(sites, [29, heap + 10 - 22]);
}

#[test]
fn require_one_aligned_register_same_source_and_exact_encoding() {
    let mut out = [0; 160];
    let first = store(6, 160);
    let next = store(6, 168);
    for (a, b) in [
        (store(6, 144), store(6, 152)),
        (store(6, 672), store(6, 680)),
        (next, store(6, 176)),
        (next, first),
        (first, store(6, 184)),
        (first, store(40, 168)),
        (store(39, 160), store(39, 168)),
        (store(56, 160), store(56, 168)),
    ] {
        assert_eq!(
            lower_lanes(&[HEAD, &a, &b, END].concat(), &mut [], &mut out),
            None
        );
    }
    for i in 0..16 {
        let mut pair = [first, next].concat();
        pair[i] ^= 1;
        assert_eq!(
            lower_lanes(&[HEAD, &pair, END].concat(), &mut [], &mut out),
            None
        );
    }
    let padded = [HEAD, &first[..7], &[0x81, 0], &next, END].concat();
    assert!(instructions(&padded).unwrap().all(|op| op.is_ok()));
    assert_eq!(lower_lanes(&padded, &mut [], &mut out), None);
    let separated = [HEAD, &first, &[0x01], &next, END].concat();
    assert_eq!(lower_lanes(&separated, &mut [], &mut out), None);
}

#[test]
fn refuse_unpinned_frame_or_reassigned_state_pointer_anywhere() {
    let pair = [store(6, 160), store(6, 168)].concat();
    let mut out = [0; 160];
    let mut code = [HEAD, &pair, END].concat();
    code[6] = 0x7d;
    assert_eq!(lower_lanes(&code, &mut [], &mut out), None);
    for write in [&[0x20, 1, 0x21, 0][..], &[0x20, 1, 0x22, 0, 0x1a]] {
        for code in [
            [HEAD, write, &pair, END].concat(),
            [HEAD, &pair, write, END].concat(),
        ] {
            assert!(instructions(&code).unwrap().all(|op| op.is_ok()));
            assert_eq!(lower_lanes(&code, &mut [], &mut out), None);
        }
    }
}

#[test]
fn refuse_overlaps_bad_sites_short_buffers_and_late_errors_without_moving_sites() {
    let pair = [store(6, 160), store(6, 168)].concat();
    let code = [HEAD, &pair, HEAP, &pair, END].concat();
    let heap = (HEAD.len() + pair.len() + 1) as u32;
    let second = heap + HEAP.len() as u32 - 1;
    let mut out = [0; 160];
    for at in second..second + 16 {
        let mut sites = [27, heap, at];
        assert_eq!(lower_lanes(&code, &mut sites, &mut out), None);
        assert_eq!(sites, [27, heap, at]);
    }
    for mut sites in [
        [0, heap],
        [heap, 27],
        [heap, heap + 1],
        [heap, code.len() as u32],
    ] {
        let before = sites;
        assert_eq!(lower_lanes(&code, &mut sites, &mut out), None);
        assert_eq!(sites, before);
    }
    let mut sites = [27, heap];
    assert_eq!(
        lower_lanes(&code, &mut sites, &mut out[..code.len() - 11]),
        None
    );
    for end in 0..code.len() {
        assert_eq!(lower_lanes(&code[..end], &mut sites, &mut out), None);
    }
    assert_eq!(sites, [27, heap]);
}
