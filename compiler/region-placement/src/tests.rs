// SPDX-License-Identifier: GPL-2.0-or-later
use super::{MAX_EDGES, begin_v1, cluster_v1, edge_v1, member_v1, plan_v1};

const INVALID: u32 = u32::MAX;

#[derive(Clone, Copy)]
struct Owner {
    group: u32,
    eligible: bool,
    cpu_us: u32,
}

fn owner(group: u32) -> Owner {
    Owner {
        group,
        eligible: true,
        cpu_us: 1,
    }
}

fn fixed(group: u32) -> Owner {
    Owner {
        group,
        eligible: false,
        cpu_us: 0,
    }
}

type Observation = (u32, u32, u32);

fn plan(owners: &[Owner], observations: &[Observation]) -> Vec<u32> {
    assert_eq!(begin_v1(owners.len() as u32), 1);
    assert_eq!(cluster_v1(0), INVALID);
    for (i, member) in owners.iter().enumerate().rev() {
        assert_eq!(
            member_v1(
                i as u32,
                member.group,
                u32::from(member.eligible),
                member.cpu_us
            ),
            1
        );
    }
    for &(from, to, count) in observations {
        assert_eq!(edge_v1(from, to, count), 1);
    }
    assert_eq!(plan_v1(), 1);
    assert_eq!(cluster_v1(owners.len() as u32), INVALID);
    (0..owners.len() as u32).map(|i| cluster_v1(i)).collect()
}

#[test]
fn invalid_writes_discard_incomplete_and_previous_plans() {
    assert_eq!(begin_v1(0), 0);
    assert_eq!(begin_v1(65_537), 0);
    assert_eq!(begin_v1(INVALID), 0);
    assert_eq!(cluster_v1(0), INVALID);
    assert_eq!(member_v1(0, 0, 1, 1), 0);
    assert_eq!(plan_v1(), 0);

    for (index, group, flag) in [(2, 0, 0), (0, 2, 0), (0, 0, 2), (1, 0, 1)] {
        assert_eq!(begin_v1(2), 1);
        assert_eq!(member_v1(1, 1, 1, 1), 1);
        assert_eq!(member_v1(index, group, flag, 1), 0);
        assert_eq!(member_v1(0, 0, 1, 1), 0);
        assert_eq!(plan_v1(), 0);
    }
    assert_eq!(begin_v1(2), 1);
    assert_eq!(member_v1(0, 0, 1, 1), 1);
    assert_eq!(plan_v1(), 0);
    assert_eq!(begin_v1(2), 1);
    assert_eq!(edge_v1(0, 1, 1), 0);
    assert_eq!(member_v1(1, 1, 1, 1), 0);
    for (from, to, count) in [(1, 0, 1), (0, 1, 1), (0, 0, 0)] {
        assert_eq!(begin_v1(1), 1);
        assert_eq!(member_v1(0, 0, 1, 1), 1);
        assert_eq!(edge_v1(from, to, count), 0);
        assert_eq!(plan_v1(), 0);
    }

    assert_eq!(plan(&[owner(0)], &[]), [0]);
    assert_eq!(cluster_v1(INVALID), INVALID);
    assert_eq!(cluster_v1(0), 0);
    assert_eq!(plan_v1(), 0);
    assert_eq!(cluster_v1(0), INVALID);
    assert_eq!(plan(&[owner(0)], &[]), [0]);
    assert_eq!(edge_v1(0, 0, 1), 0);
    assert_eq!(cluster_v1(0), INVALID);
}

#[test]
fn accepts_exact_input_limits_and_rejects_excess_observations() {
    assert_eq!(begin_v1(65_536), 1);
    for index in 0..65_536 {
        assert_eq!(member_v1(index, index, 1, 1), 1);
    }
    assert_eq!(edge_v1(65_535, 0, 100_000), 1);
    assert_eq!(plan_v1(), 1);
    assert_eq!(cluster_v1(65_535), 1);
    assert_eq!(cluster_v1(65_536), INVALID);

    for excess in [false, true] {
        assert_eq!(begin_v1(1), 1);
        assert_eq!(member_v1(0, 0, 1, 1), 1);
        for _ in 0..MAX_EDGES {
            assert_eq!(edge_v1(0, 0, u32::MAX), 1);
        }
        if excess {
            assert_eq!(edge_v1(0, 0, 1), 0);
        }
        assert_eq!(plan_v1(), u32::from(!excess));
    }
}

#[test]
fn counts_displaced_local_calls_in_both_directions_even_for_fixed_neighbors() {
    let owners = [owner(0), owner(1), fixed(0), fixed(1)];
    let mut edges = [(0, 1, 459_999), (2, 0, 180_000), (1, 3, 180_000)];
    assert_eq!(plan(&owners, &edges), [0; 4]);
    edges[0].2 += 1;
    assert_eq!(plan(&owners, &edges), [1, 1, 0, 0]);
    edges[1].2 = 500_000;
    assert_eq!(plan(&owners, &edges), [0; 4]);
}

#[test]
fn moving_local_neighbors_together_recovers_both_boundary_penalties() {
    let owners = [owner(0), owner(1), owner(1), fixed(1)];
    let edges = [(0, 1, 400_000), (1, 2, 300_000), (2, 3, 50_000)];
    assert_eq!(plan(&owners, &edges), [1, 1, 1, 0]);
    assert_eq!(plan(&owners, &edges[1..]), [0; 4]);
}

#[test]
fn aggregates_repeated_pairs_and_includes_weak_edges_in_the_score() {
    let owners = [owner(0), owner(1), owner(2), fixed(0), fixed(1), fixed(2)];
    let edges = [
        (0, 1, 60_000),
        (1, 0, 30_000),
        (0, 1, 30_000),
        (1, 2, 105_000),
        (0, 3, 70_000),
        (4, 1, 60_000),
        (2, 5, 60_000),
        (2, 0, 90_000),
    ];
    assert_eq!(plan(&owners, &edges[..7]), [0; 6]);
    assert_eq!(plan(&owners, &edges), [1, 1, 1, 0, 0, 0]);
    let wide = [(1, 0, u32::MAX), (0, 1, 1), (0, 0, u32::MAX)];
    assert_eq!(plan(&owners, &wide), [1, 1, 0, 0, 0, 0]);
}

#[test]
fn only_material_improvements_expand_a_strong_pair() {
    let owners = [owner(0), owner(1), owner(2)];
    let mut edges = [(0, 1, 100_000_000), (1, 2, 999_999)];
    assert_eq!(plan(&owners, &edges), [1, 1, 0]);
    edges[1].2 += 1;
    assert_eq!(plan(&owners, &edges), [1, 1, 1]);
    let mut unobserved = owners;
    for member in &mut unobserved {
        member.cpu_us = 0;
    }
    assert_eq!(plan(&unobserved, &edges), [0; 3]);
}

#[test]
fn limits_size_and_ranks_by_exposure_within_a_transfer_band() {
    let owners: Vec<_> = (0..25).map(owner).collect();
    let star: Vec<_> = (1..25).map(|to| (0, to, 300_000)).collect();
    let clusters = plan(&owners, &star);
    assert_eq!(&clusters[..24], &[1; 24]);
    assert_eq!(clusters[24], 0);

    let mut pairs: Vec<_> = (0..10).map(|i| (i * 2, i * 2 + 1, 200_000)).collect();
    let mut ranked = owners;
    ranked[18].cpu_us = u32::MAX;
    ranked[19].cpu_us = u32::MAX;
    pairs[9].2 = 199_999;
    pairs[8].2 = 400_000;
    let selected = plan(&ranked, &pairs);
    assert_eq!(&selected[16..20], &[1, 1, 2, 2]);
    assert_eq!(&selected[..12], &[3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8]);
    assert_eq!(&selected[12..16], &[0; 4]);
}

// Independent oracle over the original directed observations. Zero means
// remain in the original group, not a single shared destination.
fn net(owners: &[Owner], edges: &[Observation], placement: &[u32]) -> i64 {
    edges
        .iter()
        .map(|&(from, to, count)| {
            let a = from as usize;
            let b = to as usize;
            let local = owners[a].group == owners[b].group;
            let together = placement[a] == placement[b] && (placement[a] != 0 || local);
            (i64::from(together) - i64::from(local)) * i64::from(count)
        })
        .sum()
}

#[test]
fn arbitrary_directed_graphs_are_order_independent_and_every_move_is_profitable() {
    let mut seed = 45_u32;
    let mut next = || {
        seed = seed.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
        seed >> 8
    };
    let mut moved = 0;
    for _ in 0..100 {
        let owners: Vec<_> = (0..57)
            .map(|_| Owner {
                group: next() % 8,
                eligible: next() % 3 != 0,
                cpu_us: next() % 20,
            })
            .collect();
        let mut edges: Vec<_> = (0..240)
            .map(|_| (next() % 57, next() % 57, 1 + next() % 400_000))
            .collect();
        let selected = plan(&owners, &edges);
        edges.reverse();
        assert_eq!(plan(&owners, &edges), selected);
        let count = *selected.iter().max().unwrap();
        assert!(count <= 8);
        let mut total = 0;
        for id in 1..=count {
            let mut isolated = vec![0; owners.len()];
            let mut size = 0;
            let mut exposure = 0;
            for (index, &cluster) in selected.iter().enumerate() {
                if cluster == id {
                    assert!(owners[index].eligible);
                    isolated[index] = id;
                    exposure += owners[index].cpu_us;
                    size += 1;
                }
            }
            assert!((2..=24).contains(&size));
            assert!(exposure > 0);
            let gain = net(&owners, &edges, &isolated);
            assert!(gain >= 100_000);
            total += gain;
            moved += size;
        }
        assert!(net(&owners, &edges, &selected) >= total);
    }
    assert!(moved > 0);
}
