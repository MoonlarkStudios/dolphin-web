// SPDX-License-Identifier: GPL-2.0-or-later
use super::{ROWS, bind_snapshot, fixture, source_output};
use crate::AnalysisRequest;

#[test]
fn explicit_source_matches_strict_output_on_complete_ranges_in_both_modes() {
    let (mut job, mut packet) = fixture();
    let words = [packet[14], packet[26], packet[43], packet[55]];
    for (mask, layout) in [(0x4827_0000, 0x225b_3795), (0xc827_0000, 0x9ad4_b883)] {
        job.mask = mask;
        job.layout = layout;
        packet[3..5].copy_from_slice(&[mask, layout]);
        let mut strict = [0; 256];
        job.compile_expressions(&packet, &ROWS, &mut strict)
            .unwrap();
        assert_eq!(source_output(&job, &packet, &ROWS, &words, &[0, 1]), strict);
    }
}

#[test]
fn explicit_source_hashes_holes_and_suffixes_but_never_compiles_them() {
    let (mut job, mut packet) = fixture();
    let mut rows = ROWS;
    // Advance the second block one word. The first branch falls through
    // to an unanalyzed word and the tail contains another valid addi/b.
    for i in [37, 38, 42, 54, 58] {
        packet[i] += 4;
    }
    rows[6] += 4;
    rows[10] += 4;
    let mut words = [
        packet[14],
        packet[26],
        0x7fe0_0008,
        packet[43],
        packet[55],
        packet[43],
        packet[55],
    ];
    bind_snapshot(&mut job, &mut packet, &words);
    let mut scratch = [0; 256];
    assert!(
        job.compile_expressions(&packet, &rows, &mut scratch)
            .is_none()
    );
    let expected = source_output(&job, &packet, &rows, &words, &[0, 1]);
    assert!(
        job.compile_source_expression(&packet, &rows, &words, 2, &mut scratch)
            .is_none()
    );

    for i in 0..words.len() {
        let mut stale = words;
        stale[i] ^= 1;
        assert!(
            job.compile_source_expressions(&packet, &rows, &stale, &mut scratch)
                .is_none()
        );
    }
    words[2] ^= 1;
    words[6] ^= 1;
    bind_snapshot(&mut job, &mut packet, &words);
    assert_eq!(
        source_output(&job, &packet, &rows, &words, &[0, 1]),
        expected
    );
    rows[7..].fill(0);
    source_output(&job, &packet, &rows, &words, &[0]);
    assert!(
        job.compile_source_expression(&packet, &rows, &words, 1, &mut scratch)
            .is_none()
    );

    // Even with a fresh hash an opaque block cannot carry stale words.
    words[3] ^= 1;
    bind_snapshot(&mut job, &mut packet, &words);
    assert!(
        job.compile_source_expressions(&packet, &rows, &words, &mut scratch)
            .is_none()
    );
}

#[test]
fn explicit_source_bounds_the_whole_range_including_unrecorded_words() {
    let (mut job, mut packet) = fixture();
    let mut words = [0; AnalysisRequest::MAX_SOURCE_WORDS + 1];
    words[..4].copy_from_slice(&[packet[14], packet[26], packet[43], packet[55]]);
    let limit = AnalysisRequest::MAX_SOURCE_WORDS;
    bind_snapshot(&mut job, &mut packet, &words[..limit]);
    source_output(&job, &packet, &ROWS, &words[..limit], &[0, 1]);
    let mut scratch = [0; 256];
    assert!(
        job.compile_expressions(&packet, &ROWS, &mut scratch)
            .is_none()
    );
    for length in [0, 1, 3, limit + 1] {
        let snapshot = &words[..length];
        bind_snapshot(&mut job, &mut packet, snapshot);
        assert!(
            job.compile_source_expressions(&packet, &ROWS, snapshot, &mut scratch)
                .is_none()
        );
    }
}

#[test]
fn source_oracle_checks_unselected_blocks_and_the_entire_row_directory() {
    let (job, mut packet) = fixture();
    let words = [packet[14], packet[26], packet[43], packet[55]];
    let refused = |packet: &[u32], rows: &[u32]| {
        let mut scratch = [0; 256];
        assert!(
            job.compile_source_expression(packet, rows, &words, 0, &mut scratch)
                .is_none()
        );
        assert!(
            job.compile_source_expressions(packet, rows, &words, &mut scratch)
                .is_none()
        );
    };
    refused(&packet, &ROWS[..6]);
    for (i, value) in [(6, 0x1000), (7, 49), (7, 0), (10, 3)] {
        let mut rows = ROWS;
        rows[i] = value;
        refused(&packet, &rows);
    }
    let mut rows = ROWS;
    rows[7..].fill(0);
    for (i, value) in [(40, 128), (42, 0x1009), (45, 4096), (54, 0x1008)] {
        let mut wrong = packet;
        wrong[i] = value;
        refused(&wrong, &rows);
    }
    // Aligned, in range and byte-identical, but the second block reuses
    // both operation PCs of the primary block.
    packet.copy_within(8..37, 37);
    rows[6] = job.entry;
    refused(&packet, &rows);
}
