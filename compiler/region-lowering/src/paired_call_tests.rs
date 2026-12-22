// SPDX-License-Identifier: GPL-2.0-or-later
extern crate alloc;

use self::alloc::vec::Vec;
use super::{FLUSH, FP_OFF, FRAME, paired_call_slot};
use crate::dispatch::Dispatch;
use crate::exits::JUMP;
use crate::exits::tests::{DIRECT, HEAD};

const DEPTH: &[u8] = &[
    0x20, 63, 0x20, 0, 0x28, 2, 0xa0, 0x91, 5, 0x41, 0, 0x47, 0x71, 4, 0x40, 0x41, 3, 0x0f, 0x0b,
];
const TARGET: u32 = 0x8000_0000;
const STORES: &[u8] = &[
    0x20, 0, 0x20, 8, 0x36, 2, 20, // r0
    0x20, 0, 0x20, 34, 0x36, 2, 124, // r26
    0x20, 0, 0x20, 35, 0x36, 2, 128, 1, // r27
    0x20, 0, 0x20, 39, 0x36, 2, 144, 1, // r31
];

// Expand the test protocol's small depth and stats offsets to the linked
// layout. Only the depth-cap, invoke and resume parts use this substitution.
fn deployed(code: &mut Vec<u8>, part: &[u8]) {
    for (i, &byte) in part.iter().enumerate() {
        if (96..=124).contains(&byte)
            && (part[..i].ends_with(&[0x28, 2]) || part[..i].ends_with(&[0x36, 2]))
        {
            code.extend([0xa0 + (byte - 96), 0x91, 5]);
        } else {
            code.push(byte);
        }
    }
}

// First block at 4 calls TARGET. The continuation at 8 is emitted last.
// Optional FP guard applies to both the caller and its continuation.
fn caller(n: u8, fp: bool, prefix: &[u8], stores: &[u8]) -> Vec<u8> {
    let mut code = [&HEAD[..19], FRAME].concat();
    if fp {
        code.extend(FP_OFF);
    }
    code.extend([2, 0x40, 3, 0x40, 2, 0x40]);
    code.extend([2, 0x40].repeat(n.into()));
    let table = [0x20, 56, 0x41, 4, 0x6b, 0x41, 2, 0x78, 0x0e, n];
    if fp {
        code.extend([0x20, 64, 4, 0x40, 2, 0x40, 2, 0x40]);
        code.extend(table);
        code.extend([0, 0]);
        code.extend([1].repeat(usize::from(n - 2)));
        code.extend([1, 0x0b]);
        code.extend(FLUSH);
        code.extend([0x41, 1, 0x0f, 0x0b, 0x0b]);
    }
    code.extend(table);
    code.extend([0, n - 1]);
    code.extend(1..n - 1);
    code.extend([n, 0x0b]);
    code.extend(prefix);
    let [link, target, charge, flush, cap, jump, invoke, resume] = DIRECT;
    code.extend(link);
    code.extend(target);
    code.extend(stores);
    code.extend(&charge[..7]);
    code.extend([0x80, 1]); // 128 cycles
    code.extend(&charge[8..charge.len() - 1]);
    code.push(n + 1);
    code.extend(flush);
    deployed(&mut code, cap);
    code.extend(jump);
    deployed(&mut code, invoke);
    deployed(&mut code, &resume[..resume.len() - 1]);
    code.extend([n - 2, 0x0b]);
    code.extend([0x41, 0, 0x0f, 0x0b].repeat(usize::from(n - 1)));
    code.extend([FLUSH, DEPTH, JUMP, &[0x0b, 0x0b], FLUSH, &[0x41, 0, 0x0b]].concat());
    code
}

#[test]
fn post_cap_slot_keeps_frame_and_both_relocations() {
    for (n, fp) in [(2, false), (2, true), (64, true)] {
        let mut code = caller(n, fp, &[], STORES);
        for count in [2, 3] {
            code[17] = count;
            let mut out = [0; 10];
            assert_eq!(paired_call_slot(&code, 4, TARGET, 8, &mut out), Some(5));
            let [
                insert,
                invoke,
                depth,
                label,
                cap,
                end,
                budget,
                start,
                mask,
                locals,
            ] = out;
            assert_eq!(locals, u32::from(count));
            assert_eq!(mask, 0x8c00_0001);
            assert_eq!((depth, label), (u32::from(n), u32::from(n - 2)));
            assert_eq!(insert, cap + 6);
            assert!(code[start as usize..].starts_with(DIRECT[0]));
            assert!(code[budget as usize..].starts_with(&[0x0d, n + 1]));
            assert!(code[cap as usize - 1..].starts_with(&JUMP[2..]));
            assert!(code[insert as usize..].starts_with(&[0x20, 0, 0x20, 0, 0x28, 2]));
            assert!(code[invoke as usize - 1..].starts_with(&[0x10, 128, 128, 128, 128, 0]));
            assert!(code[end as usize - 2..].starts_with(&[0x0c, n - 2, 0x0b]));
        }
    }
}

#[test]
fn alternate_entry_uses_the_callers_own_label_depth() {
    let mut code = caller(3, false, &[], &[]);
    let mut out = [0; 10];
    assert_eq!(paired_call_slot(&code, 4, TARGET, 8, &mut out), Some(5));
    let [_, _, _, _, _, end, budget, start, _, _] = out.map(|x| x as usize);
    // Move one of the two stop bodies before the call, retarget the
    // dense table and adjust the charge and continuation labels.
    code[start - 5..start - 2].copy_from_slice(&[1, 2, 0]);
    code[budget + 1] = 3;
    code[end - 1] = 0;
    code[start..end + 5].rotate_right(4);
    assert_eq!(paired_call_slot(&code, 4, TARGET, 8, &mut out), Some(5));
    assert_eq!(&out[2..4], &[2, 0]);
    assert_eq!(out[7] as usize, start + 4);
    assert_eq!(paired_call_slot(&code, 12, TARGET, 8, &mut out), None);
}

#[test]
fn admit_only_the_verified_fp_gate_on_a_forward_resume() {
    let mut code = caller(2, true, &[], &[]);
    let mut out = [0; 10];
    assert_eq!(paired_call_slot(&code, 4, TARGET, 8, &mut out), Some(5));
    // Only the continuation requires FP now. The linked transfer can
    // redispatch even after a successful return at the expected PC.
    let head = Dispatch::parse(&code).unwrap();
    code[head.labels_end() + 8 + 10] = 1;
    let end = out[5] as usize;
    code.splice(
        end - 2..end,
        [0x20, 64, 0x45, 0x0d, 0, 0x41, 0, 0x21, 63, 0x0c, 2],
    );
    assert_eq!(crate::transfers(&code, &mut [0; 16]), Some(8));
    assert_eq!(paired_call_slot(&code, 4, TARGET, 8, &mut out), Some(5));
    assert_eq!(&out[2..4], &[2, 0]);
    let gate = out[5] as usize - 11;
    for (offset, value) in [(1, 63), (2, 0x1a), (4, 1)] {
        let mut changed = code.clone();
        changed[gate + offset] = value;
        assert_eq!(paired_call_slot(&changed, 4, TARGET, 8, &mut out), None);
    }
}

#[test]
fn forwarding_requires_uninterrupted_terminal_stores() {
    let mut stale = STORES.to_vec();
    stale.extend([0x41, 0, 0x21, 8]);
    let mut out = [0; 10];
    for (stores, expected) in [(&[][..], 0), (&STORES[..7], 1)] {
        let code = caller(2, false, &stale, stores);
        assert_eq!(paired_call_slot(&code, 4, TARGET, 8, &mut out), Some(5));
        assert_eq!(out[8], expected);
    }
    for bad in [&stale[..], &[0x20, 0, 0x20, 8, 0x36, 2, 24]] {
        let code = caller(2, false, &[], bad);
        assert_eq!(paired_call_slot(&code, 4, TARGET, 8, &mut out), None);
    }
    let padded = [0x20, 0, 0x20, 8, 0x36, 2, 0x94, 0];
    let code = caller(2, false, &[], &padded);
    assert_eq!(paired_call_slot(&code, 4, TARGET, 8, &mut out), Some(5));
    assert_eq!(out[8], 0);
}

#[test]
fn refuse_drift_without_publishing_a_slot() {
    let mut code = caller(2, true, &[], STORES);
    let mut slot = [0; 10];
    assert_eq!(paired_call_slot(&code, 4, TARGET, 8, &mut slot), Some(5));
    let [insert, invoke, _, _, cap, end, budget, _, _, _] = slot.map(|x| x as usize);
    let mut out = [u32::MAX; 10];
    assert_eq!(paired_call_slot(&code, 4, TARGET, 8, &mut out[..9]), None);
    for (pc, target, lr) in [(8, TARGET, 4), (4, TARGET + 4, 8), (4, TARGET, 4)] {
        assert_eq!(paired_call_slot(&code, pc, target, lr, &mut out), None);
    }
    for at in [
        17,
        23,
        19 + FRAME.len() + 4,
        budget + 1,
        budget + 8,
        cap,
        insert - 1,
        insert + 6,
        invoke - 1,
        invoke + 4,
        end - 1,
        code.len() - 2,
    ] {
        code[at] ^= 4;
        assert_eq!(
            paired_call_slot(&code, 4, TARGET, 8, &mut out),
            None,
            "byte {at}"
        );
        code[at] ^= 4;
    }
    for end in 0..code.len() {
        assert_eq!(paired_call_slot(&code[..end], 4, TARGET, 8, &mut out), None);
    }
    assert_eq!(out, [u32::MAX; 10]);
}
