// SPDX-License-Identifier: GPL-2.0-or-later
// Included in the pinned interpreter's anonymous namespace, on the CPU thread.
#pragma once
#if !defined(DOLPHIN_GUEST_REGION_RFI) || defined(DOLPHIN_GUEST_REGION_UNMATCHED)
#error A continuation requires the guarded rfi compiler without return attribution
#endif

namespace guest_continuation {
static struct {
  u64 escaped, resumed, escaped_again, not_entry;
} counts;

// Only an outer status 3 reaches here. Call RunVerifiedRegion directly,
// never TryRunRegion, so a second escape cannot recurse. Normal dispatch
// owns the next step after any refusal, including a lazy-FPU entry miss.
[[gnu::always_inline]] inline void resume(PowerPC::PowerPCState& state, const CPU::State* cpu) {
  if (s_region_stats_on) ++counts.escaped;
  if (!cpu || *cpu != CPU::State::Running || state.downcount <= 0 ||
      state.Exceptions || state.pagetable_update_pending || s_ppc_block_profile_enabled ||
      DolphinWebHelperDisabled(DOLPHIN_WEB_DISABLE_BLOCK_REDISPATCH))
    return;

  // Use the actual guest PC. The ordinary helper checks mode, live code,
  // chaining switches and epoch, and selects the fragment when enabled.
  const int handle = RegionChainNext(static_cast<int>(reinterpret_cast<std::uintptr_t>(&state)));
  if (!handle) return;
  // Memory estimates are charged only inside region accounting. Do not
  // repeat the chain lookup when either counter is disabled.
  const u32 index = s_region_stats_on && s_mem_stats_on ? FindRegionIndex(state.pc) : NO_REGION;
  const int code = RunVerifiedRegion(state, handle, index);
  if (s_region_stats_on) {
    ++counts.resumed;
    counts.escaped_again += code == 3;
    counts.not_entry += code == 1;
  }
}

static void report() {
  EM_ASM({
    globalThis.dolphinRegions.continuation = ({
      escaped:$0, resumed:$1, escapedAgain:$2, notEntry:$3
    });
  }, double(counts.escaped), double(counts.resumed),
     double(counts.escaped_again), double(counts.not_entry));
}
}  // namespace guest_continuation
