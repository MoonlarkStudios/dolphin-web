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
#ifdef DOLPHIN_AUDIO_PRODUCTION
#include "audio-production.h"
extern "C" int DolphinGuestServicePackets();
#endif

extern "C" unsigned DolphinGuestServiceFrames(unsigned limit);
extern "C" unsigned DolphinGuestServiceDemand(unsigned (*demand)(unsigned), unsigned nominal, unsigned prepaid);

namespace worker_service {
namespace mp = mixer_provenance;
#ifdef DOLPHIN_AUDIO_PRODUCTION
namespace ap = audio_production;
#endif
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

// Snapshot at the same field boundary as the read counts. A slow guest
// can still be in this trial when a fixed audio observation window ends.
struct Totals : Reads {
  unsigned skipped, published, dropped;
  static Totals snapshot(unsigned fifo) {
    return {Reads::snapshot(fifo), mp::counter(fifo, mp::skipped),
            mp::counter(fifo, mp::published), mp::counter(fifo, mp::dropped)};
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
#ifdef DOLPHIN_AUDIO_PRODUCTION
  bool publication_gate = false;
#else
  static constexpr bool publication_gate = false;
#endif
  unsigned fields = 0, slices = 0, delayed = 0, ready = 0, eligible = 0, checks = 0;
  unsigned pulls = 0, frames = 0, prepaid = 0, debited = 0;
#ifdef DOLPHIN_AUDIO_PRODUCTION
  unsigned packets = 0, withoutPacket = 0;
#endif
  Peak peak;
  Reads dma{}, stream{};
  Totals allDma{}, allStream{};

  template<class Batch>
  bool pull(Batch batch, unsigned budget) {
#ifdef DOLPHIN_AUDIO_PRODUCTION
    const ap::ReturnTo proxy{ap::enter(ap::Stage::demand)};
#endif
    const auto n = DolphinGuestServiceFrames(budget);
#ifdef DOLPHIN_AUDIO_PRODUCTION
    ap::request(n);
#endif
    if (!n) return true;
    if (n > budget || !batch) return false;
    int16_t pcm[limit * 2];
    uint32_t mixed;
    const auto old_dma = Reads::snapshot(0), old_stream = Reads::snapshot(1);
    if (dolphin_engine_mix(pcm, n, &mixed) != DOLPHIN_OK || mixed != n) return false;
    dma.add_delta(0, old_dma);
    stream.add_delta(1, old_stream);
    if (!publication_gate && (dma.stale || dma.replayed || stream.stale || stream.replayed)) return false;
#ifdef DOLPHIN_AUDIO_PRODUCTION
    ap::handoff(n, mixed);
#endif
    const auto accepted = batch(pcm, n);
#ifdef DOLPHIN_AUDIO_PRODUCTION
    ap::accept(accepted);
#endif
    if (accepted != n) return false;
#ifdef DOLPHIN_AUDIO_PRODUCTION
    const int queued = DolphinGuestServicePackets();
    if (queued < 0) return false;
    packets += queued;
    withoutPacket += !queued;
#endif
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
    bool published = false;
    auto status = wait.poll(full);
    while (status == SlotWait::pending) {
      // A pending poll already pumped jobs, slept for about eight ms and
      // released the engine command. The original freshness trial checks
      // every other slice, with up to three low-water inquiries.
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
      // Two new hops per FIFO signal guest progress, not the freshness of
      // the next read. Count once even if credit blocks an early packet.
      if (publication_gate && !published && mp::counter(0, mp::published) - dma_start >= 2 &&
          mp::counter(1, mp::published) - stream_start >= 2) {
        published = true;
        ++eligible;
      }
      const bool attempt = publication_gate ? published && !attempts
                                            : current.slices % 2 == 0 && windows && attempts < 3;
      if (enabled && !prepaid && attempt) {
        ++attempts;
        bool ok = false;
        const auto budget = publication_gate ? limit : std::min(limit, windows * 128);
#ifdef DOLPHIN_AUDIO_PRODUCTION
        const ap::ReturnTo polling{ap::enter(ap::Stage::serviceProxy)};
#endif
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
#ifdef DOLPHIN_AUDIO_PRODUCTION
  constexpr int max_mode = 4;
#else
  constexpr int max_mode = 2;
#endif
  return mode >= 1 && mode <= max_mode && requested.compare_exchange_strong(empty, mode);
}
inline void restore() {
  const int mode = requested.load();
  if (mode <= 0 || done.load()) return;
  if (trial.active) {
    // A second restore invalidates the trial. Never charge the new
    // timeline for a packet from the previous one or rearm this worker.
    trial = {};
    requested.store(-1);
    return;
  }
#ifdef DOLPHIN_AUDIO_PRODUCTION
  // audio_production::restore owns the shared FIFO epoch reset.
  trial.publication_gate = mode >= 3;
#else
  mp::begin_epoch();
#endif
  trial.active = true;
  trial.enabled = mode == 2 || mode == 4;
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
    trial.allDma = Totals::snapshot(0);
    trial.allStream = Totals::snapshot(1);
  }
  if (trial.fields < guest_replay::warmup || trial.prepaid) return;
  trial.active = false;
  done.store(true, std::memory_order_release);
}

inline const char* report() {
  if (!done.load(std::memory_order_acquire)) return nullptr;
  static char json[1152];
  const auto& s = trial;
  const auto& p = s.peak;
  const int length = std::snprintf(json, sizeof(json),
      R"({"mode":"%s","fields":%u,"slices":%u,"delayed":%u,"ready":%u,"checks":%u,)"
      R"("eligible":%u,"pulls":%u,"frames":%u,"debited":%u,)"
#ifdef DOLPHIN_AUDIO_PRODUCTION
      R"("packets":%u,"withoutPacket":%u,)"
#endif
      R"("peak":{"field":%u,"ms":%.3f,"slices":%u,"frames":%u,)"
      R"("dmaPublished":%u,"streamPublished":%u,"dmaReady":%u,"streamReady":%u,"pairedReady":%u},)"
      R"("dma":{"fresh":%u,"replayed":%u,"stale":%u},"stream":{"fresh":%u,"replayed":%u,"stale":%u},)"
      R"("allDma":{"fresh":%u,"replayed":%u,"stale":%u,"skipped":%u,"published":%u,"dropped":%u},)"
      R"("allStream":{"fresh":%u,"replayed":%u,"stale":%u,"skipped":%u,"published":%u,"dropped":%u}})",
      !s.enabled ? "observe" : s.publication_gate ? "advance" : "pull",
      s.fields, s.slices, s.delayed, s.ready, s.checks, s.eligible,
      s.pulls, s.frames, s.debited,
#ifdef DOLPHIN_AUDIO_PRODUCTION
      s.packets, s.withoutPacket,
#endif
      p.field, p.ms, p.slices, p.frames,
      p.dmaPublished, p.streamPublished, p.dmaReady, p.streamReady, p.pairedReady,
      s.dma.fresh, s.dma.replayed, s.dma.stale, s.stream.fresh, s.stream.replayed, s.stream.stale,
      s.allDma.fresh, s.allDma.replayed, s.allDma.stale, s.allDma.skipped, s.allDma.published, s.allDma.dropped,
      s.allStream.fresh, s.allStream.replayed, s.allStream.stale, s.allStream.skipped, s.allStream.published,
      s.allStream.dropped);
  return length > 0 && static_cast<size_t>(length) < sizeof(json) ? json : nullptr;
}
}  // namespace worker_service
