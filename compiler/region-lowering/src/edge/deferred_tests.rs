// SPDX-License-Identifier: GPL-2.0-or-later
extern crate alloc;

use self::alloc::vec::Vec;
use super::{A, B, C, CHARGE, END, FLUSH, HEAD, IF, RESET, REST, TO_B, TO_C};
use crate::lower_deferred;

// cmpi cr7,r31,-1 followed by the fused signed LT test.
const STORE: &[u8] = &[
    0x20, 0, 0x20, 39, 0xac, 0x42, 0x7f, 0x7d, 0x42, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff,
    0xff, 0x77, 0x83, 0x22, 4, 0x20, 4, 0x50, 0xad, 0x42, 63, 0x86, 0x84, 0x37, 3, 0xd8, 5,
];
const TEST: &[u8] = &[0x41, 1, 0x20, 39, 0x41, 0x7f, 0x48, 0x41, 1, 0x46, 0x71];
const B_TO_C: &[u8] = &[0x20, 56, 0x41, 12, 0x46, 0x0d, 0];

fn branch(code: &mut Vec<u8>, taken: &[u8], fallthrough: &[u8], direct: &[u8], depth: u8) -> u32 {
    code.extend(
        [
            STORE,
            TEST,
            IF,
            taken,
            &[5],
            fallthrough,
            &[0x0b],
            FLUSH,
            CHARGE,
        ]
        .concat(),
    );
    let hint = (code.len() - 1) as u32;
    code.push(depth);
    code.extend_from_slice(direct);
    code.extend_from_slice(&RESET[..5]);
    code.extend([depth - 1, 0x0b]);
    hint
}

#[test]
fn bypass_only_the_selected_pc_on_a_positive_budget() {
    // Only B kills the field. Vary the position of B independently in
    // the two NPC assignments and in the direct transfer tests.
    for (taken, fallthrough) in [(B, C), (C, B)] {
        for direct in [[TO_C, TO_B].concat(), [TO_B, TO_C].concat()] {
            let mut code = HEAD.to_vec();
            let hint = branch(&mut code, taken, fallthrough, &direct, 4);
            let suffix = [STORE, &REST.concat()[1..]].concat();
            code.extend_from_slice(&suffix);
            let mut sites = [27, hint];
            let mut output = [0; 512];
            let result = lower_deferred(&code, &mut sites, &mut output[..code.len() - 5]).unwrap();
            assert_eq!(result.deferred, 1);
            assert_eq!(result.output_bytes, code.len() - 5);
            assert_eq!(sites, [27, hint + 2]);
            let before_branch = [
                HEAD,
                &taken[2..4],
                &fallthrough[2..4],
                TEST,
                &[0x1b, 0x21, 57], // select, local.set npc
                FLUSH,
                &CHARGE[..CHARGE.len() - 2],
                &[0x4a], // signed remaining budget > 0
                &TO_B[..5],
                &[0x71], // and PC == B
            ]
            .concat();
            assert_eq!(result.probe_offset, before_branch.len());
            let expected = [
                before_branch.as_slice(),
                &TO_B[5..],
                STORE,
                &[0x20, 58, 0x41, 0, 0x4c, 0x0d, 4], // original expiry including zero
                TO_C,
                RESET,
                &[0x0b],
                &suffix,
            ]
            .concat();
            assert_eq!(&output[..result.output_bytes], expected);
        }
    }
}

// A chooses B or C as its direct successor. B can always continue to C.
// All three blocks compare into the same CR field.
fn chain(shared: bool) -> (Vec<u8>, [u32; 3]) {
    let mut code = HEAD.to_vec();
    let (target, direct) = if shared { (C, TO_C) } else { (B, TO_B) };
    let x = branch(&mut code, target, A, direct, 4);
    let y = branch(&mut code, C, A, B_TO_C, 3);
    code.extend([STORE, A, CHARGE].concat());
    let z = (code.len() - 1) as u32;
    code.extend([2, 0x41, 0, 0x21, 63, 0x0c, 1]);
    code.extend_from_slice(END);
    (code, [x, y, z])
}

#[test]
fn do_not_defer_the_overwrite_that_justified_a_predecessor() {
    let (code, [x, y, z]) = chain(false);
    let mut sites = [x, y, z];
    let mut output = [0; 512];
    let result = lower_deferred(&code, &mut sites, &mut output).unwrap();
    assert_eq!((result.deferred, result.output_bytes), (1, code.len() - 5));
    assert_eq!(sites, [x + 2, y - 5, z - 5]);
    let b = x as usize + 2 + TO_B.len() + RESET.len() + 1;
    assert_eq!(&output[b - 5..result.output_bytes], &code[b..]);
}

#[test]
fn two_predecessors_can_rely_on_the_same_unchanged_overwrite() {
    let (code, [x, y, z]) = chain(true);
    let mut sites = [x, y, z];
    let mut output = [0; 512];
    let result = lower_deferred(&code, &mut sites, &mut output).unwrap();
    assert_eq!((result.deferred, result.output_bytes), (2, code.len() - 10));
    assert_eq!(sites, [x + 2, y - 3, z - 10]);
    for (site, depth) in sites.into_iter().zip([4, 3, 2]) {
        let at = site as usize;
        assert_eq!(&output[at..at + 2], &[0x0d, depth]);
    }
    let c = y as usize + 2 + B_TO_C.len() + RESET.len() + 1;
    assert_eq!(&output[c - 10..result.output_bytes], &code[c..]);
}

fn refused(code: &[u8], hints: &[u32], capacity: usize) {
    let mut sites = hints.to_vec();
    let mut output = [0; 512];
    assert!(lower_deferred(code, &mut sites, &mut output[..capacity]).is_none());
    assert_eq!(sites, hints);
}

#[test]
fn hint_remapping_is_atomic_even_after_an_earlier_edit() {
    let (code, [x, y, z]) = chain(true);
    let mut sites = [x, x, y, y, z];
    lower_deferred(&code, &mut sites, &mut [0; 512]).unwrap();
    assert_eq!(sites, [x + 2, x + 2, y - 3, y - 3, z - 10]);
    let old_if = (HEAD.len() + STORE.len() + TEST.len()) as u32;
    for bad in [
        &[y, z][..], // missing first hint
        &[x, x, z],  // duplicate first cannot replace second
        &[old_if, x, y, z],
        &[x, y, y + 1, z], // depth operand
        &[x, y, y + 7, z], // original direct branch
        &[y, x, z],
        &[x, y, z, code.len() as u32],
    ] {
        refused(&code, bad, 512);
    }
    refused(&code, &[x, y, z], code.len() - 11);
    refused(&code[..code.len() - 1], &[x, y, z], 512);
}

#[test]
fn refuse_observers_before_the_target_overwrite() {
    let mut other_field = STORE.to_vec();
    other_field[STORE.len() - 2] = 0xd0; // CR6
    for prefix in [
        &[0x10, 0][..],                     // helper
        &[0x20, 0, 0x29, 3, 0xd8, 5, 0x1a], // CR7
        &[0x20, 4, 0x1a],                   // scratch value
        &[0x41, 1, 4, 0x40, 0x41, 2, 0x0f, 0x0b],
    ] {
        let mut code = HEAD.to_vec();
        let hint = branch(&mut code, B, A, TO_B, 4);
        code.extend([prefix, STORE, &REST.concat()[1..]].concat());
        refused(&code, &[hint], 512);
    }
    let mut code = HEAD.to_vec();
    let hint = branch(&mut code, B, A, TO_B, 4);
    code.extend([other_field.as_slice(), &REST.concat()[1..]].concat());
    refused(&code, &[hint], 512);
}

#[test]
fn reject_ambiguous_or_gated_transfers_and_relocated_successors() {
    let gated = &[0x20, 56, 0x41, 8, 0x46, 0x20, 64, 0x45, 0x71, 0x0d, 0][..];
    for (alternate, direct) in [(B, TO_B), (A, gated), (A, &[][..])] {
        let mut code = HEAD.to_vec();
        let hint = branch(&mut code, B, alternate, direct, 4);
        code.extend([STORE, &REST.concat()[1..]].concat());
        refused(&code, &[hint], 512);
    }

    // A padded i32.const is safe as a literal but ambiguous as a
    // relocation within the interval proving the field dead.
    let mut code = HEAD.to_vec();
    let hint = branch(&mut code, B, A, TO_B, 4);
    let site = code.len() as u32 + 1;
    code.extend([0x41, 0x80, 0x80, 0x80, 0x80, 0, 0x21, 39]);
    code.extend([STORE, &REST.concat()[1..]].concat());
    refused(&code, &[hint, site], 512);
}
