// SPDX-License-Identifier: GPL-2.0-or-later
use crate::decode::instructions;
use crate::lower_guards;

const HEAD: &[u8] = &[1, 3, 0x7f, 0x41, 1];
const ALIGN: &[u8] = &[0x20, 1, 0x41, 3, 0x71, 0x45, 0x71];
const OFFSET: &[u8] = &[
    0x20, 1, 0x41, 0x80, 0x80, 0x80, 0x80, 0x78, 0x73, 0x41, 0xff, 0xff, 0xff, 0xff, 0x7b, 0x71,
];
const WORD: &[u8] = &[0x41, 0xfc, 0xff, 0xff, 0x0b, 0x4d, 0x71];
const HIGH: &[u8] = &[
    0x20, 1, 0x41, 0x80, 0x80, 0x80, 0x80, 0x78, 0x71, 0x41, 0, 0x47, 0x71,
];
const END: &[u8] = &[0x0b];

// Evaluate only the emitted predicate, independent of guest memory.
fn evaluate(code: &[u8], ea: u32) -> u32 {
    let mut stack = [0u32; 4];
    let mut n = 0;
    for op in instructions(code).unwrap() {
        let op = op.unwrap();
        match op.opcode {
            0x20 | 0x41 => {
                stack[n] = if op.opcode == 0x20 {
                    assert_eq!(op.argument, 1);
                    ea
                } else {
                    op.argument
                };
                n += 1;
            }
            0x45 => stack[n - 1] = u32::from(stack[n - 1] == 0),
            0x0b => assert_eq!(n, 1),
            opcode => {
                n -= 1;
                let (x, y) = (stack[n - 1], stack[n]);
                stack[n - 1] = match opcode {
                    0x47 => u32::from(x != y),
                    0x4c => u32::from((x as i32) <= (y as i32)),
                    0x4d => u32::from(x <= y),
                    0x71 => x & y,
                    0x73 => x ^ y,
                    0x78 => x.rotate_right(y),
                    _ => panic!("unexpected guard opcode {opcode:#x}"),
                };
            }
        }
    }
    stack[0]
}

#[test]
fn both_views_require_the_complete_access_in_ram_and_only_scalar_forms_need_alignment() {
    for (align, high) in [(&[][..], &[][..]), (ALIGN, &[][..]), (ALIGN, HIGH)] {
        for (limit, tail) in [
            (0, &[0x41, 0, 0x4d, 0x71][..]),
            (0x017f_fffc, WORD),
            (0x017f_fff8, &[0x41, 0xf8, 0xff, 0xff, 0x8b, 0, 0x4d, 0x71]),
            (0x3fff_ffff, &[0x41, 0xff, 0xff, 0xff, 0xff, 3, 0x4d, 0x71]),
        ] {
            let original = [HEAD, align, OFFSET, tail, high, END].concat();
            let mut code = original.clone();
            let summary = lower_guards(&mut code, &mut [], &mut [0; 8]).unwrap();
            assert_eq!(summary.guards, 1);
            assert_eq!(summary.probe_offset, HEAD.len());
            code.truncate(summary.output_bytes);
            assert!(code.len() < original.len());
            assert!(!code.ends_with(&[HIGH, END].concat()));
            for view in [0u32, 0x4000_0000, 0x8000_0000, 0xc000_0000] {
                for base in [view, view + limit] {
                    for delta in -4..=4 {
                        let ea = base.wrapping_add_signed(delta);
                        assert_eq!(evaluate(&original, ea), evaluate(&code, ea), "EA {ea:#x}");
                    }
                }
            }
        }
    }
}

#[test]
fn nested_guards_keep_duplicate_hints_and_heap_relocations() {
    let outer = [HEAD, ALIGN, OFFSET, WORD, HIGH].concat();
    let inner = [&[4, 0x40, 0x41, 1][..], OFFSET, WORD].concat();
    let suffix = &[
        4, 0x40, 0x41, 0x80, 0x80, 0x80, 0x80, 0, 0x1a, 0x0b, 0x0b, 0x0b,
    ];
    let mut code = [outer.as_slice(), inner.as_slice(), suffix].concat();
    let first = outer.len() as u32;
    let second = first + inner.len() as u32;
    let mut sites = [first, first, second, second + 3];
    let summary = lower_guards(&mut code, &mut sites, &mut [0; 16]).unwrap();
    assert_eq!(summary.guards, 2);
    assert_eq!(sites[0], sites[1]);
    assert_eq!(code[sites[0] as usize], 4);
    assert_eq!(sites[3], sites[2] + 3);
    assert_eq!(&code[sites[2] as usize..summary.output_bytes], suffix);
    assert!(
        instructions(&code[..summary.output_bytes])
            .unwrap()
            .all(|op| op.is_ok())
    );
}

#[test]
fn relocated_operands_and_unknown_or_stateful_shapes_refuse_without_mutation() {
    let mut code = [HEAD, ALIGN, OFFSET, WORD, HIGH, END].concat();
    let original = code.clone();
    for i in HEAD.len()..code.len() - 1 {
        let mut sites = [i as u32; 2];
        assert_eq!(lower_guards(&mut code, &mut sites, &mut [0; 8]), None);
        assert_eq!(code, original);
        assert_eq!(sites, [i as u32; 2]);
    }
    for mut code in [
        [HEAD, OFFSET, &[0x22, 3], WORD, END].concat(),
        [HEAD, OFFSET, &[0x02, 0x40, 0x0b], WORD, END].concat(),
        [HEAD, OFFSET, &[0x41, 0x7f, 0x4d, 0x71], END].concat(),
        [
            HEAD,
            OFFSET,
            &[0x41, 0x80, 0x80, 0x80, 0x80, 8, 0x4d, 0x71],
            END,
        ]
        .concat(),
        [HEAD, OFFSET, WORD, &[0xff], END].concat(),
        [HEAD, OFFSET, WORD].concat(),
    ] {
        let original = code.clone();
        assert_eq!(lower_guards(&mut code, &mut [], &mut [0; 8]), None);
        assert_eq!(code, original);
    }
}

#[test]
fn exceeding_patch_capacity_retains_the_entire_fragment() {
    let guard = [OFFSET, WORD].concat();
    for count in [super::MAX_GUARDS, super::MAX_GUARDS + 1] {
        let original = [HEAD, &guard.repeat(count), END].concat();
        let mut code = original.clone();
        let result = lower_guards(&mut code, &mut [], &mut [0; 2048]);
        if count == super::MAX_GUARDS {
            assert_eq!(result.unwrap().guards as usize, count);
        } else {
            assert_eq!(result, None);
            assert_eq!(code, original);
        }
    }
}

#[test]
fn only_the_matching_cached_update_consumes_an_alignment_predicate() {
    const BASE: &[u8] = &[1, 58, 0x7f, 0x20, 11];
    const EA: &[u8] = &[0x6a, 0x21, 1, 0x41, 1];
    const ACCESS: &[u8] = &[
        4, 0x40, 1, 5, 4, 0x40, 1, 5, 0x10, 0, 0x20, 0, 0x28, 2, 16, 0x21, 58, 4, 0x40, 0x41, 2,
        0x0f, 0x0b, 0x0b, 0x0b,
    ];
    const STORE: &[u8] = &[0x20, 0, 0x20, 1, 0x21, 11, 0x1a];
    const GUARDED: &[u8] = &[4, 0x40, 0x20, 1, 0x21, 11, 0x0b];
    for index in [[0x41, 0x7c], [0x20, 12], [0x20, 11]] {
        let prefix = [BASE, &index, EA, ALIGN, OFFSET, WORD].concat();
        let original = [prefix.as_slice(), ACCESS, STORE, END].concat();
        let mut code = original.clone();
        let hint = prefix.len() as u32;
        let mut sites = [hint, hint + 9];
        let summary = lower_guards(&mut code, &mut sites, &mut [0; 16]).unwrap();
        let body = &code[..summary.output_bytes];
        assert_eq!(&body[summary.probe_offset..][..6], super::ALIGNMENT);
        assert!(body.ends_with(&[ACCESS, GUARDED, END].concat()));
        assert_eq!(sites, [hint - 1, hint + 8]);
        assert!(instructions(body).unwrap().all(|op| op.is_ok()));

        for at in [3, 11, hint + ACCESS.len() as u32 + 6] {
            let mut code = original.clone();
            let mut relocated = [at, hint + 9];
            relocated.sort_unstable();
            assert!(lower_guards(&mut code, &mut relocated, &mut [0; 16]).is_none());
            assert_eq!(code, original);
        }
        // A following store to a different GPR is not this access's RA.
        let mut different = original.clone();
        let at = different.len() - 3;
        different[at] = 12;
        let mut code = different.clone();
        let summary = lower_guards(&mut code, &mut [hint + 9], &mut [0; 16]).unwrap();
        assert!(code[..summary.output_bytes].ends_with(&different[prefix.len()..]));
    }
}
