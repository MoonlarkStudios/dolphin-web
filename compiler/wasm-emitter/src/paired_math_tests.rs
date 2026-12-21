// SPDX-License-Identifier: GPL-2.0-or-later
use dolphin_web_compiler::CapacityError;

use super::arithmetic;
use crate::body::Body;

fn emit(word: u32, storage: &mut [u8]) -> Result<usize, CapacityError> {
    let mut body = Body::new(storage);
    arithmetic(&mut body, word)?;
    Ok(body.len())
}

#[test]
fn both_lanes_and_aliased_operands_are_read_before_the_only_destination_write() {
    for lane in [0, 1] {
        // D = C = f31, A = f0. For madd, B also aliases D.
        let mul = (4 << 26) | (31 << 21) | (31 << 6) | (lane << 1) | 24;
        let madd = mul | (31 << 11) | 4;
        for word in [mul, madd] {
            let mut bytes = [0; 192];
            let n = emit(word, &mut bytes).unwrap();
            let code = &bytes[..n];
            assert!(code.starts_with(&[0x20, 66, 0x20, 97, 0xfd, 0x21, lane as u8, 0xfd, 0x14]));
            let (op, expected) = if word == madd {
                assert_eq!(&code[9..11], &[0x20, 97]);
                (&code[11..], 0x107)
            } else {
                (&code[9..], 0xf2)
            };
            // Decode the two-byte SIMD subopcode independently. Using 0x87
            // instead of 0x107 here would silently emit a unary conversion.
            assert_eq!(op[0], 0xfd);
            assert_ne!(op[1] & 0x80, 0);
            assert_eq!(u16::from(op[1] & 127) | (u16::from(op[2]) << 7), expected);
            let range = [0xfd, 0xc3, 1, 0x45, 0x0d, 0];
            assert!(code.windows(range.len()).any(|w| w == range));
            if word == madd {
                let start = code
                    .windows(4)
                    .position(|w| w == [0xfd, 0x53, 4, 0x40])
                    .unwrap();
                let residual = &code[start + 4..n - 8];
                assert_eq!(&residual[..9], &code[..9]); // same A and C lane
                assert_eq!(
                    &residual[9..],
                    &[
                        0x20, 97, 0x20, 59, 0xfd, 0xf1, 1, 0x22, 62, // a' = B - raw
                        0xfd, 0x87, 2, // delta A = fma(A, C, a')
                        0x20, 97, 0x20, 59, 0x20, 62, 0xfd, 0xf0, 1, // B, raw + a'
                        0xfd, 0xf1, 1, 0xfd, 0xf0, 1, // subtract, add delta A
                        0x42, 0, 0xfd, 0x12, 0xfd, 0x48, // != 0
                        0x20, 61, 0xfd, 0x4e, 0xfd, 0x53, 0x0d, 1, 0x0b, // mask, br_if helper
                    ]
                );
            }
            assert!(code.ends_with(&[0x20, 59, 0xfd, 0x5e, 0xfd, 0x5f, 0x21, 97]));
        }
    }
}

#[test]
fn only_fused_sums_test_for_midpoints() {
    let mut bytes = [0; 192];
    for (op, fused) in [(24, false), (28, true)] {
        // D = f1, A = f2, C = f3, B = f0.
        let word = (4 << 26) | (1 << 21) | (2 << 16) | (3 << 6) | op;
        let n = emit(word, &mut bytes).unwrap();
        let code = &bytes[..n];
        assert_eq!(&code[..4], &[0x20, 68, 0x20, 69]);
        assert_eq!(&code[n - 2..], &[0x21, 67]);
        for bits in [0x3810_0000_0000_0000_u64, 0x47ef_ffff_f000_0000] {
            assert!(code.windows(8).any(|w| w == bits.to_le_bytes()));
        }
        let tie = [
            0x20, 59, 0x41, 0xff, 0xff, 0xff, 0xff, 1, 0xad, 0xfd, 0x12, 0xfd, 0x4e, 0x41, 0x80,
            0x80, 0x80, 0x80, 1, 0xad, 0xfd, 0x12, 0xfd, 0xd6, 1, 0x22, 61, 0xfd, 0x53, 4, 0x40,
        ];
        assert_eq!(code.windows(tie.len()).any(|w| w == tie), fused);
        for limit in 0..n {
            assert_eq!(
                emit(word, &mut bytes[..limit]),
                Err(CapacityError::Workspace)
            );
        }
        assert_eq!(emit(word, &mut bytes[..n]), Ok(n));
    }
}

#[test]
fn residual_distinguishes_exact_ties_from_both_rounding_directions() {
    // A * 1.5 is exactly on a midpoint. Adding a tiny single to either
    // side gives the very same f64. The rounded f32 must change when
    // the true sum lies on the opposite side from the even neighbor.
    let tiny = 1.0 / (1_u64 << 60) as f64;
    for (a, b, correction) in [(1, -tiny, -1), (3, tiny, 1)] {
        let a = f64::from(f32::from_bits(1_f32.to_bits() + a));
        let product = a * 1.5;
        assert_eq!(product.to_bits() & 0x1fff_ffff, 0x1000_0000);
        for addend in [0.0, b] {
            let raw = product + addend;
            assert_eq!(raw, product);
            let a_prime = addend - raw;
            let b_prime = raw + a_prime;
            let residual = (product + a_prime) + (addend - b_prime);
            assert_eq!(residual, addend);
            if residual != 0.0 {
                let corrected = if residual < 0.0 {
                    raw.next_down()
                } else {
                    raw.next_up()
                };
                assert_eq!(
                    (corrected as f32).to_bits(),
                    (raw as f32).to_bits().wrapping_add_signed(correction)
                );
            }
        }
    }
}
