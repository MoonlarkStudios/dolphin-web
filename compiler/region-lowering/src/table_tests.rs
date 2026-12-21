// SPDX-License-Identifier: GPL-2.0-or-later
extern crate alloc;

use self::alloc::vec::Vec;
use super::lower;
use crate::decode::instructions;
use crate::dispatch::Dispatch;

const FRAME: &[u8] = &[
    9, 3, 0x7f, 2, 0x7e, 1, 0x7c, 1, 0x7f, 32, 0x7f, 16, 0x7c, 3, 0x7f, 4, 0x7b, 2, 0x7f, 0x20, 0,
    0x2d, 0, 1, 0x41, 2, 0x71, 4, 0x40, 0x41, 1, 0x0f, 0x0b, 0x20, 0, 0x28, 2, 4, 0x21, 56, 0x20,
    0, 0x28, 2, 4, 0x21, 57, 0x20, 0, 0x28, 2, 12, 0x21, 58,
];
const FP_MASK: &[u8] = &[
    0x20, 0, 0x28, 2, 16, 0x41, 0x80, 0xc0, 0, 0x71, 0x45, 0x21, 64,
];
const LOOP: &[u8] = &[2, 0x40, 3, 0x40, 2, 0x40];
const FP_CHECK: &[u8] = &[
    0x20, 64, 4, 0x40, 2, 0x40, 2, 0x40, 0x20, 56, 0x41, 4, 0x46, 0x0d, 0, 0x0c, 1, 0x0b, 0x20, 0,
    0x20, 56, 0x36, 2, 4, 0x20, 0, 0x20, 56, 0x36, 2, 8, 0x20, 0, 0x20, 58, 0x36, 2, 12, 0x41, 1,
    0x0f, 0x0b, 0x0b,
];
const END: &[u8] = &[0x0b, 0x0b, 0x0b, 0x41, 0, 0x0b];

// Each PC is five words from its predecessor. Both heads would save space,
// but only the six-label one reaches the minimum comparison count.
fn sparse(count: u8, first_body: &[u8]) -> Vec<u8> {
    assert!(matches!(count, 5 | 6));
    let mut code = [FRAME, LOOP, &[2, 0x40].repeat(usize::from(count))].concat();
    for label in 0..count {
        // The signed LEB for 0x80000000 + 20 * label.
        code.extend([0x20, 56, 0x41, 0x80 | (20 * label), 0x80, 0x80, 0x80, 0x78]);
        code.extend([0x46, 0x0d, label]);
    }
    code.extend([0x0c, count, 0x0b]);
    code.extend_from_slice(first_body);
    code.extend([0x0b].repeat(usize::from(count - 1)));
    code.extend_from_slice(END);
    code
}

#[test]
fn only_six_or_more_labels_can_form_a_table() {
    // br_if $X depends on the label stack established by the dispatch head.
    let small = sparse(5, &[0x41, 0, 0x0d, 6]);
    assert_eq!(Dispatch::parse(&small).unwrap().len(), 5);
    assert!(instructions(&small).unwrap().all(|op| op.is_ok()));
    let mut code = small.clone();
    let mut sites = [27, 27];
    assert_eq!(lower(&mut code, &mut sites, &mut [0; 32]), None);
    assert_eq!(code, small);
    assert_eq!(sites, [27, 27]);

    let original = sparse(6, &[0x41, 0, 0x0d, 7]);
    let head = Dispatch::parse(&original).unwrap();
    let body = head.body_start();
    let branch = (body + 2) as u32;
    let mut code = original.clone();
    let mut sites = [27, branch, branch];
    let result = lower(&mut code, &mut sites, &mut [0; 32]).unwrap();
    code.truncate(result.output_bytes);
    assert_eq!(result.tables, 6);
    assert_eq!(result.probe_offset, head.main_start() + 12);
    // Six 11-byte comparisons and a two-byte miss become a 41-byte table.
    assert_eq!(result.output_bytes, original.len() - 27);
    assert_eq!(&code[body - 27..], &original[body..]);
    assert_eq!(sites, [27, branch - 27, branch - 27]);
    assert!(instructions(&code).unwrap().all(|op| op.is_ok()));
}

#[test]
fn profitable_head_still_requires_a_complete_valid_suffix() {
    let valid = sparse(6, &[0x01]);
    let mut trailing = valid.clone();
    trailing.push(0x0b);
    for original in [
        sparse(6, &[0xff]),                         // first op after the head
        sparse(6, &[0x0c, 9]),                      // branch beyond the function
        sparse(6, &[0x20, 65]),                     // missing local
        sparse(6, &[0x41, 0, 4, 0x40, 5, 5, 0x0b]), // duplicate else
        valid[..valid.len() - 1].to_vec(),          // truncated epilogue
        trailing,                                   // bytes after the final end
    ] {
        let head = Dispatch::parse(&original).unwrap();
        assert!(instructions(&original).unwrap().any(|op| op.is_err()));
        let first = head.body_start() as u32;
        let mut sites = [27, first, first];
        let mut code = original.clone();
        assert_eq!(lower(&mut code, &mut sites, &mut [0; 32]), None);
        assert_eq!(code, original);
        assert_eq!(sites, [27, first, first]);
    }
}

#[test]
fn rejected_sites_or_short_scratch_leave_a_profitable_fragment_untouched() {
    let original = sparse(6, &[0x01]);
    let body = Dispatch::parse(&original).unwrap().body_start() as u32;
    for invalid in [[27, body - 1], [body, 27], [27, original.len() as u32]] {
        let mut code = original.clone();
        let mut sites = invalid;
        assert_eq!(lower(&mut code, &mut sites, &mut [0; 32]), None);
        assert_eq!(code, original);
        assert_eq!(sites, invalid);
    }
    let mut code = original.clone();
    let mut sites = [27, body];
    assert_eq!(lower(&mut code, &mut sites, &mut []), None);
    assert_eq!(code, original);
    assert_eq!(sites, [27, body]);
}

#[test]
fn preserve_fp_guard_outliers_holes_and_duplicate_relocations() {
    let labels = [2, 0x40].repeat(8);
    let mut code = [FRAME, FP_MASK, LOOP, &labels, FP_CHECK].concat();
    let start = code.len();
    for (label, pc) in [4, 20, 0x7c, 8, 32, 0x58, 16, 0].into_iter().enumerate() {
        code.extend([0x20, 56, 0x41, pc, 0x46, 0x0d, label as u8]);
    }
    code.extend([0x0c, 8, 0x0b, 0x41, 0x80, 0x80, 0x80, 0x80, 0, 0x1a]);
    code.extend([0x0b; 7]);
    code.extend_from_slice(END);
    let original = code.clone();
    let fp = (start - FP_CHECK.len() + 2) as u32;
    let heap = (start + 8 * 7 + 4) as u32;
    let mut sites = [27, fp, fp, heap, heap];
    let result = lower(&mut code, &mut sites, &mut [0; 32]).unwrap();
    code.truncate(result.output_bytes);
    assert_eq!(result.tables, 6);
    assert_eq!(result.probe_offset, start + 22);
    assert_eq!(&code[..start], &original[..start]);
    assert_eq!(
        &code[start..start + 34],
        &[
            0x20, 56, 0x41, 0x7c, 0x46, 0x0d, 2, 0x20, 56, 0x41, 0x58, 0x46, 0x0d, 5, 0x20, 56,
            0x41, 0, 0x6b, 0x41, 2, 0x78, 0x0e, 9, 7, 0, 3, 8, 6, 1, 8, 8, 4, 8,
        ]
    );
    assert_eq!(&code[start + 34..], &original[start + 58..]);
    assert_eq!(sites, [27, fp, fp, heap - 24, heap - 24]);
    assert!(instructions(&code).unwrap().all(|op| op.is_ok()));
}

#[test]
fn full_fragment_uses_two_byte_span_and_preserves_high_pcs() {
    let mut code = [FRAME, LOOP, &[2, 0x40].repeat(64)].concat();
    let start = code.len();
    for label in 0..64u8 {
        // 0x80000000 + 20 * label, in five signed LEB bytes.
        let delta = 20 * u32::from(label);
        code.extend([
            0x20,
            56,
            0x41,
            delta as u8 | 0x80,
            (delta >> 7) as u8 | 0x80,
            0x80,
            0x80,
            0x78,
            0x46,
            0x0d,
            label,
        ]);
    }
    code.extend([0x0c, 64]);
    code.extend([0x0b; 64]);
    code.extend_from_slice(END);
    let original = code.clone();
    let result = lower(&mut code, &mut [], &mut [0; 128]).unwrap();
    code.truncate(result.output_bytes);
    assert_eq!(result.tables, 64);
    assert_eq!(&code[..start + 8], &original[..start + 8]);
    let at = result.probe_offset;
    assert_eq!(&code[at..at + 3], &[0x0e, 0xbc, 2]); // 316 words
    for word in 0..=316 {
        let expected = if word % 5 == 0 { word / 5 } else { 64 };
        assert_eq!(code[at + 3 + word], expected as u8);
    }
    assert!(instructions(&code).unwrap().all(|op| op.is_ok()));
}

#[test]
fn require_one_byte_saved_per_comparison_and_refuse_ambiguous_heads() {
    let mut code = [FRAME, LOOP, &[2, 0x40].repeat(6)].concat();
    let start = code.len();
    for (label, delta) in [0, 40, 80, 120, 160, 184u8].into_iter().enumerate() {
        code.extend([
            0x20,
            56,
            0x41,
            delta | 0x80,
            (delta >> 7) | 0x80,
            0x80,
            0x80,
            0x78,
            0x46,
            0x0d,
            label as u8,
        ]);
    }
    code.extend([0x0c, 6]);
    code.extend([0x0b; 6]);
    code.extend_from_slice(END);
    let original = code.clone();
    let result = lower(&mut code, &mut [], &mut [0; 32]).unwrap();
    assert_eq!(result.output_bytes, original.len() - 6);
    for index in [0, start, start + 3, start + 10, start + 66, start + 68] {
        let mut body = original.clone();
        let mut sites = [index as u32; 2];
        assert_eq!(lower(&mut body, &mut sites, &mut [0; 32]), None);
        assert_eq!(body, original);
        assert_eq!(sites, [index as u32; 2]);
    }
    for (index, value) in [
        (start + 5 * 11 + 3, 188),  // one more hole makes the table too large
        (start + 10, 1),            // wrong label
        (original.len() - 1, 0xff), // invalid instruction after the head
    ] {
        let mut body = original.clone();
        body[index] = value;
        let before = body.clone();
        assert_eq!(lower(&mut body, &mut [], &mut [0; 32]), None);
        assert_eq!(body, before);
    }
    assert_eq!(Dispatch::parse(&original).unwrap().main_start(), start);
}
