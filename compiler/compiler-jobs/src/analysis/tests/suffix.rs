// SPDX-License-Identifier: GPL-2.0-or-later
use super::{ROWS, bind_snapshot, field, fixture, source_output, suffix_case};
use crate::{AnalysisRequest, ExpressionSlot};

#[test]
fn shared_suffix_requires_explicit_source_in_both_discovery_orders() {
    for short_first in [false, true] {
        let (mut job, mut packet, rows, words) = suffix_case(short_first);
        // Remove the uncovered tail so only the duplicate operations
        // distinguish strict and source-backed eligibility.
        let words = &words[..5];
        bind_snapshot(&mut job, &mut packet, words);
        for (mask, layout) in [(0x4827_0000, 0x225b_3795), (0xc827_0000, 0x9ad4_b883)] {
            job.mask = mask;
            job.layout = layout;
            packet[3..5].copy_from_slice(&[mask, layout]);
            let output = source_output(&job, &packet, &rows, words, &[0, 1, 2]);
            assert_eq!(field(&output, 9) < field(&output, 12), short_first);
            assert!(
                job.compile_expressions(&packet, &rows, &mut [0; 256])
                    .is_none()
            );
            let slot = ExpressionSlot {
                index: 0,
                start: 0x1000,
                cycles: 2,
                taken: 0x100c,
                fallthrough: Some(0x1008),
            };
            assert!(
                job.compile_expression(&packet, slot, &mut [0; 256])
                    .is_none()
            );
        }
    }
}

#[test]
fn shared_entries_retain_independent_flags_and_liveness() {
    let (job, packet, mut rows, words) = suffix_case(false);
    let expected = source_output(&job, &packet, &rows, &words, &[0, 1, 2]);
    // The longer entry's second op and the shorter entry's first op
    // describe the same instruction, with separate analyst records.
    let mut hints = packet;
    hints[57] |= 1 << 6;
    hints[94] = 0xffff_0000;
    assert_eq!(
        source_output(&job, &hints, &rows, &words, &[0, 1, 2]),
        expected
    );

    for (index, expected) in [(57, [0, 2]), (86, [0, 1]), (40, [0, 2]), (81, [0, 1])] {
        let mut guarded = packet;
        guarded[index] |= 1;
        source_output(&job, &guarded, &rows, &words, &expected);
    }
    rows[13..].fill(0);
    source_output(&job, &packet, &rows, &words, &[0, 1]);
    let mut stale = packet;
    stale[84] ^= 1;
    assert!(
        job.compile_source_expressions(&stale, &rows, &words, &mut [0; 256])
            .is_none()
    );
}

#[test]
fn overlapping_opaque_ranges_must_have_identical_words_and_end() {
    for short_first in [false, true] {
        let (job, mut packet, mut rows, words) = suffix_case(short_first);
        let (at, row) = if short_first { (37, 6) } else { (78, 12) };
        rows[row + 1..row + 6].fill(0);
        let mut wrong = packet;
        wrong[at + 6] ^= 1;
        assert!(
            job.compile_source_expressions(&wrong, &rows, &words, &mut [0; 256])
                .is_none()
        );

        // Change the shorter block to [4, 6). Its words still match the
        // snapshot, but it now crosses the end of [2, 5).
        rows[row] = 0x1010;
        packet[at] = 0x1010;
        packet[at + 1] = 0x1018;
        packet[at + 5..at + 7].copy_from_slice(&[0x1010, words[4]]);
        packet[at + 17..at + 19].copy_from_slice(&[0x1014, words[5]]);
        assert!(
            job.compile_source_expressions(&packet, &rows, &words, &mut [0; 256])
                .is_none()
        );
    }
}

#[test]
fn repeated_occurrences_count_toward_the_operation_limit() {
    let (mut job, template) = fixture();
    let mut words = [0x6000_0000; 130];
    words[..2].copy_from_slice(&[template[14], template[26]]);
    let mut rows = [0; 18];
    rows[..6].copy_from_slice(&ROWS[..6]);
    // Two recorded operations followed by 128 and either 126 or 127
    // more. Both packets fit the outer byte cap and use 130 guest words.
    for last_start in [4, 3] {
        let mut packet = [0; AnalysisRequest::MAX_PACKET_WORDS];
        packet[..37].copy_from_slice(&template[..37]);
        packet[7] = 3;
        let mut at = 37;
        for (i, start) in [2, last_start].into_iter().enumerate() {
            let pc = job.entry + 4 * start as u32;
            let count = (words.len() - start) as u32;
            rows[6 * (i + 1)] = pc;
            packet[at..at + 5].copy_from_slice(&[pc, pc + count * 4, count, 1, count]);
            at += 5;
            for (j, &word) in words[start..].iter().enumerate() {
                packet[at..at + 2].copy_from_slice(&[pc + 4 * j as u32, word]);
                at += 12;
            }
        }
        packet[1] = at as u32;
        bind_snapshot(&mut job, &mut packet, &words);
        let result = job.compile_source_expressions(&packet[..at], &rows, &words, &mut [0; 256]);
        assert_eq!(result.is_some(), last_start == 4);
    }
}
