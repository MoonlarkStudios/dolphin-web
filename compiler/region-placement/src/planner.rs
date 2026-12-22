// SPDX-License-Identifier: GPL-2.0-or-later
//! Deterministic greedy grouping over one validated image.
//!
//! A move gains transfers that were originally external and become local.
//! It loses both incoming and outgoing local transfers that become external.
//! Independently charging each cluster its full boundary is conservative if
//! two selected clusters cut the same original link.
#![forbid(unsafe_code)]

use std::cmp::Reverse;

const MAX_CLUSTER_SIZE: usize = 24;
const MAX_CLUSTERS: usize = 8;
const MIN_TRANSFERS: u64 = 100_000;

#[derive(Clone, Copy)]
pub(super) struct Member {
    pub group: u32,
    pub eligible: bool,
    pub cpu_us: u32,
}

// Direction does not affect whether two endpoints share a group. Even
// twice the total count (one million u32 observations) fits in a u64.
#[derive(Clone, Copy)]
pub(super) struct Edge {
    a: usize,
    b: usize,
    transfers: u64,
}

impl Edge {
    pub(super) fn new(from: u32, to: u32, transfers: u32) -> Self {
        Self {
            a: from.min(to) as usize,
            b: from.max(to) as usize,
            transfers: u64::from(transfers),
        }
    }
}

#[derive(Default)]
struct Component {
    owners: Vec<usize>,
    cpu_us: u64,
    gained: u64,
    displaced: u64,
    // Total net transfers of the strongest disjoint proposals seen below
    // this node, even when the current union would be a regression.
    best: u64,
}

struct Candidate {
    owners: Vec<usize>,
    net: u64,
    cpu_us: u64,
}

impl Component {
    fn propose(&mut self) -> Option<Candidate> {
        let net = self.gained.saturating_sub(self.displaced);
        // Preserve a smaller profitable proposal if extra owners buy less
        // than 100k transfers or less than 1% of the previous net.
        let minimum_gain = MIN_TRANSFERS.max(self.best.div_ceil(100));
        if self.cpu_us == 0 || net < self.best + minimum_gain {
            return None;
        }
        self.best = net;
        let mut owners = self.owners.clone();
        owners.sort_unstable();
        Some(Candidate {
            owners,
            net,
            cpu_us: self.cpu_us,
        })
    }
}

struct Graph<'a> {
    members: &'a [Member],
    edges: Vec<Edge>,
    incident: Vec<Vec<usize>>,
    root: Vec<usize>,
    components: Vec<Component>,
}

impl<'a> Graph<'a> {
    fn new(members: &'a [Member], mut edges: Vec<Edge>) -> Self {
        let mut components: Vec<_> = members
            .iter()
            .enumerate()
            .map(|(i, member)| Component {
                owners: vec![i],
                cpu_us: u64::from(member.cpu_us),
                ..Component::default()
            })
            .collect();

        edges.retain(|edge| {
            let Edge { a, b, transfers } = *edge;
            if a == b {
                return false;
            }
            // A local neighbor that cannot move still costs a transfer.
            if members[a].group == members[b].group {
                components[a].displaced += transfers;
                components[b].displaced += transfers;
            }
            members[a].eligible && members[b].eligible
        });
        edges.sort_unstable_by_key(|edge| (edge.a, edge.b));
        edges.dedup_by(|later, first| {
            if (later.a, later.b) != (first.a, first.b) {
                return false;
            }
            first.transfers += later.transfers;
            true
        });
        edges.sort_unstable_by_key(|edge| (Reverse(edge.transfers), edge.a, edge.b));

        // Weak links never trigger a union but still affect its exact score.
        let mut incident = vec![Vec::new(); members.len()];
        for (i, edge) in edges.iter().enumerate() {
            incident[edge.a].push(i);
            incident[edge.b].push(i);
        }
        Self {
            members,
            edges,
            incident,
            root: (0..members.len()).collect(),
            components,
        }
    }

    fn join(&mut self, edge: Edge) -> Option<Candidate> {
        let mut keep = self.root[edge.a];
        let mut merged = self.root[edge.b];
        if keep == merged {
            return None;
        }
        let left = self.components[keep].owners.len();
        let right = self.components[merged].owners.len();
        if left + right > MAX_CLUSTER_SIZE {
            return None;
        }
        if left < right {
            std::mem::swap(&mut keep, &mut merged);
        }

        let smaller = std::mem::take(&mut self.components[merged]);
        let larger = &mut self.components[keep];
        larger.cpu_us += smaller.cpu_us;
        larger.gained += smaller.gained;
        larger.displaced += smaller.displaced;
        larger.best += smaller.best;

        // Scan only the smaller side. Each owner's component at least
        // doubles on each scan. Keep all roots fixed until every crossing
        // link has been counted once, including those in the reverse direction.
        for &owner in &smaller.owners {
            for &index in &self.incident[owner] {
                let link = self.edges[index];
                let other = if link.a == owner { link.b } else { link.a };
                if self.root[other] != keep {
                    continue;
                }
                if self.members[owner].group == self.members[other].group {
                    // Both original endpoint penalties disappear together.
                    larger.displaced -= 2 * link.transfers;
                } else {
                    larger.gained += link.transfers;
                }
            }
        }
        for owner in smaller.owners {
            self.root[owner] = keep;
            larger.owners.push(owner);
        }
        larger.propose()
    }
}

pub(super) fn plan(members: &[Member], edges: Vec<Edge>) -> Vec<u32> {
    let mut graph = Graph::new(members, edges);
    let mut candidates = Vec::new();
    for index in 0..graph.edges.len() {
        let edge = graph.edges[index];
        if edge.transfers < MIN_TRANSFERS {
            break;
        }
        if let Some(candidate) = graph.join(edge) {
            candidates.push(candidate);
        }
    }

    // Within each factor-of-two transfer band, prefer owners with more
    // sampled CPU exposure. This is not an estimate of recoverable CPU.
    candidates.sort_unstable_by_key(|c| {
        (
            Reverse(c.net.ilog2()),
            Reverse(c.cpu_us),
            Reverse(c.net),
            c.owners[0],
        )
    });
    let mut result = vec![0; members.len()];
    let mut selected = 0;
    for candidate in candidates {
        if candidate.owners.iter().any(|&owner| result[owner] != 0) {
            continue;
        }
        selected += 1;
        for owner in candidate.owners {
            result[owner] = selected as u32;
        }
        if selected == MAX_CLUSTERS {
            break;
        }
    }
    result
}
