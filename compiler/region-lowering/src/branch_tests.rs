// SPDX-License-Identifier: GPL-2.0-or-later
use crate::{lower_branches, lower_branches_before_repeat, lower_repeat};

// Three block entries at guest addresses 4, 8 and 12.
const HEAD: &[u8] = &[
    9, 3, 0x7f, 2, 0x7e, 1, 0x7c, 1, 0x7f, 32, 0x7f, 16, 0x7c, 3, 0x7f, 4, 0x7b, 2, 0x7f, 0x20, 0,
    0x2d, 0, 1, 0x41, 2, 0x71, 4, 0x40, 0x41, 1, 0x0f, 0x0b, 0x20, 0, 0x28, 2, 4, 0x21, 56, 0x20,
    0, 0x28, 2, 4, 0x21, 57, 0x20, 0, 0x28, 2, 12, 0x21, 58, 2, 0x40, 3, 0x40, 2, 0x40, 2, 0x40, 2,
    0x40, 2, 0x40, 0x20, 56, 0x41, 4, 0x6b, 0x41, 2, 0x78, 0x0e, 3, 0, 1, 2, 3, 0x0b,
];
const TAKEN: &[u8] = &[0x41, 1, 4, 0x40, 0x20, 0, 0x41, 12, 0x21, 57, 0x1a, 5];
const OTHER: &[u8] = &[0x20, 0, 0x41, 8, 0x21, 57, 0x1a, 0x0b];
const CHARGE: &[u8] = &[
    0x20, 0, 0x20, 8, 0x36, 2, 20, 0x20, 57, 0x21, 56, 0x20, 58, 0x41, 2, 0x6b, 0x22, 58, 0x41, 0,
    0x4c, 0x0d, 4,
];
const TO_8: &[u8] = &[0x20, 56, 0x41, 8, 0x46, 0x0d, 0];
const TO_12: &[u8] = &[0x20, 56, 0x41, 12, 0x46, 0x0d, 1];
const MISS: &[u8] = &[0x41, 0, 0x21, 63, 0x0c, 3];
const END: &[u8] = &[0x0b, 1, 0x0b, 1, 0x0b, 0x0b, 0x0b, 0x41, 0, 0x0b];
const HINT: usize = HEAD.len() + TAKEN.len() + OTHER.len() + CHARGE.len() - 2;

#[test]
fn forward_pair_retains_the_first_test_and_skips_only_the_redundant_one() {
    for (first, last, label) in [(TO_8, TO_12, 1), (TO_12, TO_8, 0)] {
        let mut body = [HEAD, TAKEN, OTHER, CHARGE, first, last, MISS, END].concat();
        let mut offsets = [27, HINT as u32];
        let result = lower_branches(&mut body, &mut offsets, &mut [0; 32]).unwrap();
        assert_eq!(result.redirected, 1);
        assert_eq!(offsets, [27, HINT as u32 - 6]);
        assert_eq!(
            &body[HINT - 6..result.output_bytes],
            [&[0x0d, 4][..], first, &[0x0c, label], END].concat()
        );
        assert_eq!(body[result.probe_offset], 0x0c);
    }
}

#[test]
fn external_miss_preserves_return_flag_reset_and_skips_only_the_loop_head() {
    let mut body = [HEAD, TAKEN, OTHER, CHARGE, TO_8, MISS, END].concat();
    body[HEAD.len() + 7] = 16;
    let length = body.len();
    let result = lower_branches(&mut body, &mut [], &mut [0; 32]).unwrap();
    assert_eq!(result.output_bytes, length - 6);
    assert_eq!(
        &body[result.probe_offset - 4..result.probe_offset + 2],
        &[0x41, 0, 0x21, 63, 0x0c, 2]
    );
}

#[test]
fn unknown_or_relocated_targets_and_failed_mode_checks_cannot_bypass_dispatch() {
    let mut external = TAKEN.to_vec();
    external[7] = 16;
    let mut back = TAKEN.to_vec();
    back[7] = 4;
    let guarded = &[0x20, 56, 0x41, 8, 0x46, 0x20, 64, 0x45, 0x71, 0x0d, 0][..];
    let mut body = [HEAD, &external, OTHER, CHARGE, TO_8, MISS, END].concat();
    for index in [
        HEAD.len() - 10,
        HEAD.len() + 7,
        HINT + 3,
        body.len() - END.len() - 1,
    ] {
        let original = body.clone();
        let mut site = [index as u32];
        assert_eq!(lower_branches(&mut body, &mut site, &mut [0; 32]), None);
        assert_eq!(body, original);
        assert_eq!(site[0], index as u32);
    }
    for mut code in [
        [HEAD, &back, OTHER, CHARGE, TO_8, MISS, END].concat(),
        [HEAD, &external, OTHER, CHARGE, guarded, MISS, END].concat(),
        [HEAD, TAKEN, OTHER, CHARGE, TO_8, MISS, END].concat(),
        [HEAD, TAKEN, OTHER, CHARGE, TO_8, TO_12, MISS, &[0x0b, 0xff]].concat(),
    ] {
        let original = code.clone();
        assert_eq!(lower_branches(&mut code, &mut [], &mut [0; 32]), None);
        assert_eq!(code, original);
    }
}

// Compare the batch decision to the full standalone pass on the actual
// post-branch bytes, including successful compaction in a sibling block.
fn check_scan(source: &[u8], changed: bool, may_repeat: bool, repeats: bool) {
    let mut code = source.to_vec();
    let mut standalone = code.clone();
    let scan = lower_branches_before_repeat(&mut code, &mut [], &mut [0; 64]).unwrap();
    let expected = lower_branches(&mut standalone, &mut [], &mut [0; 64]);
    assert_eq!(scan.summary, expected);
    assert_eq!(code, standalone);
    assert_eq!(scan.summary.is_some(), changed);
    assert_eq!(scan.may_repeat, may_repeat);
    let size = scan.summary.map_or(code.len(), |s| s.output_bytes);
    let result = lower_repeat(&code[..size], &mut [], &mut [0; 512]);
    assert_eq!(result.is_some(), repeats);
    assert!(result.is_none() || scan.may_repeat);
}

#[test]
fn both_conditional_arms_and_unconditional_self_edges_require_analysis() {
    let mut taken = TAKEN.to_vec();
    taken[7] = 4;
    let mut other = OTHER.to_vec();
    other[3] = 4;
    for body in [
        [HEAD, &taken, OTHER, CHARGE, TO_8, MISS, END].concat(),
        [HEAD, TAKEN, &other, CHARGE, TO_12, MISS, END].concat(),
        [HEAD, &taken[4..11], CHARGE, MISS, END].concat(),
    ] {
        check_scan(&body, false, true, true);
    }
    // Signed five-byte encoding of 0x80000000, in the head and the arm.
    let high = &[0x41, 0x80, 0x80, 0x80, 0x80, 0x78][..];
    let at = HEAD.windows(3).position(|b| b == [0x41, 4, 0x6b]).unwrap();
    let code = [
        &HEAD[..at],
        high,
        &HEAD[at + 2..],
        &[0x20, 0],
        high,
        &[0x21, 57, 0x1a],
        CHARGE,
        MISS,
        END,
    ]
    .concat();
    check_scan(&code, false, true, true);
}

#[test]
fn compaction_preserves_the_proof_and_a_sibling_can_still_repeat() {
    let forward = [HEAD, TAKEN, OTHER, CHARGE, TO_8, TO_12, MISS].concat();
    check_scan(&[&forward[..], END].concat(), true, false, false);
    let mut external = TAKEN.to_vec();
    external[7] = 16;
    check_scan(
        &[HEAD, &external, OTHER, CHARGE, TO_8, MISS, END].concat(),
        true,
        false,
        false,
    );

    // The second body assigns 8 to NPC. Its labels are one level closer.
    let mut charge = CHARGE.to_vec();
    *charge.last_mut().unwrap() = 3;
    let second = [
        &forward[..],
        &[11],
        &OTHER[..7],
        &charge,
        &[0x41, 0, 0x21, 63, 0x0c, 2],
        &END[2..],
    ]
    .concat();
    check_scan(&second, true, true, true);
}

#[test]
fn absence_requires_a_complete_decoded_walk_and_presence_is_only_a_hint() {
    let hidden = [
        0xfd, 12, 0x41, 4, 0x21, 57, 0x1a, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0x1a,
    ];
    let ordinary = [HEAD, &hidden, &[0x41, 4, 0x1a], END].concat();
    check_scan(&ordinary, false, false, false);
    let opaque = [HEAD, &[0x20, 0, 0x41, 4, 0x21, 57, 0x1a], END].concat();
    check_scan(&opaque, false, true, false);
    let mut truncated = ordinary[..ordinary.len() - 1].to_vec();
    assert!(lower_branches_before_repeat(&mut truncated, &mut [], &mut [0; 64]).is_none());
    let mut original = ordinary.clone();
    assert!(lower_branches_before_repeat(&mut original, &mut [20], &mut [0; 64]).is_none());
    assert!(lower_branches_before_repeat(&mut original, &mut [], &mut []).is_none());
    assert_eq!(original, ordinary);
}
