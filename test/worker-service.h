// SPDX-License-Identifier: GPL-2.0-or-later
// Dedicated worker probe only. Like retro_run(), all calls except request()
// and report() run on one serialized turn, including browser proxies.
#pragma once
#include <algorithm>
#include <atomic>
#include <cstdio>
#include "../engine/slot-wait.h"
#include "../libretro/frontend.h"
#include "guest-replay.h"
#include "mixer-provenance.h"

extern "C" unsigned DolphinGuestServiceFrames(unsigned limit);
extern "C" unsigned DolphinGuestServiceDemand(unsigned (*demand)(unsigned), unsigned nominal, unsigned prepaid);

namespace worker_service {
namespace mp = mixer_provenance;
using dolphin_engine::SlotWait;

struct Reads {
  unsigned fresh, replayed, stale;
  static Reads snapshot(unsigned fifo) {
    return {mp::counter(fifo, mp::fresh), mp::counter(fifo, mp::replayed), mp::counter(fifo, mp::stale)};
  }
  void add_delta(unsigned fifo, const Reads& before) {
    const auto now = snapshot(fifo);
    fresh += now.fresh - before.fresh;
    replayed += now.replayed - before.replayed;
    stale += now.stale - before.stale;
  }
};

struct Peak {
  unsigned field = 0, slices = 0, frames = 0;
  unsigned dmaPublished = 0, streamPublished = 0, dmaReady = 0, streamReady = 0;
  unsigned pairedReady = 0;
  double ms = 0;
};

struct Trial {
  // A packet at the lowest supported output rate (32 kHz) takes at most
  // 384 source frames. Even at 48 kHz DMA it spans at most three 128-frame
  // hops. Observe actual dequeues too, since the guest can change rates.
  static constexpr unsigned limit = 384;
  bool active = false, enabled = false;
  unsigned fields = 0, slices = 0, delayed = 0, ready = 0, checks = 0;
  unsigned pulls = 0, frames = 0, prepaid = 0, debited = 0;
  Peak peak;
  Reads dma{}, stream{}, allDma{}, allStream{};

  template<class Batch>
  bool pull(Batch batch, unsigned budget) {
    const auto n = DolphinGuestServiceFrames(budget);
    if (!n) return true;
    if (n > budget || !batch) return false;
    int16_t pcm[limit * 2];
    uint32_t mixed;
    const auto old_dma = Reads::snapshot(0), old_stream = Reads::snapshot(1);
    if (dolphin_engine_mix(pcm, n, &mixed) != DOLPHIN_OK || mixed != n) return false;
    dma.add_delta(0, old_dma);
    stream.add_delta(1, old_stream);
    if (dma.stale || dma.replayed || stream.stale || stream.replayed) return false;
    if (batch(pcm, n) != n) return false;
    ++pulls;
    prepaid = n;
    frames += n;
    return true;
  }

  template<class Wait, class Batch, class Clock>
  dolphin_status admit(Wait& wait, uint32_t* full, const core_frontend& host, Batch batch, Clock now) {
    Peak current;
    const auto dma_start = mp::counter(0, mp::published), stream_start = mp::counter(1, mp::published);
    const double start = now();
    unsigned attempts = 0;
    auto status = wait.poll(full);
    while (status == SlotWait::pending) {
      // A pending poll already pumped jobs, slept for about eight ms and
      // released the engine command. Checking every other slice gives
      // three opportunities by ~48 ms, when even the largest normal
      // reserve (56 ms) would have less than one playable field left.
      ++current.slices;
      // The mixer advances both game FIFOs together. Restrict this
      // experiment to scenes feeding both. The tags check upcoming
      // dequeues, not the windows already resident in the interpolator.
      const auto dma_windows = mp::fifos[0].fresh_windows();
      const auto stream_windows = mp::fifos[1].fresh_windows();
      const auto windows = std::min(dma_windows, stream_windows);
      current.dmaReady = std::max(current.dmaReady, dma_windows);
      current.streamReady = std::max(current.streamReady, stream_windows);
      current.pairedReady = std::max(current.pairedReady, windows);
      if (enabled && current.slices % 2 == 0 && !prepaid && windows && attempts < 3) {
        ++attempts;
        bool ok = false;
        const auto budget = std::min(limit, windows * 128);
        if (!libretro_host::invoke(host, [&] { ok = pull(batch, budget); }) || !ok)
          return DOLPHIN_REJECTED;
        current.frames = prepaid;
      }
      status = wait.poll();
    }
    current.ms = now() - start;
    slices += current.slices;
    delayed += current.slices >= 2;
    if (current.slices >= 2 && current.pairedReady) ++ready;
    checks += attempts;
    if (current.ms > peak.ms) {
      current.field = fields;
      current.dmaPublished = mp::counter(0, mp::published) - dma_start;
      current.streamPublished = mp::counter(1, mp::published) - stream_start;
      peak = current;
    }
    return status;
  }

  // The ordinary field still advances the rational clock and computes
  // adaptive demand exactly once. Carry any unpaid balance if demand is
  // low. No further grant is possible until the last one is fully debited,
  // so even indefinite backpressure leaves at most 384 frames outstanding.
  unsigned remaining(unsigned demand) {
    if (!prepaid) return demand;
    const unsigned charge = std::min(prepaid, demand);
    debited += charge;
    prepaid -= charge;
    return demand - charge;
  }

  unsigned field_frames(unsigned nominal, unsigned (*demand)(unsigned)) {
    if (!demand) return remaining(nominal);
    if (!prepaid) return demand(nominal);
    return remaining(DolphinGuestServiceDemand(demand, nominal, prepaid));
  }
};

inline Trial trial;
inline std::atomic<int> requested{};
inline std::atomic<bool> done{};

// The page selects once before the only restore. Latch on the worker only
// after the engine has drained both fields and accepted the new timeline.
inline bool request(int mode) {
  int empty = 0;
  return (mode == 1 || mode == 2) && requested.compare_exchange_strong(empty, mode);
}
inline void restore() {
  const int mode = requested.load();
  if (!mode || trial.active || done.load()) return;
  mp::begin_epoch();
  trial.active = true;
  trial.enabled = mode == 2;
}

template<class Batch, class Clock>
dolphin_status wait(uint32_t* full, const core_frontend& host, Batch batch, Clock now) {
  if (!trial.active || trial.fields >= guest_replay::warmup) return dolphin_engine_wait_slot(full);
  SlotWait admission;
  return trial.admit(admission, full, host, batch, now);
}

// Called after ordinary output. Never grant past warmup or publish a
// successful report until even the last early packet has been debited.
inline void finish_field() {
  if (!trial.active) return;
  if (trial.fields < guest_replay::warmup && ++trial.fields == guest_replay::warmup) {
    trial.allDma = Reads::snapshot(0);
    trial.allStream = Reads::snapshot(1);
  }
  if (trial.fields < guest_replay::warmup || trial.prepaid) return;
  trial.active = false;
  done.store(true, std::memory_order_release);
}

inline const char* report() {
  if (!done.load(std::memory_order_acquire)) return nullptr;
  static char json[896];
  const auto& s = trial;
  const auto& p = s.peak;
  const int length = std::snprintf(json, sizeof(json),
      R"({"mode":"%s","fields":%u,"slices":%u,"delayed":%u,"ready":%u,"checks":%u,)"
      R"("pulls":%u,"frames":%u,"debited":%u,)"
      R"("peak":{"field":%u,"ms":%.3f,"slices":%u,"frames":%u,)"
      R"("dmaPublished":%u,"streamPublished":%u,"dmaReady":%u,"streamReady":%u,"pairedReady":%u},)"
      R"("dma":{"fresh":%u,"replayed":%u,"stale":%u},"stream":{"fresh":%u,"replayed":%u,"stale":%u},)"
      R"("allDma":{"fresh":%u,"replayed":%u,"stale":%u},"allStream":{"fresh":%u,"replayed":%u,"stale":%u}})",
      s.enabled ? "pull" : "observe", s.fields, s.slices, s.delayed, s.ready, s.checks,
      s.pulls, s.frames, s.debited, p.field, p.ms, p.slices, p.frames,
      p.dmaPublished, p.streamPublished, p.dmaReady, p.streamReady, p.pairedReady,
      s.dma.fresh, s.dma.replayed, s.dma.stale, s.stream.fresh, s.stream.replayed, s.stream.stale,
      s.allDma.fresh, s.allDma.replayed, s.allDma.stale, s.allStream.fresh, s.allStream.replayed, s.allStream.stale);
  return length > 0 && static_cast<size_t>(length) < sizeof(json) ? json : nullptr;
}
}  // namespace worker_service
