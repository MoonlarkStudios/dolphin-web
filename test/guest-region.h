// SPDX-License-Identifier: GPL-2.0-or-later
// Included after DolphinWeb_JitRegionStats in the staged CachedInterpreter.cpp.
// Both calls run on the CPU thread in CoreTiming::Advance, after the previous
// slice has charged total_cycles and before the next slice reads stats_on.
#pragma once

namespace guest_region {
struct Snapshot {
  bool enabled, chain_enabled;
  double installed, bytes, refused, hle_refused, dropped, live, mapped, queued, install_ms;
};

// Install counters survive stats resets. Read the live gauges directly
// because PublishRegionStats can lag by a quarter of a second.
static Snapshot snapshot() {
  const auto& s = s_region_stats;
  const auto live = std::count_if(s_regions.begin(), s_regions.end(),
                                  [](const auto& region) { return region.live; });
  return {s_regions_enabled.load(std::memory_order_relaxed),
          s_region_chain_enabled.load(std::memory_order_relaxed),
          s.regions_installed, double(s_guest_region_bytes), s.regions_refused,
          s.regions_hle_refused, s.regions_dropped, double(live), double(s_region_at.size()),
          double(s_regions_queued.load(std::memory_order_relaxed)), s.install_ms};
}

static Snapshot start;
static std::array<u32, 4> guards;
static bool diagnostic;
}  // namespace guest_region

extern "C" void DolphinGuestRegionBegin(int diagnostic) {
  guest_region::diagnostic = diagnostic != 0;
  if (diagnostic) {
    // Requesting a reset alone would leave the first measured slice out.
    DolphinWeb_JitRegionStats(0);
    ApplyRegionStatsRequest();
    // These four counters are cumulative even across a stats reset.
    guest_region::guards = s_region_guard_refusals;
  }
  guest_region::start = guest_region::snapshot();
}

extern "C" void DolphinGuestRegionFinish() {
  const auto& a = guest_region::start;
  const auto b = guest_region::snapshot();
  // A timed trial must not have enabled the miss map or sampling.
  if (s_region_stats_on != guest_region::diagnostic || s_region_stats.sample_every != 0) {
    EM_ASM({ globalThis.dolphinRegions = null; });
    return;
  }
  EM_ASM({
    globalThis.dolphinRegions = ({diagnostic:!!$0, startEnabled:!!$1, startChainEnabled:!!$2,
      startInstalled:$3, startBytes:$4, startRefused:$5, startHleRefused:$6, startDropped:$7,
      startLive:$8, startMapped:$9, startQueued:$10, startInstallMs:$11});
  }, int(guest_region::diagnostic), int(a.enabled), int(a.chain_enabled), a.installed,
     a.bytes, a.refused, a.hle_refused, a.dropped, a.live, a.mapped, a.queued, a.install_ms);
  EM_ASM({
    Object.assign(globalThis.dolphinRegions, {enabled:!!$0, chainEnabled:!!$1, installed:$2,
      bytes:$3, refused:$4, hleRefused:$5, dropped:$6, live:$7, mapped:$8, queued:$9,
      installMs:$10});
  }, int(b.enabled), int(b.chain_enabled), b.installed, b.bytes, b.refused, b.hle_refused,
     b.dropped, b.live, b.mapped, b.queued, b.install_ms);
  if (!guest_region::diagnostic) return;
  const auto& s = s_region_stats;
  const auto& chain = s_region_chain_stats;
  EM_ASM({
    Object.assign(globalThis.dolphinRegions, {totalCycles:$0, idleCycles:$1, regionCycles:$2,
      calls:$3, notEntry:$4, stops:$5, modeRefusals:$6, falseHits:$7, chainBreaks:$8,
      chained:$9, chainBudget:$10, chainMissing:$11, chainRefused:$12});
  }, s.total_cycles, s.idle_cycles, s.region_cycles, s.region_calls, s.region_not_entry,
     s.region_stops, s.mode_refusals, s.filter_false_hits, s.chain_breaks,
     chain.chained, chain.out_of_time, chain.no_region, chain.refused);
  const auto guard = [](unsigned i) {
    return double(s_region_guard_refusals[i] - guest_region::guards[i]);
  };
  EM_ASM({
    Object.assign(globalThis.dolphinRegions, {le:$0, fe0:$1, fe1:$2, lsqeOff:$3});
  }, guard(0), guard(1), guard(2), guard(3));
}
