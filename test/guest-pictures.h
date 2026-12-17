// SPDX-License-Identifier: GPL-2.0-or-later
// Only included by the direct browser profiling builds.
#pragma once
#include <array>
#include <atomic>
#include <vector>
#include "guest-replay.h"
#ifdef DOLPHIN_GUEST_REGION_UNMATCHED
#include "guest-xfb.h"
#include "guest-vi.h"
#include "Core/HW/GPFifo.h"
#include "VideoCommon/BPMemory.h"
#endif

struct DolphinWebHarnessSwapEntry;
extern "C" {
void DolphinWeb_HarnessEnable(int enabled);
void DolphinWeb_HarnessSwapsEnable(int enabled);
#ifdef DOLPHIN_GUEST_REGION_FE
int DolphinWeb_HarnessSwapsEnabled();
#endif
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

#ifdef DOLPHIN_GUEST_REGION_FE
// Only the CPU sees the address. A matched target does not imply matched
// contents. Encode unknown/absent as 0, changed as 1 and unchanged as 2.
struct Target {
  const std::uint8_t* xfb;
  u32 width, stride, height;
};
static Target previous{};
static u32 target = 0;
static std::array<u32, fields + 1> targets{};
static std::vector<u32> swap_copies;

#ifdef DOLPHIN_GUEST_REGION_UNMATCHED
static guest_xfb::Trace xfb_trace;
static guest_xfb::Scanout scan;

// BPStructs triggers after_frame_event inside RunFifo, before the video
// thread retires this chunk. The other event source, state re-display,
// precedes the harness enable on our single restore.
static void copied(Core::System& system) {
  const auto index = copies.fetch_add(1, std::memory_order_relaxed);
  if (!DolphinWeb_HarnessSwapsEnabled()) return;
  guest_vi::copy_token.copied.store(true, std::memory_order_relaxed);
  const u32 address = bpmem.copyTexDest << 5;
  auto& memory = system.GetMemory();
  const auto* base = address < memory.GetRamSizeReal() ? memory.GetRAM() + address : nullptr;
  xfb_trace.copy(index, base, system.GetFifo().GpuChunksConsumed() + 1);
}
#endif

static void scanout(const std::uint8_t* xfb, u32 width, u32 stride, u32 height) {
  if (!enabled) return;
  const bool same = previous.xfb == xfb && previous.width == width &&
                    previous.stride == stride && previous.height == height;
  target = previous.xfb && xfb ? (same ? 2 : 1) : 0;
  previous = {xfb, width, stride, height};
#ifdef DOLPHIN_GUEST_REGION_UNMATCHED
  auto& system = Core::System::GetInstance();
  guest_vi::trace.scanout(DolphinWeb_HarnessViSinceBoot(), system.GetCoreTiming().GetTicks());
  auto& fifo = system.GetFifo();
  const auto pending = fifo.GpuCatchUpTargetAndDistance();
  // The CPU cannot submit while sampling. Bracket the pending byte count
  // with two reads of the retired chunk count. Allow one extra chunk for
  // the gap between distance decrement and retirement publication.
  constexpr u32 size = GPFifo::GATHER_PIPE_SIZE;
  scan = {};
  if (system.IsDualCoreMode() && !fifo.UseDeterministicGPUThread() && pending.pending_bytes % size == 0)
    scan = {DolphinWeb_HarnessViSinceBoot(), xfb, pending.target,
            fifo.GpuChunksConsumed() + pending.pending_bytes / size + 1};
#endif
}

// ViSwap fires this even when the presenter skips a duplicate. The
// video thread publishes this slot with the matching ring entry's
// release-store to the head. Never reuse a slot after the ring wraps.
static void before_present(const PresentInfo& info) {
  if (info.reason == PresentInfo::PresentReason::Immediate || !DolphinWeb_HarnessSwapsEnabled()) return;
  const u32 head = DolphinWeb_HarnessSwapRingHead();
#ifdef DOLPHIN_GUEST_REGION_UNMATCHED
  if (head < xfb_trace.capacity)
    xfb_trace.consumed[head] = Core::System::GetInstance().GetFifo().GpuChunksConsumed();
#endif
  if (head < swap_copies.size()) swap_copies[head] = copies.load(std::memory_order_relaxed);
}
#endif

static void boot() {
  enabled = EM_ASM_INT({ return globalThis.dolphinPictures === true ? 1 : 0; });
  if (!enabled) return;
  static auto hook = Core::System::GetInstance().GetVideoEvents().after_frame_event.Register(
#ifdef DOLPHIN_GUEST_REGION_UNMATCHED
      copied);
#else
      [](Core::System&) { copies.fetch_add(1, std::memory_order_relaxed); });
#endif
#ifdef DOLPHIN_GUEST_REGION_FE
  // Allocate once before installing the hook. Keep the first swap as
  // a baseline, and leave a missing observation distinguishable from 0.
  if (swap_copies.empty()) swap_copies.assign(DolphinWeb_HarnessSwapRingCapacity(), ~u32{0});
  static auto present = Core::System::GetInstance().GetVideoEvents().before_present_event.Register(
      before_present);
#endif
}

static void restore() {
  if (!enabled) return;
#ifdef DOLPHIN_GUEST_REGION_FE
  previous = {};
  target = 0;
#endif
#ifdef DOLPHIN_GUEST_REGION_UNMATCHED
  xfb_trace.origin = copies.load(std::memory_order_relaxed);
  guest_vi::copy_token.restore();
  guest_vi::trace.restore();
#endif
  DolphinWeb_HarnessSwapsEnable(1);
  DolphinWeb_HarnessEnable(1);
}

static void boundary(unsigned index) {
  if (!enabled) return;
#ifdef DOLPHIN_GUEST_REGION_FE
#ifdef DOLPHIN_GUEST_REGION_UNMATCHED
  xfb_trace.scans[index] = scan;
  if (index == 0) guest_vi::trace.begin();
  scan = {};
#endif
  targets[index] = target;
  target = 0;
#endif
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
#ifdef DOLPHIN_GUEST_REGION_FE
  if (end <= swap_copies.size()) {
#ifdef DOLPHIN_GUEST_REGION_UNMATCHED
    if (xfb_trace.finish(swap_copies.data(), end)) {
      EM_ASM({
        const t = $0 >>> 2;
        globalThis.dolphinPictureTrace.xfb = Array.from(HEAPU32.subarray(t, t + $1));
      }, xfb_trace.rows.data(), sizeof(xfb_trace.rows) / sizeof(u32));
      const auto& vi = guest_vi::trace;
      EM_ASM({
        const t = $0 >>> 2;
        globalThis.dolphinPictureTrace.viKinds = $2;
        globalThis.dolphinPictureTrace.vi = Array.from(HEAPU32.subarray(t, t + $1));
      }, vi.entries.data() + vi.start, vi.words(), unsigned(guest_vi::EventCount));
    }
#endif
    EM_ASM({
      const t = $0 >>> 2;
      const c = $2 >>> 2;
      globalThis.dolphinPictureTrace.targets = Array.from(HEAPU32.subarray(t, t + $1));
      globalThis.dolphinPictureTrace.swapCopies = Array.from(HEAPU32.subarray(c, c + $3));
    }, targets.data(), unsigned(targets.size()), swap_copies.data(), end);
  }
#endif
}
}  // namespace guest_pictures
