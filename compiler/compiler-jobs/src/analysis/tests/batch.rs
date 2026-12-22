// SPDX-License-Identifier: GPL-2.0-or-later
use super::{HASH_CALLS, ROWS, field, fixture};
use crate::{AnalysisRequest, ExpressionSlot};

fn check_batch(job: &AnalysisRequest, packet: &[u32], rows: &[u32], expected: &[usize]) {
    let mut output = [0xa5; 4096];
    let before = HASH_CALLS.get();
    let total = job.compile_expressions(packet, rows, &mut output).unwrap();
    assert_eq!(HASH_CALLS.get() - before, 1);
    assert_eq!(&output[..4], b"EXB1");
    assert_eq!(field(&output, 1), total);
    assert_eq!(field(&output, 2), expected.len());
    assert_eq!(field(&output, 3), 0);
    let mut position = 16 + 12 * expected.len();
    for (i, &index) in expected.iter().enumerate() {
        let row = &rows[index * 6..];
        let slot = ExpressionSlot {
            index,
            start: row[0],
            cycles: row[3],
            taken: row[4],
            fallthrough: (row[5] != u32::MAX).then_some(row[5]),
        };
        let mut single = [0; AnalysisRequest::MAX_EXPRESSION_BYTES];
        let length = job.compile_expression(packet, slot, &mut single).unwrap();
        assert_eq!(field(&output, 4 + 3 * i), index);
        assert_eq!(field(&output, 5 + 3 * i), position);
        assert_eq!(field(&output, 6 + 3 * i), length);
        assert_eq!(&output[position..position + length], &single[..length]);
        position += length;
    }
    assert_eq!(position, total);
    let mut tight = [0; 4096];
    assert_eq!(
        job.compile_expressions(packet, rows, &mut tight[..total]),
        Some(total)
    );
    assert_eq!(tight[..total], output[..total]);
    assert!(
        job.compile_expressions(packet, rows, &mut tight[..total - 1])
            .is_none()
    );
}

#[test]
fn batch_matches_single_expressions_and_preserves_original_indices() {
    let (mut job, mut packet) = fixture();
    check_batch(&job, &packet, &ROWS, &[0, 1]);
    let mut opaque = ROWS;
    opaque[1..6].fill(0);
    check_batch(&job, &packet, &opaque, &[1]);
    opaque[7..12].fill(0);
    assert!(
        job.compile_expressions(&packet, &opaque, &mut [0; 256])
            .is_none()
    );

    packet[14] = 0x8063_0000; // lwz is outside the integer expression vocabulary.
    job.hash = crate::analysis::source_hash(&[packet[14], packet[26], packet[43], packet[55]]);
    packet[5] = job.hash as u32;
    packet[6] = (job.hash >> 32) as u32;
    check_batch(&job, &packet, &ROWS, &[1]);
}

#[test]
fn batch_rejects_bad_framing_even_after_a_supported_slot() {
    let (job, packet) = fixture();
    let mut out = [0; 256];
    for n in 0..ROWS.len() {
        assert!(
            job.compile_expressions(&packet, &ROWS[..n], &mut out)
                .is_none()
        );
    }
    let mut extra = [0; 18];
    extra[..ROWS.len()].copy_from_slice(&ROWS);
    assert!(job.compile_expressions(&packet, &extra, &mut out).is_none());
    for (i, wrong) in [
        (0, 0x1008),
        (1, 0),
        (6, 0x1000),
        (7, 0),
        (7, 20),
        (7, 49),
        (7, 98),
        (8, 72),
        (8, 262144),
        (9, 1),
        (9, 65),
        (10, 3),
        (11, 0x1014),
    ] {
        let mut rows = ROWS;
        rows[i] = wrong;
        assert!(
            job.compile_expressions(&packet, &rows, &mut out).is_none(),
            "row field {i}"
        );
    }
}

#[test]
fn batch_verifies_the_entire_source_before_emitting() {
    let (job, packet) = fixture();
    let mut rows = ROWS;
    rows[7..].fill(0);
    check_batch(&job, &packet, &rows, &[0]);
    for i in (0..8).chain([37, 41, 42, 43, 54, 55]) {
        let mut wrong = packet;
        wrong[i] ^= 1;
        let mut out = [0xa5; 256];
        assert!(
            job.compile_expressions(&wrong, &rows, &mut out).is_none(),
            "word {i}"
        );
        assert_eq!(out, [0xa5; 256]);
    }
}

#[test]
fn batch_accepts_full_directory_in_discovery_order() {
    const COUNT: usize = AnalysisRequest::MAX_SLOTS;
    let (mut job, template) = fixture();
    let mut packet = [0; 8 + COUNT * 29];
    let mut rows = [0; COUNT * 6];
    let mut words = [0; COUNT * 2];
    packet[..8].copy_from_slice(&template[..8]);
    packet[1] = packet.len() as u32;
    packet[7] = COUNT as u32;
    for (i, block) in packet[8..].chunks_exact_mut(29).enumerate() {
        // The first entry must be primary. Discover the rest backwards.
        let ordinal = if i == 0 { 0 } else { COUNT - i };
        let pc = job.entry + 8 * ordinal as u32;
        block.copy_from_slice(&template[37..]);
        block[0] = pc;
        block[1] = pc + 8;
        block[5] = pc;
        block[6] += ordinal as u32;
        block[17] = pc + 4;
        block[21] = pc + 20;
        words[2 * ordinal..2 * ordinal + 2].copy_from_slice(&[block[6], block[18]]);
        let start = 20 + 64 * i as u32;
        rows[6 * i..6 * i + 6].copy_from_slice(&[pc, start, start + 32, 2, pc + 20, u32::MAX]);
    }
    job.hash = crate::analysis::source_hash(&words);
    packet[5] = job.hash as u32;
    packet[6] = (job.hash >> 32) as u32;
    check_batch(
        &job,
        &packet,
        &rows,
        &core::array::from_fn::<_, COUNT, _>(|i| i),
    );
}

#[test]
fn batch_rejects_reserved_bits_and_bounds_even_on_opaque_entries() {
    let (job, mut packet) = fixture();
    let mut rows = ROWS;
    rows[7..].fill(0);
    packet[40] = 1 << 6;
    packet[45] |= 1 << 10;
    check_batch(&job, &packet, &rows, &[0]);
    check_batch(&job, &packet, &ROWS, &[0]);
    for (index, value) in [
        (7, 0),
        (7, 65),
        (7, u32::MAX),
        (40, 128),
        (41, 257),
        (45, 4096),
        (57, 4096),
    ] {
        let mut wrong = packet;
        wrong[index] = value;
        assert!(
            job.compile_expressions(&wrong, &rows, &mut [0; 256])
                .is_none()
        );
    }
}
