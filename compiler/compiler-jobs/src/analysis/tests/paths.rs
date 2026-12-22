// SPDX-License-Identifier: GPL-2.0-or-later
use super::{HASH_CALLS, ROWS, bind_snapshot, field, fixture, suffix_case};
use crate::AnalysisRequest;

// Every eligible cold entry must survive, even when another edit embeds it.
fn check(
    job: &AnalysisRequest,
    packet: &[u32],
    rows: &[u32],
    words: &[u32],
    pairs: &[(usize, usize)],
) {
    let mut baseline = [0; 1024];
    let size = job
        .compile_source_expressions(packet, rows, words, &mut baseline)
        .unwrap();
    let count = field(&baseline, 2);
    let mut out = [0; 1024];
    let before = HASH_CALLS.get();
    let total = job
        .compile_expression_paths(packet, rows, words, &mut out)
        .unwrap();
    assert_eq!(HASH_CALLS.get() - before, 1);
    assert_eq!(&out[..4], b"EXB2");
    assert_eq!(field(&out, 1), total);
    assert_eq!(field(&out, 2), count);
    assert_eq!(field(&out, 3), pairs.len());
    let mut at = 16 + 20 * count;
    for i in 0..count {
        let index = field(&baseline, 4 + 3 * i);
        let old = field(&baseline, 5 + 3 * i);
        let original = &baseline[old..old + field(&baseline, 6 + 3 * i)];
        assert_eq!(field(&out, 4 + 5 * i), index);
        assert_eq!(field(&out, 5 + 5 * i), at);
        let length = field(&out, 6 + 5 * i);
        let successor = field(&out, 7 + 5 * i);
        let inline = field(&out, 8 + 5 * i);
        let edit = &out[at..at + length];
        if let Some(&(_, target)) = pairs.iter().find(|&&(source, _)| source == index) {
            assert_eq!(successor, target);
            assert_ne!(edit, original);
            assert_eq!(&edit[inline - 2..inline + 2], &[4, 0x40, 0x20, 58]);
        } else {
            assert_eq!((successor, inline), (u32::MAX as usize, 0));
            assert_eq!(edit, original);
        }
        at += length;
    }
    assert_eq!(at, total);

    // The single-edits-only packet must fit at its exact size. A failed
    // speculative write must not damage any later baseline payload.
    let minimum = size + count * 8;
    let mut tight = [0; 1024];
    assert_eq!(
        job.compile_expression_paths(packet, rows, words, &mut tight[..minimum]),
        Some(minimum)
    );
    assert_eq!(field(&tight, 3), 0);
    assert_eq!(
        &tight[16 + 20 * count..minimum],
        &baseline[16 + 12 * count..size]
    );
    assert!(
        job.compile_expression_paths(packet, rows, words, &mut tight[..minimum - 1])
            .is_none()
    );
}

fn rebind(job: &mut AnalysisRequest, packet: &mut [u32]) -> [u32; 4] {
    let words = [packet[14], packet[26], packet[43], packet[55]];
    bind_snapshot(job, packet, &words);
    words
}

#[test]
fn plans_fallthrough_and_jump_but_excludes_reverse_and_self_edges() {
    let (mut job, mut packet) = fixture();
    let mut rows = ROWS;
    let words = rebind(&mut job, &mut packet);
    check(&job, &packet, &rows, &words, &[(0, 1)]);

    packet[26] = 0x4800_0004; // b to B
    packet[29] = 0x1008;
    packet[36] = 0;
    rows[4] = 0x1008;
    rows[5] = u32::MAX;
    let words = rebind(&mut job, &mut packet);
    check(&job, &packet, &rows, &words, &[(0, 1)]);

    packet[26] = 0x4bff_fffc; // b to A
    packet[29] = 0x1000;
    packet[55] = 0x4bff_fff4; // B also jumps back to A
    packet[58] = 0x1000;
    rows[4] = 0x1000;
    rows[10] = 0x1000;
    let words = rebind(&mut job, &mut packet);
    check(&job, &packet, &rows, &words, &[]);
}

#[test]
fn positive_overlap_then_discovery_index_decide_between_successors() {
    for short_first in [true, false] {
        let (mut job, mut packet, rows, mut words) = suffix_case(short_first);
        // Both taken and fallthrough read A's r3 through the shared suffix.
        words[3] = 0x38a3_ffff;
        packet[if short_first { 43 } else { 55 }] = words[3];
        packet[84] = words[3];
        bind_snapshot(&mut job, &mut packet, &words);
        check(&job, &packet, &rows, &words, &[(0, 1)]);

        // The longer block also overwrites r3. Prefer it in either order.
        words[2] = 0x3863_0002;
        packet[if short_first { 72 } else { 43 }] = words[2];
        bind_snapshot(&mut job, &mut packet, &words);
        check(
            &job,
            &packet,
            &rows,
            &words,
            &[(0, if short_first { 2 } else { 1 })],
        );
    }
}

#[test]
fn refuses_stale_or_malformed_input_and_keeps_independent_edits() {
    let (mut job, mut packet) = fixture();
    let words = rebind(&mut job, &mut packet);
    let mut scratch = [0; 256];
    for field in [14, 43, 54] {
        let mut stale = packet;
        stale[field] ^= 1;
        assert!(
            job.compile_expression_paths(&stale, &ROWS, &words, &mut scratch)
                .is_none()
        );
    }
    let mut rows = ROWS;
    rows[7] = rows[2] - 1;
    assert!(
        job.compile_expression_paths(&packet, &rows, &words, &mut scratch)
            .is_none()
    );
    rows = ROWS;
    rows[10] += 4; // Aligned destination inconsistent with the analyzed exit.
    check(&job, &packet, &rows, &words, &[]);
    rows[7..].fill(0);
    check(&job, &packet, &rows, &words, &[]);
    for index in [11, 40, 45] {
        let mut incompatible = packet;
        incompatible[index] |= 1;
        check(&job, &incompatible, &ROWS, &words, &[]);
    }
    packet[43] = 0x3884_0001; // B touches only r4.
    let words = rebind(&mut job, &mut packet);
    check(&job, &packet, &ROWS, &words, &[]);
}

#[test]
fn long_successor_keeps_its_edit_but_cannot_be_inlined() {
    let (mut job, template) = fixture();
    for cycles in [8usize, 9] {
        let mut packet = [0; 150];
        let packet = &mut packet[..42 + 12 * cycles];
        packet[..42].copy_from_slice(&template[..42]);
        let mut rows = ROWS;
        rows[8] = 240;
        rows[9] = cycles as u32;
        rows[10] = 0x1008 + 4 * cycles as u32 + 12;
        packet[1] = packet.len() as u32;
        packet[38] = rows[10] - 12;
        packet[39] = rows[9];
        packet[41] = rows[9];
        let mut words = [0; 11];
        words[..2].copy_from_slice(&[template[14], template[26]]);
        for (i, op) in packet[42..].chunks_exact_mut(12).enumerate() {
            if i + 1 == cycles {
                op.copy_from_slice(&template[54..66]);
                op[4] = rows[10];
            } else {
                op.copy_from_slice(&template[42..54]);
            }
            op[0] = 0x1008 + 4 * i as u32;
            words[2 + i] = op[1];
        }
        let words = &words[..2 + cycles];
        bind_snapshot(&mut job, packet, words);
        check(
            &job,
            packet,
            &rows,
            words,
            if cycles == 8 { &[(0, 1)] } else { &[] },
        );
    }
}

#[test]
fn each_cold_entry_can_have_its_own_independent_pair() {
    let (mut job, template) = fixture();
    let mut packet = [0; 8 + 3 * 29];
    packet[..8].copy_from_slice(&template[..8]);
    packet[1] = packet.len() as u32;
    packet[7] = 3;
    let mut words = [0; 6];
    let mut rows = [0; 18];
    for (i, block) in packet[8..].chunks_exact_mut(29).enumerate() {
        let pc = job.entry + i as u32 * 8;
        block.copy_from_slice(&template[37..]);
        block[0] = pc;
        block[1] = pc + 8;
        block[5] = pc;
        block[17] = pc + 4;
        block[18] = 0x4800_0004;
        block[21] = pc + 8;
        words[2 * i..2 * i + 2].copy_from_slice(&[block[6], block[18]]);
        let start = 20 + i as u32 * 100;
        rows[6 * i..6 * i + 6].copy_from_slice(&[pc, start, start + 64, 2, pc + 8, u32::MAX]);
    }
    bind_snapshot(&mut job, &mut packet, &words);
    check(&job, &packet, &rows, &words, &[(0, 1), (1, 2)]);
}
