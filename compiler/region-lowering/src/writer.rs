// SPDX-License-Identifier: GPL-2.0-or-later
//! Bounded output for passes that insert and remove instructions.

/// Match the worker's largest relocation buffer. Nonmonotone edits
/// stage their new offsets until the whole fragment has been verified.
pub(crate) const MAX_SITES: usize = 16_384;

pub(crate) struct Writer<'a> {
    bytes: &'a mut [u8],
    length: usize,
}

impl<'a> Writer<'a> {
    pub(crate) fn new(bytes: &'a mut [u8]) -> Self {
        Self { bytes, length: 0 }
    }

    pub(crate) fn len(&self) -> usize {
        self.length
    }

    pub(crate) fn push(&mut self, bytes: &[u8]) -> Option<()> {
        let end = self.length.checked_add(bytes.len())?;
        self.bytes.get_mut(self.length..end)?.copy_from_slice(bytes);
        self.length = end;
        Some(())
    }

    /// Signed LEB128 preserves the high bit of guest addresses.
    pub(crate) fn i32_const(&mut self, mut value: i32) -> Option<()> {
        self.push(&[0x41])?;
        while !(-64..=63).contains(&value) {
            self.push(&[value as u8 | 0x80])?;
            value >>= 7;
        }
        self.push(&[value as u8 & 0x7f])
    }

    /// Append a variable-length sequence written by an existing encoder.
    pub(crate) fn extend(&mut self, write: impl FnOnce(&mut [u8]) -> Option<usize>) -> Option<()> {
        let remaining = &mut self.bytes[self.length..];
        let used = write(remaining)?;
        if used > remaining.len() {
            return None;
        }
        self.length += used;
        Some(())
    }

    pub(crate) fn finish(self) -> &'a mut [u8] {
        &mut self.bytes[..self.length]
    }
}
