// SPDX-License-Identifier: GPL-2.0-or-later
use super::lower_edge;

#[cfg(feature = "research")]
#[path = "edge/deferred_tests.rs"]
mod deferred;

// Three dispatch labels at PCs 4, 8 and 12.
const HEAD: &[u8] = &[
    9, 3, 0x7f, 2, 0x7e, 1, 0x7c, 1, 0x7f, 32, 0x7f, 16, 0x7c, 3, 0x7f, 4, 0x7b, 2, 0x7f, 0x20, 0,
    0x2d, 0, 1, 0x41, 2, 0x71, 4, 0x40, 0x41, 1, 0x0f, 0x0b, 0x20, 0, 0x28, 2, 4, 0x21, 56, 0x20,
    0, 0x28, 2, 4, 0x21, 57, 0x20, 0, 0x28, 2, 12, 0x21, 58, 2, 0x40, 3, 0x40, 2, 0x40, 2, 0x40, 2,
    0x40, 2, 0x40, 0x20, 56, 0x41, 4, 0x6b, 0x41, 2, 0x78, 0x0e, 3, 0, 1, 2, 3, 0x0b,
];
const A: &[u8] = &[0x20, 0, 0x41, 4, 0x21, 57, 0x1a];
const B: &[u8] = &[0x20, 0, 0x41, 8, 0x21, 57, 0x1a];
const C: &[u8] = &[0x20, 0, 0x41, 12, 0x21, 57, 0x1a];
const CONDITION: &[u8] = &[0x41, 0x7f]; // nonzero, not canonical true
const IF: &[u8] = &[4, 0x40];
const FLUSH: &[u8] = &[0x20, 0, 0x20, 39, 0x36, 2, 0x90, 1];
const CHARGE: &[u8] = &[
    0x20, 57, 0x21, 56, 0x20, 58, 0x41, 2, 0x6b, 0x22, 58, 0x41, 0, 0x4c, 0x0d,
];
const TO_B: &[u8] = &[0x20, 56, 0x41, 8, 0x46, 0x0d, 0];
const TO_C: &[u8] = &[0x20, 56, 0x41, 12, 0x46, 0x0d, 1];
const RESET: &[u8] = &[0x41, 0, 0x21, 63, 0x0c, 3];
const END: &[u8] = &[0x0b, 0x0b, 0x0b, 0x41, 0, 0x0b];

// A direct entry to B or C overwrites both incoming frame locals.
const REST: &[&[u8]] = &[
    &[0x0b],
    A,
    CHARGE,
    &[3, 0x41, 0, 0x21, 63, 0x0c, 2, 0x0b],
    A,
    CHARGE,
    &[2, 0x41, 0, 0x21, 63, 0x0c, 1],
    END,
];
const EXPIRE: &[u8] = &[0x20, 57, 0x1b, 0x22, 57, 0x21, 56, 0x0c, 4];

#[test]
fn two_direct_arms_follow_the_predicate_even_with_reversed_pc_tests() {
    let rest = REST.concat();
    let before = [HEAD, CONDITION, IF, B, &[5], C, &[0x0b], FLUSH, CHARGE].concat();
    let code = [before.as_slice(), &[4], TO_C, TO_B, RESET, &rest].concat();
    let budget = (before.len() - 1) as u32;
    let later = (code.len() - rest.len() + A.len() + CHARGE.len()) as u32;
    let mut sites = [27, budget, budget, later];
    let mut out = [0; 320];
    let summary = lower_edge(&code, &mut sites, &mut out[..code.len() - 18]).unwrap();
    assert_eq!((summary.edges, summary.output_bytes), (1, code.len() - 18));
    assert_eq!(summary.probe_offset, (budget - 18 + 4) as usize);
    assert_eq!(sites, [27, budget - 18, budget - 18, later - 18]);
    let expected = [
        HEAD,
        CONDITION,
        &[0x21, 57],
        FLUSH,
        &[2, 0x40],
        &CHARGE[4..],
        &[0, 0x20, 57, 0x0d, 1, 0x0c, 2, 0x0b],
        &B[2..4],
        &C[2..4],
        EXPIRE,
        &rest,
    ]
    .concat();
    assert_eq!(&out[..summary.output_bytes], expected);
}

#[test]
fn a_direct_target_that_reads_the_frame_receives_both_pcs() {
    let rest = REST.concat();
    let cold = &[0x20, 56, 0x1a][..]; // B consumes the incoming PC
    for (a, b, inverted) in [(B, C, true), (C, B, false)] {
        let before = [HEAD, CONDITION, IF, a, &[5], b, &[0x0b], CHARGE].concat();
        let code = [
            before.as_slice(),
            &[4],
            TO_B,
            TO_C,
            RESET,
            &[0x0b],
            cold,
            &rest[1..],
        ]
        .concat();
        let mut sites = [(before.len() - 1) as u32];
        let mut out = [0; 320];
        let summary = lower_edge(&code, &mut sites, &mut out).unwrap();
        let probe = sites[0] as usize + 4 + usize::from(inverted);
        assert_eq!(summary.probe_offset, probe);
        assert_eq!(
            code.len() - summary.output_bytes,
            12 - usize::from(inverted)
        );
        assert_eq!(out[probe - 1] == 0x45, inverted);
        assert_eq!(
            &out[probe..probe + 11],
            &[0x0d, 2, 0x41, 8, 0x22, 57, 0x21, 56, 0x0c, 1, 0x0b]
        );
        assert_eq!(&out[probe + 11..probe + 15], [&a[2..4], &b[2..4]].concat());
    }
}

#[test]
fn an_earlier_target_uses_the_original_head_even_when_no_bytes_are_saved() {
    let rest = REST.concat();
    let before = [HEAD, CONDITION, IF, A, &[5], B, &[0x0b], CHARGE].concat();
    let code = [before.as_slice(), &[4], TO_B, RESET, &rest].concat();
    let budget = (before.len() - 1) as u32;
    let mut sites = [budget];
    let mut out = [0; 320];
    let summary = lower_edge(&code, &mut sites, &mut out).unwrap();
    assert_eq!((summary.edges, summary.output_bytes), (1, code.len()));
    assert_eq!(sites, [budget - 18]);
    let expected = [
        HEAD,
        CONDITION,
        &[0x21, 57, 2, 0x40],
        &CHARGE[4..],
        &[0, 0x20, 57, 0x45, 0x0d, 1, 0x41, 4, 0x22, 57, 0x21, 56],
        &RESET[..5],
        &[4, 0x0b],
        &A[2..4],
        &B[2..4],
        EXPIRE,
        &rest,
    ]
    .concat();
    assert_eq!(&out[..summary.output_bytes], expected);
}

#[test]
fn a_chain_of_high_pcs_moves_each_hint_by_its_own_prefix() {
    let mut code = HEAD[..HEAD.len() - 13].to_vec();
    let pc = [0x41, 0x80, 0x80, 0x80, 0x80, 0x78];
    code.extend(pc);
    code.extend_from_slice(&HEAD[HEAD.len() - 11..]);
    let head_site = (HEAD.len() - 12) as u32;
    let arm = |lo| [&[0x20, 0, 0x41, lo][..], &pc[2..], &[0x21, 57, 0x1a]].concat();
    let test = |lo, label| [&[0x20, 56, 0x41, lo][..], &pc[2..], &[0x46, 0x0d, label]].concat();
    let a = arm(0x80);
    let b = arm(0x84);
    let c = arm(0x88);
    let first = [CONDITION, IF, &b, &[5], &c, &[0x0b], CHARGE].concat();
    code.extend(&first);
    let x = (code.len() - 1) as u32;
    code.extend([4]);
    code.extend(test(0x84, 0));
    code.extend(test(0x88, 1));
    code.extend(RESET);
    code.extend([0x0b]);
    code.extend([CONDITION, IF, &c, &[5], &a, &[0x0b], CHARGE].concat());
    let y = (code.len() - 1) as u32;
    code.extend([3]);
    code.extend(test(0x88, 0));
    code.extend([0x41, 0, 0x21, 63, 0x0c, 2, 0x0b]);
    code.extend(&a);
    code.extend(CHARGE);
    let z = (code.len() - 1) as u32;
    code.extend([2, 0x41, 0, 0x21, 63, 0x0c, 1]);
    code.extend(END);
    let mut out = [0; 400];
    let mut sites = [x, y, z];
    let summary = lower_edge(&code, &mut sites, &mut out).unwrap();
    assert_eq!((summary.edges, summary.output_bytes), (2, code.len() - 27));
    assert_eq!(sites, [x - 26, y - 52, z - 27]);
    for site in &sites[..2] {
        let at = *site as usize;
        assert_eq!(&out[at..at + 6], &[0x0d, 0, 0x20, 57, 0x0d, 1]);
    }
    let mut bad = [head_site, x, y];
    assert!(lower_edge(&code, &mut bad, &mut out).is_none());
    assert_eq!(bad, [head_site, x, y]);
    let mut missing = [x, z];
    assert!(lower_edge(&code, &mut missing, &mut out).is_none());
    assert_eq!(missing, [x, z]);
}

#[test]
fn malformed_or_unexpected_relocations_cannot_change_an_edit() {
    let rest = REST.concat();
    let before = [HEAD, CONDITION, IF, B, &[5], C, &[0x0b], CHARGE].concat();
    let code = [before.as_slice(), &[4], TO_B, TO_C, RESET, &rest].concat();
    let budget = (before.len() - 1) as u32;
    let mut out = [0; 320];
    for bad in [
        [27, 27],                                        // absent budget hint
        [budget, 27],                                    // out of order
        [(HEAD.len() + CONDITION.len()) as u32, budget], // hint on original if
        [budget, budget + 1],                            // branch depth
        [budget, budget + 7],                            // hint on original PC test
        [budget, code.len() as u32],
    ] {
        let mut sites = bad;
        assert!(lower_edge(&code, &mut sites, &mut out).is_none());
        assert_eq!(sites, bad);
    }
    let mut sites = [budget];
    assert!(lower_edge(&code, &mut sites, &mut out[..code.len() - 19]).is_none());
    assert!(lower_edge(&code[..code.len() - 1], &mut sites, &mut out).is_none());
    assert_eq!(sites, [budget]);
}

#[test]
fn reject_gated_duplicate_dependent_and_growing_choices() {
    let rest = REST.concat();
    let gated = &[0x20, 56, 0x41, 8, 0x46, 0x20, 64, 0x45, 0x71, 0x0d, 0][..];
    let distant = &[0x20, 0, 0x41, 0x80, 0x80, 0x80, 0x80, 0x78, 0x21, 57, 0x1a][..];
    let dependent = [&[0x0b, 0x20, 57, 0x1a][..], &rest[1..]].concat();
    for (other, test, suffix) in [
        (A, gated, rest.as_slice()),
        (B, TO_B, &rest),
        (A, TO_B, &dependent),
        (distant, TO_B, &rest),
    ] {
        let before = [HEAD, CONDITION, IF, B, &[5], other, &[0x0b], CHARGE].concat();
        let code = [before.as_slice(), &[4], test, RESET, suffix].concat();
        let mut sites = [(before.len() - 1) as u32];
        assert!(lower_edge(&code, &mut sites, &mut [0; 320]).is_none());
    }
}
