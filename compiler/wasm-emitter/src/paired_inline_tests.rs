// SPDX-License-Identifier: GPL-2.0-or-later
use region_optimizer::PairedPath;

use super::{PairedInlineSite, emit_paired_inline};
use crate::word_state::PAD;

const WORDS: &[u32] = &[0xe023_0000, 0x1021_0058, 0xf024_0000, 0x4e80_0020];
const SITE: PairedInlineSite = PairedInlineSite {
    target: 0x8000_0200,
    continuation: 0x8000_0100,
    depth: 2,
    label: 0,
    forwarded_gprs: 0,
};

#[test]
fn one_charge_targets_the_outer_budget_exit_before_the_continuation() {
    let path = PairedPath::plan(WORDS).unwrap();
    let mut storage = [0xa5; 4096];
    let mut calls = [0];
    for (depth, label) in [(2, 0), (64, 62)] {
        let site = PairedInlineSite {
            depth,
            label,
            ..SITE
        };
        let code = emit_paired_inline(&path, site, &mut storage, &mut calls).unwrap();
        let fp = calls[0] as usize;
        assert!(code.heap < fp && fp + 5 < code.cold);
        assert_eq!(storage[code.heap - 1], 0x41);
        assert_eq!(storage[fp - 1], 0x10);
        for at in [code.heap, fp] {
            assert_eq!(&storage[at..at + 5], PAD);
        }
        assert_eq!(code.fallback, code.length);
        assert_eq!(code.hot, code.cold + 1);
        assert_eq!(&storage[code.cold..=code.hot], &[5, 11]);
        let tail = [
            0x22,
            56,
            0x21,
            57,
            0x20,
            58,
            0x41,
            4,
            0x6b,
            0x22,
            58,
            0x41,
            0,
            0x4c,
            0x0d,
            depth as u8 + 2,
            0x20,
            0,
            0x20,
            56,
            0x36,
            2,
            0,
            0x20,
            0,
            0x20,
            57,
            0x36,
            2,
            4,
            0x20,
            0,
            0x20,
            58,
            0x36,
            2,
            0xf0,
            5,
            0x0c,
            label as u8 + 1,
            0x0b,
        ];
        assert!(storage[code.hot..code.length].ends_with(&tail));
        let halt = [0x41, 2, 0x0f, 0x0b];
        assert!(
            storage[fp..code.cold]
                .windows(halt.len())
                .any(|w| w == halt)
        );
        assert_eq!(storage[code.length], 0xa5);
    }
}

#[test]
fn reuse_applies_to_checked_roots_and_dirty_register_initialization() {
    // stwu r1,-8(r1) uses the original r1 for both address and value.
    let path = PairedPath::plan(&[0x9421_fff8, 0xe023_0000, 0xf024_0000, 0x4e80_0020]).unwrap();
    let inputs = PairedInlineSite::inputs(&path);
    assert_eq!(inputs, 0b1_1010);
    let mut storage = [0; 4096];
    for forwarded_gprs in [0, inputs] {
        let site = PairedInlineSite {
            forwarded_gprs,
            ..SITE
        };
        let code = emit_paired_inline(&path, site, &mut storage, &mut []).unwrap();
        for r in [1, 3, 4] {
            let read = [0x20, 0, 0x28, 2, 20 + 4 * r];
            let prefix = &storage[..code.heap];
            assert_eq!(
                prefix.windows(read.len()).any(|w| w == read),
                forwarded_gprs == 0
            );
            assert_eq!(
                prefix.windows(2).any(|w| w == [0x20, 8 + r]),
                forwarded_gprs != 0
            );
        }
        let init = [0x20, 0, 0x28, 2, 24, 0x21, 9];
        assert_eq!(
            storage[code.heap..code.hot]
                .windows(init.len())
                .any(|w| w == init),
            forwarded_gprs == 0
        );
    }
}

#[test]
fn refuses_unverified_inputs_and_short_outputs() {
    let path = PairedPath::plan(WORDS).unwrap();
    let mut storage = [0; 4096];
    for site in [
        PairedInlineSite { depth: 1, ..SITE },
        PairedInlineSite { depth: 65, ..SITE },
        PairedInlineSite { label: 1, ..SITE },
        PairedInlineSite { target: 2, ..SITE },
        PairedInlineSite {
            target: 0xffff_fff0,
            ..SITE
        },
        PairedInlineSite {
            continuation: SITE.target + 4,
            ..SITE
        },
        PairedInlineSite {
            continuation: 3,
            ..SITE
        },
        PairedInlineSite {
            forwarded_gprs: 1,
            ..SITE
        },
    ] {
        assert!(emit_paired_inline(&path, site, &mut storage, &mut [0]).is_none());
    }
    assert!(emit_paired_inline(&path, SITE, &mut storage, &mut []).is_none());
    assert!(emit_paired_inline(&path, SITE, &mut storage, &mut [0; 2]).is_none());
    let n = emit_paired_inline(&path, SITE, &mut storage, &mut [0])
        .unwrap()
        .length;
    assert!(emit_paired_inline(&path, SITE, &mut storage[..n - 1], &mut [0]).is_none());
    assert!(emit_paired_inline(&path, SITE, &mut storage[..n], &mut [0]).is_some());
}
