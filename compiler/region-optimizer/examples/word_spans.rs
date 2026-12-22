// SPDX-License-Identifier: GPL-2.0-or-later
//! Offline classification of adjacent and interleaved word transfers.
//! The host supplies one complete block at a time. No guest memory is mapped.
#![cfg_attr(target_arch = "wasm32", no_std)]

#[cfg(target_arch = "wasm32")]
mod wasm {
    use region_optimizer::WordSpan;

    #[cfg(not(test))]
    #[panic_handler]
    fn panic(_: &core::panic::PanicInfo<'_>) -> ! {
        core::arch::wasm32::unreachable()
    }

    #[link(wasm_import_module = "source")]
    unsafe extern "C" {
        fn read(words: *mut u32, count: usize);
        fn record(
            start: usize,
            length: usize,
            accesses: usize,
            loads: usize,
            adjacent: usize,
            bytes: u32,
        );
    }

    /// Report disjoint ranges with at least two accesses to one base.
    // SAFETY: This standalone module provides the only export with this name.
    #[unsafe(no_mangle)]
    pub extern "C" fn word_spans_v1(count: usize) -> i32 {
        let mut storage = [0; WordSpan::MAX_WORDS];
        if count == 0 || count > storage.len() {
            return -1;
        }
        let words = &mut storage[..count];
        // SAFETY: The synchronous import fills exactly this slice without
        // retaining its pointer or reentering the instance.
        unsafe { read(words.as_mut_ptr(), count) };

        let mut index = 0;
        let mut records = 0;
        while index < count {
            let Some(span) = WordSpan::prefix(&words[index..]) else {
                index += 1;
                continue;
            };
            if span.accesses() >= 2 {
                // SAFETY: The observer receives scalar counts only. It does
                // not access the input or reenter the instance.
                unsafe {
                    record(
                        index,
                        span.length(),
                        span.accesses(),
                        span.loads(),
                        span.adjacent(),
                        span.span(),
                    );
                }
                records += 1;
            }
            index += span.length();
        }
        records
    }
}
