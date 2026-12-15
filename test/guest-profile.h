// SPDX-License-Identifier: GPL-2.0-or-later
// Included only in staged copies of the pinned core. The restore callback,
// VI end and serial controller queries all execute on the guest CPU thread.
#pragma once
#include "Core/WasmHeadroom.h"
#include "VideoCommon/VideoEvents.h"
#include "guest-trace.h"
#include "guest-emission.h"
#include "guest-controls.h"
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

namespace guest_profile {
constexpr unsigned warmup = 300, period = 240, periods = 6;
struct Sample {
  double wall, ticks, sleep, gpuWait, gpuWaits;
  u32 blocks, compiles;
  double compile, discWait;
  guest_emission::Counts emitted;
#ifdef DOLPHIN_GUEST_TRANSITIONS
  guest_dispatch::Counts transitions;
#endif
};
struct Replay {
  bool active = false;
  unsigned field = 0, polls = 0;
  u32 hash = 2166136261u;
  std::array<Sample, periods + 1> samples{};
  // Wall time and two counters owned by the CPU thread, including the
  // warmup boundary. Keep adjacent samples together until after capture.
  std::array<double, 3 * (periods * period + 1)> timeline{};
};
static Replay replay;
static bool trace = false;
static void end_field();

// Control runs change a single feature or restore the original linked
// defaults before the first block compiles. Only the test build has this.
static void boot() {
  trace = EM_ASM_INT({ return globalThis.dolphinGuestTrace === true ? 1 : 0; });
  const int control = EM_ASM_INT({ return globalThis.dolphinGuestControl | 0; });
  guest_controls::selected = control;
  if (control & 1) SetCachedInterpreterDisableMask(0);
  if (control & 2) DolphinWeb_SetFusedMadd(0);
  if (control & guest_controls::x64_locals)
    SetCachedInterpreterDisableMask(GetCachedInterpreterDisableMask() | (1u << 28));
  static auto hook = Core::System::GetInstance().GetVideoEvents().vi_end_field_event.Register(end_field);
}

static void restore() {
  replay = {};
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
  // Quantize the 4 s movement in measure-canvas.mjs to NTSC VI fields.
  if (replay.field >= warmup + 18) {
    const auto phase = (replay.field - warmup) % period;
    const int x = phase < 18 || phase >= 174 ? 0 : phase < 57 || phase >= 135 ? 1 : -1;
    poll.input.mask = INPUT_A;
    poll.input.analog_a = 255;
    poll.input.stick_x = 128 + x * 101;
  }
  ++replay.polls;
  for (u32 word : {replay.field, poll.input.mask, u32(poll.input.stick_x)})
    replay.hash = (replay.hash ^ word) * 16777619u;
}

static Sample snapshot(double now) {
  u32 jit[4], dvd[10];
  DolphinWeb_JitTimeStats(jit);
  DolphinWeb_DiscReadStats(dvd);
  const auto& h = DolphinWeb::Headroom::g_stats;
  // Read only the CPU-owned fields. GPU-owned doubles can tear.
  return {now, double(Core::System::GetInstance().GetCoreTiming().GetTicks()),
          h.cpu_sleep_us, h.flush_gpu_wait_us, h.flush_gpu_waits,
          GetPpcWasmBlockRunCount(), jit[0], jit[1] + jit[2] * 4294967296.,
          dvd[7] + dvd[8] * 4294967296., guest_emission::counts
#ifdef DOLPHIN_GUEST_TRANSITIONS
          , guest_dispatch::counts
#endif
  };
}

static void end_field() {
  if (!replay.active || ++replay.field < warmup) {
    guest_trace::did_stop = false;
    return;
  }
  const double now = emscripten_get_now();
  const unsigned index = replay.field - warmup;
  if (trace) guest_trace::field(index, periods * period);
  const auto& h = DolphinWeb::Headroom::g_stats;
  replay.timeline[3 * index] = now;
  replay.timeline[3 * index + 1] = h.cpu_sleep_us;
  replay.timeline[3 * index + 2] = h.flush_gpu_wait_us;
  if (index % period) return;
  replay.samples[index / period] = snapshot(now);
  if (index != periods * period) return;
  replay.active = false;
  // No IPC or logging inside the window. No addresses, IDs or game data.
  EM_ASM({ globalThis.dolphinSamples = []; });
  for (auto& s : replay.samples) {
    EM_ASM({
      globalThis.dolphinSamples.push({wall:$0, ticks:$1, sleep:$2, gpuWait:$3,
        gpuWaits:$4, blocks:$5 >>> 0, compiles:$6 >>> 0, compile:$7, discWait:$8});
    }, s.wall, s.ticks, s.sleep, s.gpuWait, s.gpuWaits, s.blocks, s.compiles, s.compile, s.discWait);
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
#elif defined(DOLPHIN_GUEST_PROFILE) && DOLPHIN_WEB_DIRECT_WASM_BLOCK_DISPATCH
  constexpr int dispatch = 1;
#else
  constexpr int dispatch = 0;
#endif
  EM_ASM({
    const first = $4 >>> 3;
    const timeline = Array.from(HEAPF64.subarray(first, first + $5));
    console.log('[guest-profile]' + JSON.stringify({samples:globalThis.dolphinSamples, timeline,
      warmup:$0, fields:$1, polls:$2, hash:$3 >>> 0, headroom:$6, mask:$7, fused:$8, control:$9, dispatch:$10}));
  }, warmup, index, replay.polls, replay.hash, replay.timeline.data(), replay.timeline.size(),
     h.on, GetCachedInterpreterDisableMask(), DolphinWeb_FusedMadd(), guest_controls::selected, dispatch);
}
}  // namespace guest_profile
