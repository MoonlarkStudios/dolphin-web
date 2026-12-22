// SPDX-License-Identifier: GPL-2.0-or-later
//! Shared ANA1 packets, scanner rows and output checks for the private tests.
extern crate std;

use core::cell::Cell;

use super::{AnalysisRequest, DIRECT, END_BLOCK, TAG};

#[path = "analysis/tests/batch.rs"]
mod batch;
#[path = "analysis/tests/contracts.rs"]
mod contracts;
#[path = "analysis/tests/paths.rs"]
mod paths;
#[path = "analysis/tests/snapshot.rs"]
mod snapshot;
#[path = "analysis/tests/suffix.rs"]
mod suffix;

// Parallel fixtures and the single-slot oracle also call source_hash.
std::thread_local! {
    pub(super) static HASH_CALLS: Cell<usize> = const { Cell::new(0) };
}

fn fixture() -> (AnalysisRequest, [u32; AnalysisRequest::WORDS]) {
    let job = AnalysisRequest {
        entry: 0x1000,
        version: 0x72c0_0025,
        mask: 0x4827_0000,
        layout: 0x225b_3795,
        hash: 0x48e2_113b_ac4b_1956,
        optimize: true,
    };
    let mut packet = [0; AnalysisRequest::WORDS];
    packet[..8].copy_from_slice(&[
        TAG,
        AnalysisRequest::WORDS as u32,
        job.entry,
        job.mask,
        job.layout,
        job.hash as u32,
        (job.hash >> 32) as u32,
        2,
    ]);
    for (i, block) in packet[8..].chunks_exact_mut(29).enumerate() {
        let pc = job.entry + 8 * i as u32;
        block[..5].copy_from_slice(&[pc, pc + 8, 2, 0, 2]);
        block[5..10].copy_from_slice(&[pc, 0x3863_0001, 1, DIRECT, u32::MAX]);
        let branch = if i == 0 { 0x4182_0010 } else { 0x4800_0010 };
        block[17..22].copy_from_slice(&[pc + 4, branch, 1, DIRECT | END_BLOCK, pc + 20]);
        block[28] = u32::from(i == 0); // bc reads CR0, b has no CR input.
    }
    (job, packet)
}

const ROWS: [u32; 12] = [
    0x1000,
    20,
    50,
    2,
    0x1014,
    0x1008,
    0x1008,
    72,
    98,
    2,
    0x101c,
    u32::MAX,
];

fn field(packet: &[u8], index: usize) -> usize {
    let start = index * 4;
    u32::from_le_bytes(packet[start..start + 4].try_into().unwrap()) as usize
}

fn bind_snapshot(job: &mut AnalysisRequest, packet: &mut [u32], words: &[u32]) {
    job.hash = super::source_hash(words);
    packet[5] = job.hash as u32;
    packet[6] = (job.hash >> 32) as u32;
}

fn source_output(
    job: &AnalysisRequest,
    packet: &[u32],
    rows: &[u32],
    words: &[u32],
    expected: &[usize],
) -> [u8; 256] {
    let mut bytes = [0; 256];
    let before = HASH_CALLS.get();
    let total = job
        .compile_source_expressions(packet, rows, words, &mut bytes)
        .unwrap();
    assert_eq!(HASH_CALLS.get() - before, 1);
    assert_eq!(&bytes[..4], b"EXB1");
    assert_eq!(field(&bytes, 1), total);
    assert_eq!(field(&bytes, 2), expected.len());
    let mut at = 16 + expected.len() * 12;
    for (i, &index) in expected.iter().enumerate() {
        let mut single = [0; 256];
        let length = job
            .compile_source_expression(packet, rows, words, index, &mut single)
            .unwrap();
        assert_eq!(field(&bytes, 4 + i * 3), index);
        assert_eq!(field(&bytes, 5 + i * 3), at);
        assert_eq!(field(&bytes, 6 + i * 3), length);
        assert_eq!(&bytes[at..at + length], &single[..length]);
        at += length;
    }
    assert_eq!(at, total);
    bytes
}

// The first branch can skip an assignment and enter the same addi/b pair
// as the longer fallthrough block. The last word is outside both blocks.
fn suffix_case(short_first: bool) -> (AnalysisRequest, [u32; 107], [u32; 18], [u32; 6]) {
    let (mut job, template) = fixture();
    let words = [
        0x3863_0001,
        0x4182_0008,
        0x3884_0002,
        0x38a4_ffff,
        0x4800_0010,
        0x6000_0000,
    ];
    let mut packet = [0; 107];
    packet[..8].copy_from_slice(&template[..8]);
    packet[1] = packet.len() as u32;
    packet[7] = 3;
    bind_snapshot(&mut job, &mut packet, &words);
    let mut rows = [0; 18];
    let mut ranges = [0..2, 2..5, 3..5];
    if short_first {
        ranges.swap(1, 2);
    }
    let mut at = 8;
    for (i, range) in ranges.into_iter().enumerate() {
        let pc = job.entry + 4 * range.start as u32;
        let end = job.entry + 4 * range.end as u32;
        let count = range.len() as u32;
        let target = if i == 0 { 0x100c } else { 0x1020 };
        let next = if i == 0 { end } else { u32::MAX };
        let start = 20 + 100 * i as u32;
        rows[6 * i..6 * i + 6].copy_from_slice(&[pc, start, start + 80, count, target, next]);
        packet[at..at + 5].copy_from_slice(&[pc, end, count, 0, count]);
        at += 5;
        for (j, &word) in words[range].iter().enumerate() {
            let address = pc + 4 * j as u32;
            packet[at..at + 5].copy_from_slice(&[address, word, 1, DIRECT, u32::MAX]);
            if address + 4 == end {
                packet[at + 3] |= END_BLOCK;
                packet[at + 4] = target;
                packet[at + 11] = u32::from(i == 0);
            }
            at += 12;
        }
    }
    assert_eq!(at, packet.len());
    (job, packet, rows, words)
}
