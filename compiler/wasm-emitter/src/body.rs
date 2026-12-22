// SPDX-License-Identifier: GPL-2.0-or-later
use dolphin_web_compiler::{CapacityError, Output};

// One () -> i32 function and one fixed 64 KiB memory. Only the code
// section changes between inputs. No table, imports or start function.
const PREAMBLE: &[u8] = b"\0asm\x01\0\0\0\
    \x01\x05\x01\x60\x00\x01\x7f\
    \x03\x02\x01\x00\
    \x05\x04\x01\x01\x01\x01\
    \x07\x10\x02\x06memory\x02\x00\x03run\x00\x00";

// The two size prefixes of a Wasm code section come before the body.
// Stage that one body in borrowed scratch and publish it only on success.
pub(crate) struct Body<'a> {
    scratch: &'a mut [u8],
    written: usize,
}

impl<'a> Body<'a> {
    pub(crate) fn new(scratch: &'a mut [u8]) -> Self {
        Self {
            scratch,
            written: 0,
        }
    }

    pub(crate) fn bytes(&mut self, bytes: &[u8]) -> Result<(), CapacityError> {
        let out = self.scratch[self.written..]
            .get_mut(..bytes.len())
            .ok_or(CapacityError::Workspace)?;
        out.copy_from_slice(bytes);
        self.written += bytes.len();
        Ok(())
    }

    pub(crate) fn constant(&mut self, mut value: i32) -> Result<(), CapacityError> {
        self.bytes(&[0x41])?;
        // Signed LEB128 must preserve bit 6 of the last group, including
        // high guest addresses and the sign bit of the condition register.
        loop {
            let low = (value & 0x7f) as u8;
            value >>= 7;
            if (value == 0 && low & 0x40 == 0) || (value == -1 && low & 0x40 != 0) {
                return self.bytes(&[low]);
            }
            self.bytes(&[low | 0x80])?;
        }
    }

    pub(crate) fn len(&self) -> usize {
        self.written
    }

    pub(crate) fn memory(
        &mut self,
        opcode: u8,
        align: u8,
        offset: u32,
    ) -> Result<(), CapacityError> {
        let mut encoded = [0; 5];
        let width = write_size(offset, &mut encoded);
        self.bytes(&[opcode, align])?;
        self.bytes(&encoded[..width])
    }

    /// Load an aligned word at the stack address plus a static byte offset.
    pub(crate) fn load_word(&mut self, offset: u32) -> Result<(), CapacityError> {
        self.memory(0x28, 2, offset)
    }

    pub(crate) fn finish(self, output: &mut Output<'_>) -> Result<(), CapacityError> {
        let mut section = [0; 5];
        let mut length = [0; 5];
        let body_size = u32::try_from(self.written).map_err(|_| CapacityError::Workspace)?;
        let width = write_size(body_size, &mut length);
        let section_size = body_size
            .checked_add(1 + width as u32)
            .ok_or(CapacityError::Workspace)?;
        let section_width = write_size(section_size, &mut section);
        output.emit(PREAMBLE)?;
        output.emit(&[10])?;
        output.emit(&section[..section_width])?;
        output.emit(&[1])?;
        output.emit(&length[..width])?;
        output.emit(&self.scratch[..self.written])
    }
}

fn write_size(mut n: u32, out: &mut [u8; 5]) -> usize {
    let mut i = 0;
    while n >= 0x80 {
        out[i] = (n as u8) | 0x80;
        n >>= 7;
        i += 1;
    }
    out[i] = n as u8;
    i + 1
}

#[cfg(test)]
mod tests {
    use super::Body;

    #[test]
    fn constants_preserve_sign_and_sizes_are_unsigned() {
        let mut storage = [0; 16];
        let mut body = Body::new(&mut storage);
        for value in [-65, -64, 63, 64, i32::MIN] {
            body.constant(value).unwrap();
        }
        assert_eq!(
            storage,
            [
                0x41, 0xbf, 0x7f, 0x41, 0x40, 0x41, 0x3f, 0x41, 0xc0, 0, 0x41, 0x80, 0x80, 0x80,
                0x80, 0x78
            ]
        );
        let mut size = [0; 5];
        for (n, expected) in [
            (127, &[127][..]),
            (128, &[128, 1]),
            (u32::MAX, &[255, 255, 255, 255, 15]),
        ] {
            let len = super::write_size(n, &mut size);
            assert_eq!(&size[..len], expected);
        }
    }
}
