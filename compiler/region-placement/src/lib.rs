// SPDX-License-Identifier: GPL-2.0-or-later
//! Offline, profile-directed placement of complete region owners.
//!
//! Use one standalone Wasm instance per image. The host supplies dense owner
//! indices, original group IDs and aggregate observations. It retains all
//! source identities, eligibility checks and responsibility for applying the
//! result. Validate integers before converting them to Wasm i32 arguments.
//!
//! Every write returns one on success. Zero discards the session, including
//! any previous result. Only a successful plan permits reads. No addresses,
//! guest bytes, host pointers or shared memory cross the interface.

mod planner;

use std::cell::RefCell;

use planner::{Edge, Member};

#[cfg(test)]
mod tests;

const MAX_MEMBERS: usize = 65_536;
const MAX_EDGES: usize = 1_000_000;

struct Profile {
    members: Vec<Option<Member>>,
    remaining: usize,
    edges: Vec<Edge>,
}

#[derive(Default)]
enum Session {
    #[default]
    Empty,
    Collecting(Profile),
    Planned(Vec<u32>),
}

thread_local! {
    static SESSION: RefCell<Session> = const { RefCell::new(Session::Empty) };
}

fn record(add: impl FnOnce(&mut Profile) -> Option<()>) -> u32 {
    SESSION.with_borrow_mut(|session| {
        if let Session::Collecting(profile) = session
            && add(profile).is_some()
        {
            return 1;
        }
        *session = Session::Empty;
        0
    })
}

/// Discards any existing session and starts a profile of 1 to 65,536 owners.
// SAFETY: The standalone Wasm library defines this scalar export exactly once.
#[unsafe(no_mangle)]
#[must_use]
pub extern "C" fn begin_v1(count: u32) -> u32 {
    SESSION.with_borrow_mut(|session| {
        *session = Session::Empty;
        let count = count as usize;
        if !(1..=MAX_MEMBERS).contains(&count) {
            return 0;
        }
        *session = Session::Collecting(Profile {
            members: vec![None; count],
            remaining: count,
            edges: Vec::new(),
        });
        1
    })
}

/// Registers an owner exactly once. Index and original group are zero-based
/// and below the owner count. Eligibility is 0 or 1. CPU time in microseconds
/// covers the whole owner, including work no placement could remove.
// SAFETY: The standalone Wasm library defines this scalar export exactly once.
#[unsafe(no_mangle)]
#[must_use]
pub extern "C" fn member_v1(index: u32, group: u32, eligible: u32, cpu_us: u32) -> u32 {
    record(|profile| {
        if group as usize >= profile.members.len() || eligible > 1 {
            return None;
        }
        let slot = profile.members.get_mut(index as usize)?;
        if slot.is_some() {
            return None;
        }
        *slot = Some(Member {
            group,
            eligible: eligible == 1,
            cpu_us,
        });
        profile.remaining -= 1;
        Some(())
    })
}

/// Records one positive directed count after all owners have been supplied.
/// Submit local transfers too. Repeated observations count toward the limit
/// of one million edges. Self transfers never change locality.
// SAFETY: The standalone Wasm library defines this scalar export exactly once.
#[unsafe(no_mangle)]
#[must_use]
pub extern "C" fn edge_v1(from: u32, to: u32, transfers: u32) -> u32 {
    record(|profile| {
        if profile.remaining != 0
            || profile.edges.len() >= MAX_EDGES
            || from.max(to) as usize >= profile.members.len()
            || transfers == 0
        {
            return None;
        }
        profile.edges.push(Edge::new(from, to, transfers));
        Some(())
    })
}

/// Consumes the complete profile. A successful plan may move no owners.
// SAFETY: The standalone Wasm library defines this scalar export exactly once.
#[unsafe(no_mangle)]
#[must_use]
pub extern "C" fn plan_v1() -> u32 {
    SESSION.with_borrow_mut(|session| {
        let Session::Collecting(profile) = std::mem::take(session) else {
            return 0;
        };
        let Some(members) = profile.members.into_iter().collect::<Option<Vec<_>>>() else {
            return 0;
        };
        *session = Session::Planned(planner::plan(&members, profile.edges));
        1
    })
}

/// Returns zero to keep the original group, a new cluster ID from 1 to 8,
/// or u32::MAX for an invalid read. Read errors leave the result intact.
// SAFETY: The standalone Wasm library defines this scalar export exactly once.
#[unsafe(no_mangle)]
#[must_use]
pub extern "C" fn cluster_v1(index: u32) -> u32 {
    SESSION.with_borrow(|session| match session {
        Session::Planned(clusters) => clusters.get(index as usize).copied().unwrap_or(u32::MAX),
        _ => u32::MAX,
    })
}
