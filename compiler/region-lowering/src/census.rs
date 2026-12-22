// SPDX-License-Identifier: GPL-2.0-or-later
//! Locate execution counters in an unmodified C++ region fragment.

use crate::decode::{Instructions, Op, instructions};
use crate::dispatch::Dispatch;
use crate::paths;

// Suffixes after local.get 1 (effective address) or local.get 2 (word).
// Compare decoded values so opcode bytes inside immediates never match.
const MEM1: &[(u8, u32)] = &[
    (0x41, 0x8000_0000),
    (0x73, 0),
    (0x41, 0xbfff_ffff),
    (0x71, 0),
];
const SWAP32: &[(u8, u32)] = &[
    (0x41, 8),
    (0x77, 0),
    (0x41, 0x00ff_00ff),
    (0x71, 0),
    (0x20, 2),
    (0x41, 8),
    (0x78, 0),
    (0x41, 0xff00_ff00),
    (0x71, 0),
    (0x72, 0),
];
const SWAP16: &[(u8, u32)] = &[
    (0x41, 0xff),
    (0x71, 0),
    (0x41, 8),
    (0x74, 0),
    (0x20, 2),
    (0x41, 8),
    (0x76, 0),
    (0x41, 0xff),
    (0x71, 0),
    (0x72, 0),
];

/// Write strictly ordered (byte offset, bin) pairs and return their count.
/// Insert a stack-neutral increment **before** each named instruction.
///
/// Bins 0–3 count activations, dispatch loop iterations, block entries
/// and dispatch misses. Bins 4–8 count MEM1 view tests, 32- and 16-bit
/// swaps, scalar f64 multiplies and direct Wasm calls. Bin 9 counts the
/// main dispatcher's individual PC comparisons or table lookup. Bins 10
/// and 11 count FP and XER.SO refusals respectively.
///
/// On an unsupported body or insufficient space return `None`. Discard
/// all scratch records on refusal.
pub fn census(code: &[u8], records: &mut [u32]) -> Option<usize> {
    let head = Dispatch::parse(code)?;
    let mut sites = Sites {
        records,
        count: 0,
        previous: 0,
    };
    let mut ops = instructions(code)?;
    let mut depth = 1usize; // the function itself
    let table_depth = 4 + head.len(); // function, $X, $L, $D, $b(n-1)..$b0
    let mut blocks = 0;
    let mut entry = head.body_start();
    let mut miss = false;
    while let Some(next) = ops.next() {
        let op = next.ok()?;
        if op.start < head.body_start() {
            if sites.count == 0 {
                sites.push(op.start, 0)?;
            }
            match op.opcode {
                0x03 if depth == 2 => sites.push(op.end, 1)?, // inside $L
                0x46 | 0x0e if depth == table_depth => sites.push(op.start, 9)?,
                0x0f if depth == table_depth + 2 => sites.push(op.start, 10)?,
                0x0f if depth == 2 => sites.push(op.start, 11)?,
                _ => {}
            }
        } else {
            if op.start == entry {
                sites.push(expression(op, &ops), 2)?;
                blocks += 1;
            }
            // Only an end at the body's own depth closes the next block
            // label, or $D after the final body. Skip nested helper exits.
            if !miss && op.opcode == 0x0b && depth == table_depth - blocks {
                if blocks < head.len() {
                    entry = op.end;
                } else {
                    sites.push(op.end, 3)?;
                    miss = true;
                }
            }
            match op.opcode {
                0x20 if !miss => {
                    if let Some((at, bin)) = pattern(op.argument, &ops) {
                        sites.push(at, bin)?;
                    }
                }
                0xa2 => sites.push(op.start, 7)?,
                0x10 => sites.push(op.start, 8)?,
                _ => {}
            }
        }
        match op.opcode {
            0x02..=0x04 => depth += 1,
            0x0b => depth = depth.checked_sub(1)?,
            _ => {}
        }
    }
    (miss && blocks == head.len() && depth == 0).then_some(sites.count)
}

/// Count successive scalar word guards whose address calculation uses the
/// same stable cached base. Bin zero is the fragment activation. Bins one
/// through six partition the executed MEM1 offsets into other operations,
/// first or isolated words, repeated loads, repeated stores, raw word moves
/// and other mixed continuations. This is an upper bound. The diagnostic
/// does not assume that the original accesses would all fit one RAM range.
pub fn word_runs(code: &[u8], records: &mut [u32]) -> Option<usize> {
    use crate::access::{Access, access};
    let head = Dispatch::parse(code)?;
    let mut sites = Sites {
        records,
        count: 0,
        previous: 0,
    };
    let mut ops = instructions(code)?;
    let mut previous: Option<Access> = None;
    while let Some(item) = ops.next() {
        let op = item.ok()?;
        if sites.count == 0 {
            sites.push(op.start, 0)?;
        }
        if op.start < head.body_start()
            || op.opcode != 0x20
            || previous.is_some_and(|p| op.start < p.end)
        {
            continue;
        }
        if op.argument == 1 {
            if let Some((at, _)) = pattern(1, &ops) {
                sites.push(at, 1)?;
            }
        } else if (9..40).contains(&op.argument)
            && let Some(word) = access(code, op, ops.clone())
        {
            let adjacent = previous.filter(|p| p.end == word.start && p.base == word.base);
            let bin = match adjacent {
                None => 2,
                Some(p) if p.load && word.load => 3,
                Some(p) if !p.load && !word.load => 4,
                Some(p) if p.load && p.register == word.register => 5,
                Some(_) => 6,
            };
            sites.push(word.guard, bin)?;
            previous = Some(word);
        }
    }
    Some(sites.count)
}

/// Classify chosen NPCs in the original dispatch order. Bin 0 counts
/// activations and bin 1 counts entries to blocks without a recognized
/// static tail. Bins 2–8 count external targets, later blocks, self,
/// two-block cycles, three- or four-block cycles, longer cycles and
/// other earlier targets. The records have the same format as [`census`].
///
/// For a known tail the counter runs in the selected arm, before the
/// budget check. A helper that stops execution before that arm never
/// contributes. Cycle length uses the shortest possible forward path
/// through recognized direct tests, including FP-gated tests. This does
/// not mean that path was or will be taken.
pub fn loop_edges(code: &[u8], records: &mut [u32]) -> Option<usize> {
    let head = Dispatch::parse(code)?;
    let blocks = paths::analyze(code, &head)?;
    let mut sites = Sites {
        records,
        count: 0,
        previous: 0,
    };
    sites.push(instructions(code)?.next()?.ok()?.start, 0)?;
    let mut successors = [0; 64];
    for (i, block) in blocks[..head.len()].iter().enumerate() {
        let Some(tail) = block.tail else {
            sites.push(block.start, 1)?;
            continue;
        };
        if tail.cycles == 0
            || tail.gated & !tail.direct != 0
            || !(tail.charge < tail.budget && tail.budget < tail.resume && tail.resume < block.end)
        {
            return None;
        }
        successors[i] = tail.direct;
        for arm in [Some(tail.first), tail.second].into_iter().flatten() {
            if !(block.start..tail.charge).contains(&arm.at) {
                return None;
            }
            let bin = match head.index(arm.pc) {
                None => 2,
                Some(j) if j > i => 3,
                Some(j) if j == i => 4,
                Some(j) => cycle_bin(&successors, j, i),
            };
            sites.push(arm.at, bin)?;
        }
    }
    Some(sites.count)
}

// No path through a body later than the source can reach it by forward
// edges. At most 64 distinct nodes need to be visited for each backedge.
fn cycle_bin(successors: &[u64; 64], header: usize, source: usize) -> u32 {
    let target = 1u64 << source;
    let mut frontier = 1u64 << header;
    let mut visited = frontier;
    let mut distance = 0;
    while frontier != 0 {
        let mut next = 0;
        while frontier != 0 {
            next |= successors[frontier.trailing_zeros() as usize];
            frontier &= frontier - 1;
        }
        distance += 1;
        if next & target != 0 {
            return match distance {
                1 => 5,
                2 | 3 => 6,
                _ => 7,
            };
        }
        frontier = next & (target - 1) & !visited;
        visited |= frontier;
    }
    8
}

// A guarded mtmsr saves the MSR in local 65 just before b.expr.
fn expression(first: Op, rest: &Instructions<'_>) -> usize {
    if first.opcode == 0x20 && first.argument == 0 {
        let mut lookahead = rest.clone();
        if let (Some(Ok(load)), Some(Ok(set))) = (lookahead.next(), lookahead.next())
            && load.opcode == 0x28
            && set.opcode == 0x21
            && set.argument == 65
        {
            return set.end;
        }
    }
    first.start
}

// The straight-line patterns have no side exits. Count at the last
// operator so a sequence starting the block has a distinct counter site.
fn pattern(local: u32, rest: &Instructions<'_>) -> Option<(usize, u32)> {
    let last = |suffix: &[(u8, u32)]| {
        let mut ops = rest.clone();
        let mut offset = None;
        for &expected in suffix {
            let op = ops.next()?.ok()?;
            if (op.opcode, op.argument) != expected {
                return None;
            }
            offset = Some(op.start);
        }
        offset
    };
    match local {
        1 => last(MEM1).map(|at| (at, 4)),
        2 => last(SWAP32)
            .map(|at| (at, 5))
            .or_else(|| last(SWAP16).map(|at| (at, 6))),
        _ => None,
    }
}

struct Sites<'a> {
    records: &'a mut [u32],
    count: usize,
    previous: usize,
}

impl Sites<'_> {
    fn push(&mut self, at: usize, bin: u32) -> Option<()> {
        if at <= self.previous {
            return None;
        }
        let index = 2 * self.count;
        self.records
            .get_mut(index..index + 2)?
            .copy_from_slice(&[at as u32, bin]);
        self.previous = at;
        self.count += 1;
        Some(())
    }
}

#[cfg(test)]
mod tests {
    use super::{census, cycle_bin};

    #[test]
    fn shortest_forward_path_can_skip_opaque_or_unrelated_bodies() {
        let mut graph = [0u64; 64];
        graph[0] = (1 << 1) | (1 << 25);
        graph[1] = 1 << 3;
        graph[3] = 1 << 60;
        graph[60] = 1 << 63;
        assert_eq!(cycle_bin(&graph, 0, 63), 7);
        assert_eq!(cycle_bin(&graph, 0, 60), 6);
        assert_eq!(cycle_bin(&graph, 0, 3), 6);
        assert_eq!(cycle_bin(&graph, 0, 25), 5);
        assert_eq!(cycle_bin(&graph, 1, 25), 8);
        graph[25] = 1 << 63;
        assert_eq!(cycle_bin(&graph, 0, 63), 6);
        graph[0] |= 1 << 63;
        assert_eq!(cycle_bin(&graph, 0, 63), 5);
    }

    const FRAME: &[u8] = &[
        9, 3, 0x7f, 2, 0x7e, 1, 0x7c, 1, 0x7f, 32, 0x7f, 16, 0x7c, 3, 0x7f, 4, 0x7b, 3, 0x7f, 0x20,
        0, 0x2d, 0, 1, 0x41, 2, 0x71, 4, 0x40, 0x41, 1, 0x0f, 0x0b, 0x20, 0, 0x28, 2, 4, 0x21, 56,
        0x20, 0, 0x28, 2, 4, 0x21, 57, 0x20, 0, 0x28, 2, 12, 0x21, 58,
    ];
    const LABELS: &[u8] = &[2, 0x40, 3, 0x40, 2, 0x40, 2, 0x40, 2, 0x40];
    const DENSE: &[u8] = &[
        0x20, 56, 0x41, 4, 0x6b, 0x41, 2, 0x78, 0x0e, 3, 1, 2, 0, 2, 0x0b,
    ];
    const END: &[u8] = &[0x0b, 1, 0x0b, 0x0b, 0x0b, 0x41, 0, 0x0b];

    #[test]
    fn count_each_block_once_after_its_msr_save() {
        let save = &[0x20, 0, 0x28, 2, 16, 0x21, 65][..];
        let nested = &[0x41, 0, 4, 0x40, 1, 0x0b][..];
        let code = [FRAME, LABELS, DENSE, save, nested, END].concat();
        let mut records = [0; 14];
        assert_eq!(census(&code, &mut records), Some(7));
        assert_eq!(records, [19, 0, 31, 11, 58, 1, 72, 9, 86, 2, 93, 2, 95, 3]);
        assert_eq!(census(&code, &mut records[..13]), None);
        assert_eq!(census(&code[..code.len() - 1], &mut records), None);
    }

    #[test]
    fn sparse_head_counts_only_the_main_pc_comparisons() {
        let fp = &[
            0x20, 0, 0x28, 2, 16, 0x41, 0x80, 0xc0, 0, 0x71, 0x45, 0x21, 64,
        ][..];
        let guard = &[
            0x20, 64, 4, 0x40, 2, 0x40, 2, 0x40, 0x20, 56, 0x41, 4, 0x46, 0x0d, 0, 0x0c, 1, 0x0b,
            0x20, 0, 0x20, 56, 0x36, 2, 4, 0x20, 0, 0x20, 56, 0x36, 2, 8, 0x20, 0, 0x20, 58, 0x36,
            2, 12, 0x41, 1, 0x0f, 0x0b, 0x0b,
        ][..];
        let sparse = &[
            0x20, 56, 0x41, 48, 0x46, 0x0d, 0, 0x20, 56, 0x41, 4, 0x46, 0x0d, 1, 0x0c, 2, 0x0b,
        ][..];
        let code = [FRAME, fp, LABELS, guard, sparse, &[1], END].concat();
        let mut records = [0; 18];
        assert_eq!(census(&code, &mut records), Some(9));
        let main = (FRAME.len() + fp.len() + LABELS.len() + guard.len()) as u32;
        assert_eq!(&records[6..12], &[main - 3, 10, main + 4, 9, main + 11, 9]);
    }

    #[test]
    fn distinguish_swaps_tests_and_calls_from_immediate_bytes() {
        let body = &[
            0x20, 1, 0x41, 0x80, 0x80, 0x80, 0x80, 0x78, 0x73, 0x41, 0xff, 0xff, 0xff, 0xff, 0x7b,
            0x71, 0x1a, // MEM1
            0x20, 2, 0x41, 8, 0x77, 0x41, 0xff, 0x81, 0xfc, 7, 0x71, 0x20, 2, 0x41, 8, 0x78, 0x41,
            0x80, 0xfe, 0x83, 0x78, 0x71, 0x72, 0x1a, // 32
            0x20, 2, 0x41, 0xff, 1, 0x71, 0x41, 8, 0x74, 0x20, 2, 0x41, 8, 0x76, 0x41, 0xff, 1,
            0x71, 0x72, 0x1a, // 16
            0x44, 0x10, 0xa2, 0x0b, 0x46, 0x0e, 0, 0, 0, 0x20, 6, 0xa2, 0x1a, 0x10, 0x80, 0x80,
            0x80, 0x80, 0, 0x12, 0x80, 0x80, 0x80, 0x80, 0,
        ][..];
        let code = [FRAME, LABELS, DENSE, body, END].concat();
        let mut records = [0; 24];
        assert_eq!(census(&code, &mut records), Some(12));
        let expected = [(0x71, 4), (0x72, 5), (0x72, 6), (0xa2, 7), (0x10, 8)];
        for (pair, (opcode, bin)) in records[10..20].chunks_exact(2).zip(expected) {
            assert_eq!((code[pair[0] as usize], pair[1]), (opcode, bin));
        }
    }
}
