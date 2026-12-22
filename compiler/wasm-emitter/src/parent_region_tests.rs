// SPDX-License-Identifier: GPL-2.0-or-later
use super::{CALLEE, CALLER, CallRegion, PAD, SPLIT, WORDS, count};
use crate::{ParentRegionCode, ParentSite, emit_parent_frame, emit_parent_region};

const SITE: ParentSite = ParentSite {
    start: 0x8000_0300,
    end: 0x8000_0340,
    continuation: 0x8000_030c,
    depth: 4,
    label: 2,
};

fn emit(site: ParentSite, out: &mut [u8]) -> Option<ParentRegionCode> {
    let path = CallRegion::decode(&WORDS, SPLIT).unwrap();
    emit_parent_region(&path, CALLER, CALLEE, site, out)
}

#[test]
fn insertion_protects_three_owners_and_preserves_the_original_branch_on_refusal() {
    let mut body = [0xa5; 2048];
    let code = emit(SITE, &mut body).unwrap();
    assert_eq!((code.i32_count, code.i64_count), (46, 1));
    assert!(code.heap < code.hot && code.hot < code.second);
    assert!(code.second < code.continuation && code.continuation < code.refusal);
    assert_eq!(code.refusal, code.length);
    assert_eq!(body[code.length], 0xa5);
    assert_eq!(&body[..2], &[2, 0x40]);
    assert_eq!(&body[code.heap..code.heap + 5], PAD);
    let checks = &body[..code.hot];
    assert_eq!(count(checks, &[0x4f, 0x0d, 0]), 6); // two stores, four loads
    assert_eq!(count(checks, &[0x49, 0x0d, 0]), 6); // two stores x three owners
    assert_eq!(count(checks, &[0x46, 0x0d, 0]), 2); // pending store aliases
    // Both store offsets must be checked against the entire parent interval.
    for offset in [71, 72] {
        let parent = [
            0x20, offset, 0x41, 0x80, 6, 0x6b, 0x41, 0xc0, 0, 0x49, 0x0d, 0,
        ];
        assert_eq!(count(checks, &parent), 1);
    }
    let pc = [0x20, 56, 0x41, 0x80, 0x82, 0x80, 0x80, 0x78, 0x47, 0x0d, 0];
    let depth = [0x20, 0, 0x28, 2, 0xa0, 0x91, 5, 0x0d, 0];
    let budget = [0x20, 58, 0x22, 65, 0x41, 14, 0x4c, 0x0d, 0];
    assert_eq!(count(checks, &pc), 1);
    assert_eq!(count(checks, &depth), 1);
    assert_eq!(count(checks, &budget), 1);
    assert_eq!(&body[code.hot..code.hot + 5], &[0x20, 66, 0x20, 71, 0x6a]);
    assert_eq!(body[code.second], 0x20);
    assert_eq!(
        &body[code.continuation..code.continuation + 5],
        &[0x20, 66, 0x20, 77, 0x6a]
    );
    for limit in 0..code.length {
        assert_eq!(emit(SITE, &mut body[..limit]), None);
    }
    assert_eq!(emit(SITE, &mut body[..code.length]), Some(code));
}

#[test]
fn returns_update_the_frame_before_exhaustion_mismatch_or_direct_resume() {
    let mut body = [0; 2048];
    for (depth, label) in [(2, 0), (4, 1), (64, 62)] {
        let site = ParentSite {
            depth,
            label,
            ..SITE
        };
        let code = emit(site, &mut body).unwrap();
        let emitted = &body[..code.length];
        let publish = [0x20, 0, 0x20, 78, 0x36, 2, 0];
        assert_eq!(count(emitted, &publish), 1); // Carry, no intermediate publication
        let tail = [
            0x20,
            0,
            0x20,
            65,
            0x36,
            2,
            0xf0,
            5, // final downcount store
            0x20,
            78,
            0x22,
            56,
            0x21,
            57,
            0x20,
            65,
            0x22,
            58,
            0x41,
            0,
            0x4c,
            0x0d,
            depth as u8 + 2, // $X
            0x20,
            56,
            0x41,
            0x8c,
            0x86,
            0x80,
            0x80,
            0x78,
            0x47,
            0x0d,
            depth as u8, // $D
            0x0c,
            label as u8 + 1,
            0x0b, // parent continuation, end $refuse
        ];
        assert!(emitted.ends_with(&tail));
    }
}

#[test]
fn deferred_frame_omits_only_three_stores_and_keeps_the_original_exits() {
    const PCS: &[u8; 14] = &[
        0x20, 0, 0x20, 78, 0x36, 2, 0, // PC
        0x20, 0, 0x20, 78, 0x36, 2, 4, // NPC
    ];
    const REGISTERS: &[u8; 16] = &[
        0x20, 0, 0x20, 67, 0x36, 2, 0xe0, 6, // LR
        0x20, 0, 0x20, 68, 0x36, 2, 0xe4, 6, // CTR
    ];
    const BUDGET: &[u8; 8] = &[0x20, 0, 0x20, 65, 0x36, 2, 0xf0, 5];
    let mut immediate = [0; 4096];
    let mut deferred = [0; 4096];
    let mut longest = [WORDS[4]; CallRegion::MAX_WORDS];
    let at = longest.len() - WORDS.len();
    longest[at..].copy_from_slice(&WORDS);
    // Minimal prefix without stores, two stores, then the maximum prefix
    // with the opposite leaf condition and reversed continuation order.
    longest[at + 14] ^= 1 << 24;
    longest.swap(at + 8, at + 9);
    for (words, depth, label) in [
        (&WORDS[5..], 2, 0),
        (&WORDS[..], 4, 1),
        (&longest[..], 64, 62),
    ] {
        let path = CallRegion::decode(words, words.len() - 10).unwrap();
        let site = ParentSite {
            depth,
            label,
            ..SITE
        };
        let a = emit_parent_region(&path, CALLER, CALLEE, site, &mut immediate).unwrap();
        let b = emit_parent_frame(&path, CALLER, CALLEE, site, &mut deferred).unwrap();
        assert_eq!(
            b,
            ParentRegionCode {
                length: a.length - 22,
                refusal: a.refusal - 22,
                ..a
            }
        );
        let original = &immediate[..a.length];
        let changed = &deferred[..b.length];
        let start = original.windows(PCS.len()).position(|w| w == PCS).unwrap();
        assert!(start > a.continuation);
        let tail = original[start..]
            .strip_prefix(PCS)
            .unwrap()
            .strip_prefix(REGISTERS)
            .unwrap()
            .strip_prefix(BUDGET)
            .unwrap();
        assert!(tail.starts_with(&[0x20, 78, 0x22, 56, 0x21, 57, 0x20, 65, 0x22, 58]));
        assert_eq!(&changed[..start], &original[..start]);
        assert_eq!(changed[start..].strip_prefix(REGISTERS), Some(tail));
        assert_eq!(count(changed, PCS), 0);
        assert_eq!(count(changed, BUDGET), 0);
    }
}

#[test]
fn deferred_frame_still_requires_a_proven_parent_and_complete_output() {
    let path = CallRegion::decode(&WORDS, SPLIT).unwrap();
    let emit_frame =
        |site, scratch: &mut [u8]| emit_parent_frame(&path, CALLER, CALLEE, site, scratch);
    let mut scratch = [0; 2048];
    let code = emit_frame(SITE, &mut scratch).unwrap();
    assert_eq!(emit_frame(SITE, &mut scratch[..code.length - 1]), None);
    assert_eq!(emit_frame(SITE, &mut scratch[..code.length]), Some(code));
    for site in [
        ParentSite {
            start: CALLER,
            ..SITE
        },
        ParentSite {
            continuation: SITE.end,
            ..SITE
        },
        ParentSite { depth: 1, ..SITE },
        ParentSite {
            label: SITE.depth - 1,
            ..SITE
        },
    ] {
        assert_eq!(emit_frame(site, &mut scratch), None);
    }
}

// Decode the limited instruction vocabulary of the synthetic call. Local
// opcodes can also occur inside a signed address, field offset or mask.
fn skip_leb(bytes: &[u8], at: &mut usize) {
    while bytes[*at] & 0x80 != 0 {
        *at += 1;
    }
    *at += 1;
}

#[test]
fn no_parent_writes_until_commit_and_no_early_publication_or_calls() {
    let mut body = [0; 2048];
    let code = emit(SITE, &mut body).unwrap();
    let mut at = 0;
    let mut parent_writes = 0;
    let mut diff_writes = 0;
    while at < code.length {
        let start = at;
        let op = body[at];
        at += 1;
        match op {
            2 | 4 | 0x0c => at += 1,
            0x0d => {
                assert_eq!(body[at] == 0, start < code.hot);
                at += 1;
            }
            0x20..=0x22 => {
                let local = body[at];
                at += 1;
                match local {
                    0 => assert_eq!(op, 0x20), // read-only state pointer
                    56..=58 if op != 0x20 => {
                        assert!(start > code.continuation);
                        parent_writes += 1;
                    }
                    56 | 58 | 65..=110 => {}
                    111 => {
                        assert!(start > code.hot);
                        diff_writes += usize::from(op == 0x22);
                    }
                    _ => panic!("unexpected local {local} at byte {start}"),
                }
            }
            0x28 | 0x2d | 0x36 | 0x37 => {
                if matches!(op, 0x36 | 0x37) {
                    assert!(start >= code.hot);
                }
                at += 1; // alignment
                skip_leb(&body, &mut at);
            }
            0x41 | 0x42 => skip_leb(&body, &mut at),
            0x0b
            | 0x45..=0x47
            | 0x49
            | 0x4c
            | 0x4f
            | 0x50
            | 0x6a
            | 0x6b
            | 0x71..=0x73
            | 0x77
            | 0x78
            | 0x7d
            | 0x83
            | 0x84
            | 0x86
            | 0xad => {}
            _ => panic!("unexpected opcode {op:#x} at byte {start}"),
        }
    }
    assert_eq!(at, code.length);
    assert_eq!((parent_writes, diff_writes), (3, 1));
}

#[test]
fn reject_bad_parent_bounds_physical_aliases_and_impossible_depths() {
    let mut body = [0; 2048];
    for (start, end, continuation) in [
        (SITE.start + 1, SITE.end, SITE.continuation),
        (SITE.start, SITE.end + 2, SITE.continuation),
        (SITE.start, SITE.end, SITE.continuation + 1),
        (SITE.start, SITE.end, SITE.start),
        (SITE.start, SITE.end, SITE.end),
        (SITE.end, SITE.start, SITE.continuation),
        (SITE.start, 0xffff_fffc, SITE.continuation),
        (0, 0x40, 4),
        (0x817f_fff8, 0x8180_0004, 0x817f_fffc),
        (CALLER - 4, CALLER + 4, CALLER),
        (CALLEE + 20, CALLEE + 28, CALLEE + 24),
        (0xc000_0100, 0xc000_0140, 0xc000_0104),
        (0xc000_0200, 0xc000_0240, 0xc000_0204),
    ] {
        let site = ParentSite {
            start,
            end,
            continuation,
            ..SITE
        };
        assert_eq!(emit(site, &mut body), None);
    }
    for (depth, label) in [
        (0, 0),
        (1, 0),
        (2, 1),
        (64, 63),
        (65, 0),
        (u32::MAX, 0),
        (64, u32::MAX),
    ] {
        assert_eq!(
            emit(
                ParentSite {
                    depth,
                    label,
                    ..SITE
                },
                &mut body
            ),
            None
        );
    }
    let upper = ParentSite {
        start: 0xc17f_fff8,
        end: 0xc180_0000,
        continuation: 0xc17f_fffc,
        ..SITE
    };
    assert!(emit(upper, &mut body).is_some());
}
