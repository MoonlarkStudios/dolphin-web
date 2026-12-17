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

// InstallRegion records only fragments owned by the currently mapped
// region. This is the same target as its dispatcher's tail call at pc.
// A missing export or a full table leaves the ordinary module entry.
[[gnu::noinline]] static int resolve(u32 pc, int module) {
  const auto fragment = s_region_fragment_at.find(pc);
  return fragment == s_region_fragment_at.end() ? module : fragment->second;
}

// Called only after TryRunRegion checks the mode and verifies the code.
// The lookup slot caches a target, never permission to run it. Installs,
// drops and shutdown clear these slots. A surviving invalidation keeps
// the mapping but still requires reverification before this point.
[[gnu::always_inline]] inline int initial(PowerPC::PowerPCState& state, int module, u32 index) {
  int target = module;
  if (DolphinWebDisableMask() & DOLPHIN_WEB_ENABLE_REGION_FRAGMENT_HANDLES) {
    auto& slot = s_region_lookup[(state.pc >> 2) & (s_region_lookup.size() - 1)];
    if (slot.pc == state.pc && slot.index_plus_one == index + 1) {
      if (!slot.initial_handle) slot.initial_handle = resolve(state.pc, module);
      target = slot.initial_handle;
    }
  }
  const int code = RunVerifiedRegion(state, target, index);
  if (s_region_stats_on) {
    ++counts.initial;
    counts.fragments += target != module;
    counts.fragment_not_entry += target != module && code == 1;
  }
  return code;
}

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
      escaped:$0, resumed:$1, escapedAgain:$2, notEntry:$3,
      initial:$4, fragments:$5, fragmentNotEntry:$6, slowChains:$7
    });
  }, double(counts.escaped), double(counts.resumed),
     double(counts.escaped_again), double(counts.not_entry),
     double(counts.initial), double(counts.fragments), double(counts.fragment_not_entry),
     double(counts.slow_chains));
}
}  // namespace guest_continuation
