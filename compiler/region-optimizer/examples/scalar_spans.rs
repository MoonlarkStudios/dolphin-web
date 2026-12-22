// SPDX-License-Identifier: GPL-2.0-or-later
//! Offline observation of scalar register flow in one analyzer block.
//! The observer receives only counts. The compiler never maps guest memory.
#![cfg_attr(target_arch = "wasm32", no_std)]

#[cfg(target_arch = "wasm32")]
mod wasm {
    use region_optimizer::{ScalarPrefix, ScalarSpan};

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
            loads: usize,
            stores: usize,
            bases: u32,
            inputs: u32,
            outputs: u32,
            arithmetic_outputs: u32,
            forwarded: u32,
            products: usize,
            local_factors: usize,
            loaded_factors: usize,
            local_pairs: usize,
            fused: usize,
            local_fused: usize,
            flag_writes: usize,
            load_after_store: u32,
            read_only_length: usize,
        );
    }

    /// Classify disjoint maximal spans. Exclude runs without arithmetic.
    // SAFETY: This standalone module is the sole definition of this export.
    #[unsafe(no_mangle)]
    pub extern "C" fn scalar_spans_v3(count: usize) -> i32 {
        let mut storage = [0; ScalarSpan::MAX_WORDS];
        if count == 0 || count > storage.len() {
            return -1;
        }
        let words = &mut storage[..count];
        // SAFETY: The private synchronous observer fills exactly this slice
        // without retaining its address or reentering the instance.
        unsafe { read(words.as_mut_ptr(), count) };

        let mut start = 0;
        let mut records = 0;
        while start < count {
            let Some(span) = ScalarSpan::prefix(&words[start..]) else {
                start += 1;
                continue;
            };
            if span.length > span.loads + span.stores {
                let read_only = ScalarPrefix::before_stores(&words[start..start + span.length]);
                // SAFETY: The observer only receives counts and cannot
                // access the slice or reenter the instance.
                unsafe {
                    record(
                        start,
                        span.length,
                        span.loads,
                        span.stores,
                        span.bases.count_ones(),
                        span.inputs.count_ones(),
                        span.outputs.count_ones(),
                        span.arithmetic_outputs.count_ones(),
                        span.forwarded,
                        span.products,
                        span.local_factors,
                        span.loaded_factors,
                        span.local_pairs,
                        span.fused,
                        span.local_fused,
                        span.flag_writes,
                        u32::from(span.load_after_store),
                        read_only.map_or(0, |s| s.length),
                    );
                }
                records += 1;
            }
            start += span.length;
        }
        records
    }
}
