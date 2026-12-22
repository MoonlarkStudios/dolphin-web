// SPDX-License-Identifier: GPL-2.0-or-later
//! Diagnostic boundaries for call exits that survive a changed dispatcher.
//! Only operate on the original frame accepted by the transfer scanner.

// The scanner validated pc = npc, the positive cycle count, subtraction,
// updated budget and signed comparison. Walk back over the one variable
// length immediate. Its opcode (0x41) has the continuation bit clear.
fn charge(code: &[u8], budget: usize) -> Option<usize> {
    let before = code
        .get(..budget)?
        .strip_suffix(&[0x6b, 0x22, 58, 0x41, 0, 0x4c])?;
    let (&last, mut prefix) = before.split_last()?;
    if last >= 128 {
        return None;
    }
    while prefix.last()? >= &128 {
        prefix = prefix.split_last()?.1;
    }
    if before.len() - prefix.len() > 5 {
        return None;
    }
    Some(
        prefix
            .strip_suffix(&[0x20, 57, 0x21, 56, 0x20, 58, 0x41])?
            .len(),
    )
}

// The sole direct-call case without a redispatch marker resumes at a
// forward label. The scanner already matched the two LR assignments,
// downcount load and final branch. Step over their validated immediates.
fn skip_integer(bytes: &[u8]) -> Option<&[u8]> {
    let n = bytes.iter().take(5).position(|&b| b < 128)?;
    bytes.get(n + 1..)
}

fn forward_end(code: &[u8], resume: usize) -> Option<usize> {
    let mut tail = code.get(resume..)?;
    for local in [56, 57] {
        tail = skip_integer(tail.strip_prefix(&[0x41])?)?.strip_prefix(&[0x21, local])?;
    }
    tail = skip_integer(tail.strip_prefix(&[0x20, 0, 0x28, 2])?)?;
    tail = tail.strip_prefix(&[0x21, 58, 0x0c])?.get(1..)?;
    Some(code.len() - tail.len())
}

fn boundaries(code: &[u8], row: &mut [u32]) -> Option<()> {
    let budget = row[2] as usize;
    let start = charge(code, budget)?;
    let end = match row[3] {
        2 => (row[4] as usize).checked_add(2)?, // br $L
        1 if row[14] != 0 => (row[14] as usize).checked_add(6)?, // clear return flag, br $L
        1 => forward_end(code, row[12] as usize)?,
        _ => return None,
    };
    if start < row[0] as usize || budget >= end || code.get(end) != Some(&0x0b) {
        return None;
    }
    row[13] = start.try_into().ok()?;
    row[15] = end.try_into().ok()?;
    Some(())
}

/// Add a half-open exit range in the two reserved words of each record.
/// Keep the original ABI and the gameplay worker independent of this probe.
pub(super) fn locate(code: &[u8], records: &mut [u32]) -> Option<usize> {
    let pairs = region_lowering::transfers(code, records)?;
    for row in records.get_mut(..pairs * 2)?.chunks_exact_mut(16) {
        boundaries(code, row)?;
    }
    Some(pairs)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn variable_width_cycle_charge_and_forward_resume() {
        let mut code = vec![
            0x20, 57, 0x21, 56, 0x20, 58, 0x41, 0x82, 1, 0x6b, 0x22, 58, 0x41, 0, 0x4c,
        ];
        assert_eq!(charge(&code, code.len()), Some(0));
        code.extend_from_slice(&[0x41, 0x88, 0, 0x21, 56, 0x41, 8, 0x21, 57]);
        code.extend_from_slice(&[0x20, 0, 0x28, 2, 0xf0, 5, 0x21, 58, 0x0c, 1, 0x0b]);
        let mut row = [0; 16];
        row[2] = 15;
        row[3] = 1;
        row[12] = 15;
        for end in 0..code.len() {
            assert_eq!(boundaries(&code[..end], &mut row), None);
        }
        assert_eq!(boundaries(&code, &mut row), Some(()));
        assert_eq!(row[15] as usize, code.len() - 1);
        assert_eq!(locate(&code, &mut row), None);
    }
}
