// SPDX-License-Identifier: GPL-2.0-or-later
use super::lower_cycle;

// Dispatch PCs 4, 8 and 12 in that order.
const HEAD: &[u8] = &[
    9, 3, 0x7f, 2, 0x7e, 1, 0x7c, 1, 0x7f, 32, 0x7f, 16, 0x7c, 3, 0x7f, 4, 0x7b, 2, 0x7f, 0x20, 0,
    0x2d, 0, 1, 0x41, 2, 0x71, 4, 0x40, 0x41, 1, 0x0f, 0x0b, 0x20, 0, 0x28, 2, 4, 0x21, 56, 0x20,
    0, 0x28, 2, 4, 0x21, 57, 0x20, 0, 0x28, 2, 12, 0x21, 58, 2, 0x40, 3, 0x40, 2, 0x40, 2, 0x40, 2,
    0x40, 2, 0x40, 0x20, 56, 0x41, 4, 0x6b, 0x41, 2, 0x78, 0x0e, 3, 0, 1, 2, 3, 0x0b,
];
const END: &[u8] = &[0x0b, 0x0b, 0x0b, 0x41, 0, 0x0b];
const CHARGE: &[u8] = &[
    0x20, 57, 0x21, 56, 0x20, 58, 0x41, 2, 0x6b, 0x22, 58, 0x41, 0, 0x4c, 0x0d,
];
const TO_A: &[u8] = &[0x20, 0, 0x41, 4, 0x21, 57, 0x1a];
const TO_B: &[u8] = &[0x20, 0, 0x41, 8, 0x21, 57, 0x1a];
const TO_C: &[u8] = &[0x20, 0, 0x41, 12, 0x21, 57, 0x1a];
const FORWARD_B: &[u8] = &[0x20, 56, 0x41, 8, 0x46, 0x0d, 0];
const FORWARD_C: &[u8] = &[0x20, 56, 0x41, 12, 0x46, 0x0d, 1];
const RESET: &[u8] = &[0x41, 0, 0x21, 63, 0x0c];
const CALL: &[u8] = &[0x10, 0x80, 0x80, 0x80, 0x80, 0];

#[test]
fn adjacent_preserves_forward_exit_and_moves_duplicate_sites() {
    let a = [TO_B, CHARGE, &[4], FORWARD_B, RESET, &[3, 0x0b]].concat();
    let b = [CALL, TO_A, CHARGE, &[3], RESET, &[2, 0x0b]].concat();
    let code = [HEAD, &a, &b, CALL, END].concat();
    let budget = (HEAD.len() + TO_B.len() + CHARGE.len() - 1) as u32;
    let first = (HEAD.len() + a.len() + 1) as u32;
    let last = first + b.len() as u32;
    let mut sites = [27, budget, budget, first, last];
    let mut out = [0; 256];
    let summary = lower_cycle(&code, &mut sites, &mut out).unwrap();
    assert_eq!(summary.output_bytes, code.len() + 28);
    assert_eq!(summary.cycles, 1);
    assert_eq!(sites, [27, budget + 18, budget + 18, first + 18, last + 28]);
    assert_eq!(out[17], 3);
    let at = sites[1] as usize;
    assert_eq!(out[at + 1], 5);
    assert_eq!(&out[at + 2..at + 9], FORWARD_B);
    assert_eq!(out[at + 14], 4);
    let latch = summary.probe_offset;
    assert_eq!(
        &out[latch - 7..latch + 5],
        &[0x20, 56, 0x41, 4, 0x46, 0x22, 65, 0x0d, 0, 0x0b, 0x0c, 2]
    );
}

#[test]
fn middle_body_preserves_nested_target_and_retargets_outgoing_branch() {
    let a = [TO_C, CHARGE, &[4], FORWARD_C, RESET, &[3, 0x0b]].concat();
    let middle = &[
        2, 0x40, 0x41, 1, 0x0d, 0, 0x41, 1, 0x0d, 1, 0x0c, 3, 0x0b, 0x0b,
    ][..];
    let mut code = [HEAD, &a, middle, TO_A, CHARGE, &[2], RESET, &[1], END].concat();
    code[17] = 3;
    let mut out = [0; 256];
    let summary = lower_cycle(&code, &mut [], &mut out).unwrap();
    assert_eq!(summary.output_bytes, code.len() + 43);
    assert_eq!(out[17], 4);
    assert_eq!(out[summary.probe_offset - 1], 66);
    let at = HEAD.len() + a.len() + 33;
    assert_eq!(&out[at..at + 11], &middle[..11]);
    assert_eq!(out[at + 11], 4);
    assert_eq!(out[at + middle.len() + TO_A.len() + CHARGE.len()], 3);
}

#[test]
fn decline_ambiguous_or_unrepresentable_edits_without_publishing_sites() {
    let a = [TO_C, CHARGE, &[4], FORWARD_C, RESET, &[3, 0x0b]].concat();
    let c = [TO_A, CHARGE, &[2], RESET, &[1], END].concat();
    let code = [HEAD, &a, CALL, &[0x0b], &c].concat();
    let site = (HEAD.len() + a.len() + 1) as u32;
    let mut out = [0; 256];
    for mut sites in [
        [site, 27],
        [site, site + 1],
        [27, HEAD.len() as u32 + 3],
        [27, u32::MAX],
    ] {
        let before = sites;
        assert!(lower_cycle(&code, &mut sites, &mut out).is_none());
        assert_eq!(sites, before);
    }
    let mut sites = [site];
    assert!(lower_cycle(&code, &mut sites, &mut out[..code.len() + 42]).is_none());
    assert_eq!(sites, [site]);
    for opaque in [&[0x41, 0, 0x0e, 0, 0][..], &[0x0c, 0x81, 0]] {
        let code = [HEAD, &a, CALL, opaque, &[0x0b], &c].concat();
        assert!(lower_cycle(&code, &mut sites, &mut out).is_none());
        assert_eq!(sites, [site]);
    }
    let code = [HEAD, TO_C, CHARGE, &[4], RESET, &[3, 0x0b, 0x0b], &c].concat();
    assert!(lower_cycle(&code, &mut [], &mut out).is_none());
}
