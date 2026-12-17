// SPDX-License-Identifier: GPL-2.0-or-later
// Included in the pinned interpreter's anonymous namespace, on the CPU thread.
#pragma once
#if !defined(DOLPHIN_GUEST_REGION_RFI) || defined(DOLPHIN_GUEST_REGION_UNMATCHED)
#error A continuation requires the guarded rfi compiler without return attribution
#endif

namespace guest_continuation {
static struct {
  u64 initial, fragments, fragment_not_entry;
  u64 escaped, resumed, escaped_again, not_entry;
  u64 slow_chains;
} counts;

static void report() {
  EM_ASM({
    globalThis.dolphinRegions.continuation = ({
      escaped:$0, resumed:$1, escapedAgain:$2, notEntry:$3,
      initial:$4, fragments:$5, fragmentNotEntry:$6, slowChains:$7
    });
  }, double(counts.escaped), double(counts.resumed),
     double(counts.escaped_again), double(counts.not_entry),
     double(counts.initial), double(counts.fragments), double(counts.fragment_not_entry),
     double(counts.slow_chains));
}
}  // namespace guest_continuation

#include "../compiler/runtime/region-continuation.h"
