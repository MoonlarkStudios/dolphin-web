// SPDX-License-Identifier: GPL-2.0-or-later
//! Separate count-only instrumentation for opaque exits and address use.

use crate::bases::{self, MAX_POINTS, Point};
use crate::decode::instructions;
use crate::dispatch::Dispatch;
use crate::{exits, paths};

/// Select one counter at each block's entry and one before each eligible
/// non-updating word access. Use the same record layout as [`crate::census`].
///
/// Bins 0–7 count fragment activations and block entries by static exit
/// shape (unknown, ordinary, call, jump, unconditional linked register,
/// return, other indirect). Bins 8–11 count isolated accesses, first uses
/// of a shared base, and later uses of the same and different displacements.
/// The latter counters run before the memory decision. Branches that exit
/// early contribute a block entry even when they never reach its tail.
pub fn effects(code: &[u8], records: &mut [u32]) -> Option<usize> {
    let head = Dispatch::parse(code)?;
    let all = paths::analyze(code, &head)?;
    let blocks = &all[..head.len()];
    let classes = exits::classify(code, &head, blocks)?;
    let mut points = [Point::default(); MAX_POINTS];
    let len = bases::groups(code, blocks, &mut points)?;
    let points = points.get(..len)?;
    let count = 1 + head.len() + points.len();
    let mut entries = records.get_mut(..2 * count)?.chunks_exact_mut(2);
    let mut previous = 0;
    let mut push = |at: usize, bin: u32| {
        if at <= previous {
            return None;
        }
        entries.next()?.copy_from_slice(&[at as u32, bin]);
        previous = at;
        Some(())
    };
    push(instructions(code)?.next()?.ok()?.start, 0)?;
    let mut sites = points.iter().peekable();
    for (block, class) in blocks.iter().zip(classes) {
        if !(1..=7).contains(&class) {
            return None;
        }
        push(block.start, class)?;
        while let Some(point) = sites.next_if(|p| p.guard < block.end) {
            if !(2..=5).contains(&point.kind) || code.get(point.guard) != Some(&4) {
                return None;
            }
            push(point.guard, point.kind + 6)?;
        }
    }
    sites.next().is_none().then_some(count)
}
