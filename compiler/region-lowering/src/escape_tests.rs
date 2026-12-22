// SPDX-License-Identifier: GPL-2.0-or-later
extern crate alloc;

use self::alloc::vec::Vec;
use super::{Writer, lower_escape};
use crate::decode::instructions;
use crate::dispatch::Dispatch;

const FRAME: &[u8] = &[
    9, 3, 0x7f, 2, 0x7e, 1, 0x7c, 1, 0x7f, 32, 0x7f, 16, 0x7c, 3, 0x7f, 4, 0x7b, 2, 0x7f, 0x20, 0,
    0x2d, 0, 1, 0x41, 2, 0x71, 4, 0x40, 0x41, 1, 0x0f, 0x0b, 0x20, 0, 0x28, 2, 0, 0x21, 56, 0x20,
    0, 0x28, 2, 0, 0x21, 57, 0x20, 0, 0x28, 2, 0xf0, 5, 0x21, 58,
];
const LOOP: &[u8] = &[2, 0x40, 3, 0x40, 2, 0x40];
const FP_MASK: &[u8] = &[
    0x20, 0, 0x28, 2, 16, 0x41, 0x80, 0xc0, 0, 0x71, 0x45, 0x21, 64,
];
const FP_GUARD: &[u8] = &[
    0x20, 64, 4, 0x40, 2, 0x40, 2, 0x40, 0x20, 56, 0x41, 4, 0x46, 0x0d, 0, 0x0c, 1, 0x0b, 0x20, 0,
    0x20, 56, 0x36, 2, 0, 0x20, 0, 0x20, 56, 0x36, 2, 4, 0x20, 0, 0x20, 58, 0x36, 2, 0xf0, 5, 0x41,
    1, 0x0f, 0x0b, 0x0b,
];
const END: &[u8] = &[0x0b, 0x0b, 0x0b, 0x41, 0, 0x0b];
const PCS: &[u32] = &[4, 0, 20, 96, 16, 8]; // span of 25 words, one beyond the dense limit

fn sparse(entries: &[u32], fp: bool) -> Vec<u8> {
    let mut code = FRAME.to_vec();
    if fp {
        code.extend_from_slice(FP_MASK);
    }
    code.extend_from_slice(LOOP);
    code.extend([2, 0x40].repeat(entries.len()));
    if fp {
        code.extend_from_slice(FP_GUARD);
    }
    for (index, &pc) in entries.iter().enumerate() {
        let mut bytes = [0; 6];
        let mut out = Writer::new(&mut bytes);
        out.i32_const(pc as i32).unwrap();
        code.extend([0x20, 56]);
        code.extend_from_slice(out.finish());
        code.extend([0x46, 0x0d, index as u8]);
    }
    code.extend([0x0c, entries.len() as u8]);
    code
}

// Emit a register transfer with guest fallthrough 32 outside the map.
// Return the original budget hint offset and the final br $L offset.
fn transfer(code: &mut Vec<u8>, depth: u8, kind: u8) -> (u32, usize) {
    code.push(0x0b);
    match kind {
        5 | 7 => code.extend([0x41, 1]), // bctrl or bctr
        6 => code.extend([0x41, 1, 0x41, 0, 0x41, 1, 0x46, 0x71]), // conditional bclr
        _ => unreachable!(),
    }
    let spr = if kind == 6 { 0xe0 } else { 0xe4 };
    code.extend([
        4, 0x40, 0x20, 0, 0x20, 0, 0x28, 2, spr, 6, 0x41, 0x7c, 0x71, 0x21, 57, 0x1a,
    ]);
    if kind == 5 {
        code.extend([0x20, 0, 0x41, 32, 0x36, 2, 0xe0, 6]);
    }
    code.extend([5, 0x20, 0, 0x41, 32, 0x21, 57, 0x1a, 0x0b]);
    code.extend([
        0x20, 57, 0x21, 56, 0x20, 58, 0x41, 1, 0x6b, 0x22, 58, 0x41, 0, 0x4c,
    ]);
    let hint = code.len() as u32;
    code.extend([0x0d, depth + 1]);
    if kind == 6 {
        code.extend([0x20, 56, 0x41, 32, 0x47]);
    } else {
        code.extend([0x41, 0]);
    }
    code.extend([0x21, 63, 0x0c, depth]);
    (hint, code.len() - 2)
}

#[test]
fn preserve_fp_guard_flag_budget_and_duplicate_sites_between_edits() {
    let mut code = sparse(PCS, true);
    let fp = (FRAME.len() + FP_MASK.len() + LOOP.len() + 2 * PCS.len() + 2) as u32;
    let (a, first) = transfer(&mut code, 6, 5);
    code.extend([0x0b, 0x41, 0x80, 0x80, 0x80, 0x80, 0, 0x1a, 0x41, 0, 0x0f]);
    let heap = (code.len() - 9) as u32;
    let (b, middle) = transfer(&mut code, 4, 6);
    code.extend([0x0b, 0x41, 0, 0x0f].repeat(2));
    let (c, last) = transfer(&mut code, 1, 7);
    code.extend_from_slice(END);
    let mut offsets = [27, fp, a, heap, heap, b, c];
    let mut output = [0; 512];
    let summary = lower_escape(&code, &mut offsets, &mut output).unwrap();
    assert_eq!(summary.escapes, 3);
    assert_eq!(summary.output_bytes, code.len() + 33);
    assert_eq!(summary.probe_offset, first + 9);
    assert_eq!(offsets, [27, fp, a, heap + 11, heap + 11, b + 11, c + 22]);
    let mut expected = code.clone();
    for (at, label) in [(last, 0), (middle, 3), (first, 5)] {
        expected.splice(
            at..at,
            [0x20, 56, 0x41, 0, 0x6b, 0x41, 0xe0, 0, 0x4b, 0x0d, label],
        );
    }
    assert_eq!(&output[..summary.output_bytes], expected);
}

#[test]
fn preserve_both_endpoints_holes_and_unsigned_wraparound() {
    for (min, max) in [(4u32, 100), (0x8000_0000, 0xffff_fffc), (4, 0xffff_fffc)] {
        let entries = [min + 4, min, max, min + 16, min + 28, min + 40];
        let mut code = sparse(&entries, false);
        let (_, at) = transfer(&mut code, 6, 7);
        code.extend([0x0b; 5]);
        code.extend_from_slice(END);
        let mut output = [0; 384];
        let summary = lower_escape(&code, &mut [], &mut output).unwrap();
        let result = &output[..summary.output_bytes];
        let mut ops = instructions(result)
            .unwrap()
            .map(Result::unwrap)
            .skip_while(|op| op.start < at);
        let take = |op: crate::decode::Op, opcode| {
            assert_eq!(op.opcode, opcode);
            op.argument
        };
        assert_eq!(take(ops.next().unwrap(), 0x20), 56);
        let lower = take(ops.next().unwrap(), 0x41);
        take(ops.next().unwrap(), 0x6b);
        let span = take(ops.next().unwrap(), 0x41);
        take(ops.next().unwrap(), 0x4b);
        assert_eq!((lower, span), (min, max - min));
        assert_eq!(&result[summary.probe_offset..][..4], &[0x0d, 5, 0x0c, 6]);
        for pc in [0, min - 1, min, min + 1, min + 8, max, max + 1, u32::MAX] {
            assert_eq!(pc.wrapping_sub(lower) > span, !(min..=max).contains(&pc));
        }
    }
}

#[test]
fn full_ladder_fits_exact_capacity_and_refuses_late_errors_atomically() {
    let mut entries = core::array::from_fn::<_, 64, _>(|i| 0x8000_0000 + 4 * i as u32);
    entries[63] = 0xffff_fffc;
    let mut code = sparse(&entries, false);
    let immediate = (FRAME.len() + LOOP.len() + 128 + 3) as u32;
    let mut sites = [0; 64];
    for (index, site) in sites.iter_mut().enumerate() {
        *site = transfer(&mut code, 64 - index as u8, 7).0;
    }
    code.extend_from_slice(END);
    let mut output = [0; 8192];
    let length = code.len() + 64 * 18;
    let mut offsets = sites;
    assert_eq!(
        lower_escape(&code, &mut offsets, &mut output[..length - 1]),
        None
    );
    assert_eq!(offsets, sites);
    for mut invalid in [
        [27, immediate],
        [sites[1], sites[0]],
        [sites[0], sites[63] + 6],
        [sites[0], sites[63] + 7],
        [sites[0], code.len() as u32],
    ] {
        let old = invalid;
        assert_eq!(lower_escape(&code, &mut invalid, &mut output), None);
        assert_eq!(invalid, old);
    }
    assert_eq!(
        lower_escape(&code[..code.len() - 1], &mut offsets, &mut output),
        None
    );
    assert_eq!(offsets, sites);
    let summary = lower_escape(&code, &mut offsets, &mut output[..length]).unwrap();
    assert_eq!((summary.escapes, summary.output_bytes), (64, length));
    for (index, old) in sites.into_iter().enumerate() {
        assert_eq!(offsets[index], old + 18 * index as u32);
    }
}

#[test]
fn decline_short_dense_or_unrecognized_dispatch() {
    let mut output = [0; 384];
    let mut dense = [FRAME, LOOP, &[2, 0x40].repeat(6)].concat();
    dense.extend([
        0x20, 56, 0x41, 0, 0x6b, 0x41, 2, 0x78, 0x0e, 6, 0, 1, 2, 3, 4, 5, 6,
    ]);
    for (mut code, n, change_label) in [
        (dense, 6u8, false),
        (sparse(&PCS[..5], false), 5, false),
        (sparse(PCS, false), 6, true),
    ] {
        let (_, at) = transfer(&mut code, n, 7);
        code.extend([0x0b].repeat(usize::from(n - 1)));
        code.extend_from_slice(END);
        assert_eq!(Dispatch::parse(&code).unwrap().len(), usize::from(n));
        if change_label {
            code[at + 1] = 1; // unrecognized loop depth
        }
        assert_eq!(lower_escape(&code, &mut [], &mut output), None);
    }
}
