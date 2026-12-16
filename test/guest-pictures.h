// SPDX-License-Identifier: GPL-2.0-or-later
// Only included by the direct browser profiling builds.
#pragma once
#include <array>
#include <atomic>
#include "guest-replay.h"

struct DolphinWebHarnessSwapEntry;
extern "C" {
void DolphinWeb_HarnessEnable(int enabled);
void DolphinWeb_HarnessSwapsEnable(int enabled);
u32 DolphinWeb_HarnessViSinceBoot();
u32 DolphinWeb_HarnessSwapRingHead();
u32 DolphinWeb_HarnessSwapRingCapacity();
DolphinWebHarnessSwapEntry* DolphinWeb_HarnessSwapRing();
u32 GetPpcWasmBlockRunCount();
}

namespace guest_pictures {
// VI IDs are assigned at scanout on the CPU, before the asynchronous
// video thread sees the swap. Neither CPU time nor wall time identifies it.
constexpr unsigned fields = guest_replay::periods * guest_replay::period;
static std::array<std::array<double, 5>, fields + 1> boundaries{};
static std::atomic<u32> copies{0};
static bool enabled = false;

static void boot() {
  enabled = EM_ASM_INT({ return globalThis.dolphinPictures === true ? 1 : 0; });
  if (!enabled) return;
  static auto hook = Core::System::GetInstance().GetVideoEvents().after_frame_event.Register(
      [](Core::System&) { copies.fetch_add(1, std::memory_order_relaxed); });
}

static void restore() {
  if (!enabled) return;
  DolphinWeb_HarnessSwapsEnable(1);
  DolphinWeb_HarnessEnable(1);
}

static void boundary(unsigned index) {
  if (!enabled) return;
  boundaries[index] = {double(DolphinWeb_HarnessViSinceBoot()), double(DolphinWeb_HarnessSwapRingHead()),
                       double(GetPpcWasmBlockRunCount()),
                       double(Core::System::GetInstance().GetCoreTiming().GetIdleTicks()),
                       double(copies.load(std::memory_order_relaxed))};
}

// The fork publishes each 32-byte swap record by advancing the head
// with release semantics. Only read the completed prefix of the first
// capture, after the measured window. No logging or GPU flush per field.
static void finish() {
  if (!enabled) return;
  const u32 end = u32(boundaries.back()[1]);
  EM_ASM({
    const start = $0 >>> 3;
    const boundaries = Array.from(HEAPF64.subarray(start, start + $1));
    const swaps = [];
    if ($2 && $3 <= $4) {
      for (let i = 0; i < $3; ++i) {
        const p = ($2 >>> 2) + i * 8;
        // Sequence, VI ID, chunks behind, FIFO bytes and swap flags.
        swaps.push(HEAPU32[p], HEAPU32[p+1], HEAPU32[p+4], HEAPU32[p+5], HEAPU32[p+6]);
      }
    }
    globalThis.dolphinPictureTrace = ({boundaries, swaps});
  }, boundaries.data(), sizeof(boundaries) / sizeof(double), DolphinWeb_HarnessSwapRing(),
     end, DolphinWeb_HarnessSwapRingCapacity());
}
}  // namespace guest_pictures
