// SPDX-License-Identifier: GPL-2.0-or-later
use dolphin_web_compiler::CapacityError;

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
