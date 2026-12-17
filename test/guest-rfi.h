// SPDX-License-Identifier: GPL-2.0-or-later
// CPU-owned counters. The generated terminal block returns Completed even
// when its cycle charge exhausts downcount. A halting helper returns 2 first.
#pragma once
#include <cstdint>

#include "../compiler/runtime/region-status.h"

namespace guest_rfi {

struct Counters {
  std::uint64_t completed{}, slow{}, trapped{}, interpreted{};
};

static Counters counts;
static bool enabled;

static inline void begin(bool diagnostic) {
  enabled = diagnostic;
  counts = {};
}

static inline void record(int code) {
  if (enabled && code == Completed) ++counts.completed;
}

// Only a canonical region rfi can reach this system helper under this
// compiler policy. Inline completions = completed - (slow - trapped).
static inline void helper(bool halted) {
  if (!enabled) return;
  ++counts.slow;
  counts.trapped += halted;
}

static inline void interpreted() {
  if (enabled) ++counts.interpreted;
}
}  // namespace guest_rfi

#ifdef DOLPHIN_GUEST_REGION_RFI
#include <emscripten/emscripten.h>

namespace guest_rfi {
static void report(bool oracle) {
  EM_ASM({
    const rfi = ({completed:$0, slow:$1, trapped:$2, interpreted:$3});
    if ($4) globalThis.dolphinRfi = rfi;
    else globalThis.dolphinRegions.rfi = rfi;
  }, double(counts.completed), double(counts.slow), double(counts.trapped),
     double(counts.interpreted), int(oracle));
}
}  // namespace guest_rfi

// Only for the isolated test CPU, between steps.
extern "C" EMSCRIPTEN_KEEPALIVE void DolphinGuestRfiSnapshot(int reset) {
  if (reset) guest_rfi::begin(true);
  guest_rfi::report(true);
}
#endif
