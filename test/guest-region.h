// SPDX-License-Identifier: GPL-2.0-or-later
// Included after DolphinWeb_JitRegionStats in the staged CachedInterpreter.cpp.
// Both calls run on the CPU thread in CoreTiming::Advance, after the previous
// slice has charged total_cycles and before the next slice reads stats_on.
#pragma once
#ifdef DOLPHIN_GUEST_REGION_FE
#include "guest-transitions.h"
#endif

#ifdef DOLPHIN_GUEST_REGION_CONTINUE
// Isolated oracle CPU only. A negative slot came through the full lookup,
// a positive slot through the cache. Refusal always returns zero.
extern "C" EMSCRIPTEN_KEEPALIVE int DolphinGuestChainForTest() {
  if (!s_region_stats_on) return 0;
  auto& state = Core::System::GetInstance().GetPPCState();
  const auto before = guest_continuation::counts.slow_chains;
  const int target = RegionChainNext(static_cast<int>(reinterpret_cast<std::uintptr_t>(&state)));
  return guest_continuation::counts.slow_chains == before ? target : -target;
}
#endif

#ifdef DOLPHIN_GUEST_REGION_UNMATCHED
namespace guest_unmatched {
static void record(int code, const PowerPC::PowerPCState& state) {
  if (!counts.observe(code)) return;
  // Observe the live map directly. FindRegionIndex would warm the cache.
  const auto it = s_region_at.find(state.pc);
  const bool mapped = it != s_region_at.end() && s_regions[it->second].live;
  const bool checked = mapped && s_regions[it->second].verified;
  // CPU predicates from RegionChainNext, independent of target and switches.
  const bool guards = state.downcount > 0 && state.msr.IR && state.msr.DR &&
      RegionGuardsHold(state) && !(state.feature_flags & FEATURE_FLAG_PERFMON) &&
      !(state.xer_so_ov & 2);
  auto& memory = Core::System::GetInstance().GetMemory();
  const auto previous = guest_region::transitions::readWord(
      memory.GetRAM(), memory.GetRamSizeReal(), state.pc - 4);
  counts.target(state.pc, mapped, checked, guards, previous);
}
}  // namespace guest_unmatched
#endif

#ifdef DOLPHIN_GUEST_REGION_RETURNS
namespace guest_returns {
static void miss(const PowerPC::PowerPCState& state) {
  auto& memory = Core::System::GetInstance().GetMemory();
  const auto word = guest_region::transitions::readWord(
      memory.GetRAM(), memory.GetRamSizeReal(), state.pc);
  if (!word || *word != 0x4c000064u) return;
  // Do not consult or prime FindRegionIndex's cache. A live mapping does
  // not establish that the post-rfi mode can dispatch to that region.
  const auto target = SRR0(state);
  const auto it = s_region_at.find(target);
  const bool mapped = it != s_region_at.end() && s_regions[it->second].live;
  counts.rfi.add(state.msr.Hex, SRR1(state), target, state.Exceptions != 0, mapped);
}
}  // namespace guest_returns
#endif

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
#ifdef DOLPHIN_GUEST_REGION_MODES
// The outer dispatch misses internal static links. Observe them without
// priming the lookup cache, changing verification state or reporting PCs.
static struct {
  u64 scans, fe, otherwise, mapped, verified, enabled, pending, partial, fp;
} modes;

static void observe(const PowerPC::PowerPCState& state, bool full, bool uses_fp) {
  ++modes.scans;
  if (!state.msr.FE0 && !state.msr.FE1) return;
  ++modes.fe;
  if (!state.msr.IR || !state.msr.DR || state.msr.LE || !HID2(state).LSQE ||
      (state.feature_flags & FEATURE_FLAG_PERFMON) != 0 || (state.xer_so_ov & 2) != 0 ||
      state.Exceptions != 0)
    return;
  ++modes.otherwise;
  const auto it = s_region_at.find(state.pc);
  if (it == s_region_at.end() || !s_regions[it->second].live) return;
  ++modes.mapped;
  modes.verified += s_regions[it->second].verified;
  modes.enabled += (state.fpscr.Hex & FPSCR_ANY_E) != 0;
  modes.pending += (state.fpscr.Hex & FPSCR_FEX) != 0;
  modes.partial += !full;
  modes.fp += full && uses_fp;
}
#endif
}  // namespace guest_region

extern "C" void DolphinGuestRegionBegin(int diagnostic) {
  guest_region::diagnostic = diagnostic != 0;
#ifdef DOLPHIN_GUEST_GPR
  guest_gpr::begin();
#endif
#ifdef DOLPHIN_GUEST_REGION_RFI
  guest_rfi::begin(guest_region::diagnostic);
#ifdef DOLPHIN_GUEST_REGION_CONTINUE
  guest_continuation::counts = {};
#endif
#endif
#ifdef DOLPHIN_GUEST_REGION_UNMATCHED
  guest_unmatched::counts.begin(guest_region::diagnostic, guest_unmatched::frames());
#endif
#ifdef DOLPHIN_GUEST_REGION_RETURNS
  guest_returns::counts = {};
#endif
#ifdef DOLPHIN_GUEST_REGION_MODES
  guest_region::modes = {};
#endif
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
#ifdef DOLPHIN_GUEST_GPR
  guest_gpr::report();
#endif
  if (!guest_region::diagnostic) return;
#ifdef DOLPHIN_GUEST_REGION_RFI
  guest_rfi::report(false);
#ifdef DOLPHIN_GUEST_REGION_CONTINUE
  guest_continuation::report();
#endif
#endif
#ifdef DOLPHIN_GUEST_REGION_UNMATCHED
  guest_unmatched::report(false);
#endif
#ifdef DOLPHIN_GUEST_REGION_RETURNS
  guest_returns::report(false);
#endif
#ifdef DOLPHIN_GUEST_REGION_FE
  guest_region::reportTransitions();
#endif
#ifdef DOLPHIN_GUEST_REGION_MODES
  const auto& m = guest_region::modes;
  EM_ASM({
    globalThis.dolphinRegions.modes = ({scans:$0, fe:$1, otherwise:$2, mapped:$3,
      verified:$4, enabled:$5, pending:$6, partial:$7, fp:$8});
  }, double(m.scans), double(m.fe), double(m.otherwise), double(m.mapped), double(m.verified),
     double(m.enabled), double(m.pending), double(m.partial), double(m.fp));
#endif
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

#if defined(DOLPHIN_GUEST_GPR) && !defined(DOLPHIN_GUEST_RETROARCH)
// The CPU-only oracle drives the same warmup reset and final snapshot.
extern "C" EMSCRIPTEN_KEEPALIVE void DolphinGuestGprForTest(int start) {
  if (start)
    DolphinGuestRegionBegin(0);
  else
    DolphinGuestRegionFinish();
}
#endif
