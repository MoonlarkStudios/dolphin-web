// SPDX-License-Identifier: GPL-2.0-or-later
// Included only in staged copies of the pinned core. The restore callback,
// VI end and serial controller queries all execute on the guest CPU thread.
#pragma once
#include <atomic>
#include "Core/Config/MainSettings.h"
#include "Core/WasmHeadroom.h"
#include "VideoCommon/VideoEvents.h"
#include "guest-replay.h"
#include "guest-trace.h"
#include "guest-emission.h"
#ifdef DOLPHIN_GUEST_JOIN
#include "join/session.h"
extern "C" void DolphinGuestJoinCompile();
#endif
#ifdef DOLPHIN_GUEST_CENSUS
#include "guest-census.h"
#endif
#include "guest-controls.h"
#ifdef DOLPHIN_BROWSER_CLOCK
#include "guest-pictures.h"
#include "guest-sync-probe.h"
#endif
#ifdef DOLPHIN_GUEST_TRANSITIONS
#include "guest-dispatch.h"
#endif

extern "C" {
u32 GetPpcWasmBlockRunCount();
u32 SetCachedInterpreterDisableMask(u32);
u32 GetCachedInterpreterDisableMask();
int DolphinWeb_SetFusedMadd(int);
int DolphinWeb_FusedMadd();
void DolphinWeb_SetJitTimeStatsEnabled(int);
void DolphinWeb_JitTimeStats(u32*);
void DolphinWeb_SetDiscReadStatsEnabled(int);
void DolphinWeb_DiscReadStats(u32*);
}

#if defined(DOLPHIN_GUEST_VARIANT)
// Require the staged interpreter itself to attest to this variant.
extern "C" int DolphinGuestVariant();
#endif

namespace guest_profile {
using guest_replay::warmup;
using guest_replay::period;
using guest_replay::periods;
struct Sample {
  double wall, ticks, sleep, gpuWait, gpuWaits;
  unsigned new_presents;
  u32 blocks, compiles;
  double compile, discWait;
  guest_emission::Counts emitted;
#ifdef DOLPHIN_GUEST_TRANSITIONS
  guest_dispatch::Counts transitions;
#endif
};
struct Replay : guest_replay::Sequence {
  bool active = false;
  std::array<Sample, periods + 1> samples{};
  // Wall time and two counters owned by the CPU thread, including the
  // warmup boundary. Keep adjacent samples together until after capture.
  std::array<double, 3 * (periods * period + 1)> timeline{};
};
static Replay replay;
static std::atomic<unsigned> new_presents{0};
static bool trace = false;
#ifdef DOLPHIN_GUEST_REGIONS
extern "C" void DolphinGuestRegionBegin(int diagnostic);
extern "C" void DolphinGuestRegionFinish();
static int region_diagnostic;
#endif
#ifdef DOLPHIN_GUEST_JOIN
// Boot reads the host worker's globals. The CPU owns its own TLS session.
static guest_join::Policy join_policy = guest_join::Policy::Execute;
#endif
static void end_field();

// Control runs change a single feature or restore the original linked
// defaults before the first block compiles. Only the test build has this.
static void boot() {
#ifdef DOLPHIN_GUEST_REGIONS
  region_diagnostic = EM_ASM_INT({ return globalThis.dolphinRegionDiagnostic === true ? 1 : 0; });
#endif
#ifdef DOLPHIN_GUEST_JOIN
  join_policy = static_cast<guest_join::Policy>(
      EM_ASM_INT({ return globalThis.dolphinJoinPolicy | 0; }));
#endif
  trace = EM_ASM_INT({ return globalThis.dolphinGuestTrace === true ? 1 : 0; });
#ifdef DOLPHIN_BROWSER_CLOCK
  guest_trace::trace_turns = trace;
  guest_pictures::boot();
  guest_sync::boot();
  guest_trace::recovery = EM_ASM_INT({ return globalThis.dolphinRecovery === true ? 1 : 0; });
#endif
  const int control = EM_ASM_INT({ return globalThis.dolphinGuestControl | 0; });
  guest_controls::selected = control;
  if (control & 1) SetCachedInterpreterDisableMask(0);
  if (control & 2) DolphinWeb_SetFusedMadd(0);
  if (control & guest_controls::x64_locals)
    SetCachedInterpreterDisableMask(GetCachedInterpreterDisableMask() | (1u << 28));
  static auto hook = Core::System::GetInstance().GetVideoEvents().vi_end_field_event.Register(end_field);
  // VI and controller clocks can keep advancing when the GPU is stalled.
  static auto video = Core::System::GetInstance().GetVideoEvents().after_present_event.Register(
      [](const PresentInfo& info) {
        if (info.reason != PresentInfo::PresentReason::VideoInterfaceDuplicate)
          new_presents.fetch_add(1, std::memory_order_relaxed);
      });
}

static void restore() {
#ifdef DOLPHIN_GUEST_JOIN
  guest_join::session.restore();
#endif
  replay = {};
#ifdef DOLPHIN_GUEST_CENSUS
  guest_census::table.restore();
#endif
#ifdef DOLPHIN_BROWSER_CLOCK
  guest_pictures::restore();
  guest_sync::restore();
#endif
  replay.active = true;
  DolphinWeb_SetJitTimeStatsEnabled(1);
  DolphinWeb_SetDiscReadStatsEnabled(1);
  DolphinWeb::Headroom::g_request.store(1);
}

static void apply(int port, PadPoll& poll) {
  if (!replay.active) return;
  poll = {};
  poll.connected = port == 0;
  if (port) return;
  const auto pad = replay.poll();
  poll.input.stick_x = pad.x;
  if (pad.a) {
    poll.input.mask = INPUT_A;
    poll.input.analog_a = 255;
  }
}

static Sample snapshot(double now) {
  u32 jit[4], dvd[10];
  DolphinWeb_JitTimeStats(jit);
  DolphinWeb_DiscReadStats(dvd);
  const auto& h = DolphinWeb::Headroom::g_stats;
  // Read only the CPU-owned fields. GPU-owned doubles can tear.
  return {now, double(Core::System::GetInstance().GetCoreTiming().GetTicks()),
          h.cpu_sleep_us, h.flush_gpu_wait_us, h.flush_gpu_waits,
          new_presents.load(std::memory_order_relaxed),
          GetPpcWasmBlockRunCount(), jit[0], jit[1] + jit[2] * 4294967296.,
          dvd[7] + dvd[8] * 4294967296., guest_emission::counts
#ifdef DOLPHIN_GUEST_TRANSITIONS
          , guest_dispatch::counts
#endif
  };
}

static void end_field() {
  if (replay.active) {
    ++replay.field;
#ifdef DOLPHIN_GUEST_JOIN
    // Leave one second of game time for the new modules to warm up.
    if (replay.field == warmup - 60) DolphinGuestJoinCompile();
    if (replay.field == warmup) guest_join::session.begin_measurement(join_policy);
#endif
#ifdef DOLPHIN_BROWSER_CLOCK
    // Apply the policy throughout warmup, then count measured fields only.
    if (replay.field == warmup) guest_sync::restore();
    else guest_sync::end_field();
#endif
  }
  if (!replay.active || replay.field < warmup) {
    guest_trace::did_stop = false;
    return;
  }
#ifdef DOLPHIN_GUEST_CENSUS
  if (replay.field == warmup) guest_census::table.begin();
#endif
#ifdef DOLPHIN_GUEST_REGIONS
  if (replay.field == warmup) DolphinGuestRegionBegin(region_diagnostic);
#endif
  const double now = emscripten_get_now();
  const unsigned index = replay.field - warmup;
  if (trace) guest_trace::field(index, periods * period);
  const auto& h = DolphinWeb::Headroom::g_stats;
  replay.timeline[3 * index] = now;
  replay.timeline[3 * index + 1] = h.cpu_sleep_us;
  replay.timeline[3 * index + 2] = h.flush_gpu_wait_us;
#ifdef DOLPHIN_BROWSER_CLOCK
  guest_pictures::boundary(index);
#endif
  if (index % period) return;
  replay.samples[index / period] = snapshot(now);
  if (index != periods * period) return;
  replay.active = false;
#ifdef DOLPHIN_GUEST_REGIONS
  DolphinGuestRegionFinish();
#endif
  // No IPC or logging inside the window. No addresses, IDs or game data.
  EM_ASM({ globalThis.dolphinSamples = []; });
  for (auto& s : replay.samples) {
    EM_ASM({
      globalThis.dolphinSamples.push({wall:$0, ticks:$1, sleep:$2, gpuWait:$3,
        gpuWaits:$4, blocks:$5 >>> 0, compiles:$6 >>> 0, compile:$7, discWait:$8, newPresents:$9});
    }, s.wall, s.ticks, s.sleep, s.gpuWait, s.gpuWaits, s.blocks, s.compiles, s.compile, s.discWait, s.new_presents);
#ifdef DOLPHIN_GUEST_PROFILE
    const auto& e = s.emitted;
    EM_ASM({
      globalThis.dolphinSamples.at(-1).emitted = ({modules:$0, ops:$1, bytes:$2, body:$3, gprs:$4});
    }, double(e.modules), double(e.ops), double(e.bytes), double(e.body), double(e.gprs));
#ifdef DOLPHIN_GUEST_TRANSITIONS
    const auto& t = s.transitions;
    EM_ASM({
      globalThis.dolphinSamples.at(-1).transitions = ({entries:$0, linked:$1, fallback:$2, misses:$3, pairs:$4});
    }, double(t.entries), double(t.linked), double(t.fallback), double(t.misses), double(t.pairs));
#endif
#endif
  }
#if defined(DOLPHIN_GUEST_TRANSITIONS)
  static_assert(!DOLPHIN_WEB_DIRECT_WASM_BLOCK_DISPATCH);
  constexpr int dispatch = 2;
#elif defined(DOLPHIN_GUEST_VARIANT)
  const int dispatch = DolphinGuestVariant();
#elif defined(DOLPHIN_GUEST_PROFILE) && DOLPHIN_WEB_DIRECT_WASM_BLOCK_DISPATCH
  constexpr int dispatch = 1;
#else
  constexpr int dispatch = 0;
#endif
#ifdef DOLPHIN_BROWSER_CLOCK
  const int recovery = int(guest_trace::recovery);
#ifdef DOLPHIN_GUEST_CENSUS
  const auto c = guest_census::table.summarize();
  const auto pairs = guest_census::table.links();
  // The pinned EM_ASM bridge only binds $0 through $15.
  EM_ASM({
    globalThis.dolphinCensus = ({entries:$0, ops:$1, locals:$2, present:$3, loaded:$4,
      skipped:$5, shortBlocks:$6, hottest:$7, active:$8, errors:$9});
  }, double(c.entries), double(c.ops), double(c.locals), double(c.present), double(c.loaded),
     double(c.skipped), double(c.short_blocks), double(c.hottest), c.active, c.errors);
  EM_ASM({
    globalThis.dolphinCensus.pairs = ({linked:$0, self:$1, returns:$2, noCalls:$3,
      simple:$4, selfNoCalls:$5, trained:$6, untracked:$7, predicted:$8,
      disjoint:$9, disjointNoCalls:$10, disjointSimple:$11});
  }, double(pairs.linked), double(pairs.self), double(pairs.returns), double(pairs.noCalls),
     double(pairs.simple), double(pairs.selfNoCalls), pairs.trained, double(pairs.untracked),
     double(pairs.predicted), double(pairs.disjoint),
     double(pairs.disjointNoCalls), double(pairs.disjointSimple));
  const auto paths = guest_census::table.coverage();
  EM_ASM({
    globalThis.dolphinCensus.paths = ({linked:$0, memory:$1, other:$2, fma:$3, stateful:$4,
      mode:$5, pending:$6, cold:$7, admitted:$8, emittedMemory:$9, emittedStateful:$10});
  }, double(paths.linked), double(paths.memory), double(paths.other), double(paths.fma),
     double(paths.stateful), double(paths.mode), double(paths.pending), double(paths.cold),
     double(paths.admitted), double(paths.emittedMemory), double(paths.emittedStateful));
  EM_ASM({
    Object.assign(globalThis.dolphinCensus.paths, {hit:$0, any8:$1, two:$2, four:$3, eight:$4,
      starts:$5, reach4:$6, reach8:$7, loads:$8, adjacent:$9, forwarded:$10, retained:$11});
  }, double(paths.hit), double(paths.any8), double(paths.two), double(paths.four),
     double(paths.eight), double(paths.starts), double(paths.reach4), double(paths.reach8),
     double(paths.loads), double(paths.adjacent), double(paths.forwarded), double(paths.retained));
  EM_ASM({
    Object.assign(globalThis.dolphinCensus.paths, {trainedWide:$0, wideHit:$1, wide4:$2,
      wide8:$3, any4:$4});
  }, pairs.trainedWide, double(paths.wideHit), double(paths.wide4), double(paths.wide8),
     double(paths.any4));
  const auto fallthrough = guest_census::table.branches();
  EM_ASM({
    globalThis.dolphinCensus.fallthrough = ({complete:$0, branches:$1, control:$2, memory:$3,
      fp:$4, other:$5, eligible:$6, taken:$7, fall:$8, budget:$9, stopped:$10, unsafe:$11});
  }, double(fallthrough.complete), double(fallthrough.branches), double(fallthrough.control),
     double(fallthrough.memory), double(fallthrough.fp), double(fallthrough.other),
     double(fallthrough.eligible), double(fallthrough.taken), double(fallthrough.fall),
     double(fallthrough.budget), double(fallthrough.stopped), double(fallthrough.unsafe));
  EM_ASM({
    Object.assign(globalThis.dolphinCensus.fallthrough, {unlinked:$0, partial:$1, complex:$2,
      continued:$3, disjoint:$4, writes:$5, forwarded:$6, overwritten:$7});
  }, double(fallthrough.unlinked), double(fallthrough.partial), double(fallthrough.complex),
     double(fallthrough.continued), double(fallthrough.disjoint), double(fallthrough.writes),
     double(fallthrough.forwarded), double(fallthrough.overwritten));
#endif
#ifdef DOLPHIN_GUEST_JOIN
  const auto& joins = guest_join::session;
  const auto& counts = joins.counts;
  EM_ASM({
    globalThis.dolphinJoin = ({installed:$0, rejected:$1, bytes:$2, skipped:$3, compileMs:$4,
      attempts:$5, full:$6, stops:$7, halts:$8, inside:$9, barriers:$10,
      captured:$11, denied:$12, missing:$13, untracked:$14});
  }, unsigned(joins.plans.size()), joins.rejected, joins.bytes, joins.skipped, joins.compileMs,
     double(counts.attempts), double(counts.full), double(counts.stops), double(counts.halts),
     double(counts.inside), double(counts.barriers), joins.captured, joins.denied,
     double(joins.missing), double(joins.untracked));
  // Keep each bridge call within the pinned 16-argument limit.
  EM_ASM({
    Object.assign(globalThis.dolphinJoin, {policy:$0, warmAttempts:$1, helpers:$2, bypassed:$3});
  }, unsigned(joins.policy), double(joins.warmAttempts), double(joins.helpers()), double(counts.bypassed));
#endif
  guest_pictures::finish();
  guest_sync::finish();
#else
  constexpr int recovery = -1;
#endif
  EM_ASM({
    const first = $4 >>> 3;
    const timeline = Array.from(HEAPF64.subarray(first, first + $5));
    console.log('[guest-profile]' + JSON.stringify({samples:globalThis.dolphinSamples, timeline,
      pictures:globalThis.dolphinPictureTrace,
      syncStats:globalThis.dolphinSyncStats,
      census:globalThis.dolphinCensus,
      join:globalThis.dolphinJoin,
#ifdef DOLPHIN_GUEST_REGIONS
      regions:globalThis.dolphinRegions,
#endif
      warmup:$0, fields:$1, polls:$2, hash:$3 >>> 0, headroom:$6, mask:$7, fused:$8, control:$9,
      dispatch:$10, speed:$11, syncOnIdle:!!$12, recovery:$13 < 0 ? undefined : !!$13}));
  }, warmup, index, replay.polls, replay.hash, replay.timeline.data(), replay.timeline.size(),
     h.on, GetCachedInterpreterDisableMask(), DolphinWeb_FusedMadd(), guest_controls::selected, dispatch,
     Config::Get(Config::MAIN_EMULATION_SPEED), int(Config::Get(Config::MAIN_SYNC_ON_SKIP_IDLE)), recovery);
}
}  // namespace guest_profile
