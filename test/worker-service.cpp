// SPDX-License-Identifier: GPL-2.0-or-later
#include "worker-service.h"
#include <cassert>
#include <cstring>

namespace mp = mixer_provenance;
namespace service = worker_service;
namespace {
unsigned polls, proxies, mixes, submissions, packet, cursor;
bool inside_poll, on_browser, reject, simulate_rewind;
double elapsed;

#ifdef DOLPHIN_AUDIO_PRODUCTION
namespace ap = audio_production;
using ap::Stage;
Stage stage() { return static_cast<Stage>(ap::words[ap::stamp].load() & 15); }
unsigned burst[2];
unsigned publish_at = 1;
bool short_batch;
#endif

void seed(unsigned windows) {
  mp::begin_epoch();
  cursor = 2;
  for (auto& fifo : mp::fifos) {
    fifo.mixing(48000);
    // The probe conservatively excludes the first two publications.
    for (unsigned i = 0; i < windows + 2; ++i) fifo.publish(i);
    fifo.advance(2);
  }
}

bool dispatch(void (*fn)(void*), void* data) {
  assert(!inside_poll && !on_browser);
#ifdef DOLPHIN_AUDIO_PRODUCTION
  assert(stage() == Stage::serviceProxy);
#endif
  ++proxies;
  if (reject) return false;
  on_browser = true;
  fn(data);
#ifdef DOLPHIN_AUDIO_PRODUCTION
  assert(stage() == Stage::serviceProxy);
#endif
  on_browser = false;
  return true;
}

size_t batch(const int16_t* pcm, size_t count) {
  assert(on_browser && !inside_poll && count == packet);
  assert(pcm[0] == 41 && pcm[2 * count - 1] == -17);
  ++submissions;
#ifdef DOLPHIN_AUDIO_PRODUCTION
  assert(stage() == Stage::handoff);
  if (short_batch) return count - 1;
#endif
  return count;
}

struct Admission {
  unsigned slices;
  dolphin_status result;
  dolphin_status poll(uint32_t* full = nullptr) {
    assert(!on_browser && !inside_poll);
    inside_poll = true;
    assert((!polls) == (full != nullptr));
    if (full) *full = slices != 0;
    const bool pending = polls++ < slices;
#ifdef DOLPHIN_AUDIO_PRODUCTION
    assert(stage() == Stage::waitSlot);
    if (pending && polls == publish_at) {
      for (unsigned i = 0; i < 2; ++i)
        for (unsigned j = 0; j < burst[i]; ++j)
          mp::fifos[i].publish(mp::counter(i, mp::published) % mp::slots);
    }
#endif
    if (pending) elapsed += 8;
    inside_poll = false;
    return pending ? service::SlotWait::pending : result;
  }
};

dolphin_status wait(service::Trial& trial, unsigned slices, dolphin_status result = DOLPHIN_OK) {
  polls = proxies = mixes = submissions = 0;
  uint32_t full = 99;
  Admission admission{slices, result};
  const core_frontend host{dispatch, nullptr, nullptr, nullptr};
#ifdef DOLPHIN_AUDIO_PRODUCTION
  ap::enter(Stage::waitSlot);
#endif
  const auto status = trial.admit(admission, &full, host, batch, [] { return elapsed; });
#ifdef DOLPHIN_AUDIO_PRODUCTION
  assert(stage() == Stage::waitSlot);
#endif
  assert(full == (slices != 0) && (status == DOLPHIN_REJECTED || polls == slices + 1));
  return status;
}
}  // namespace

extern "C" unsigned DolphinGuestServiceFrames(unsigned budget) {
  assert(on_browser && !inside_poll && budget > 0 && budget <= 384);
#ifdef DOLPHIN_AUDIO_PRODUCTION
  assert(stage() == Stage::demand);
#endif
  return packet <= budget ? packet : 0;
}

dolphin_status dolphin_engine_mix(int16_t* pcm, uint32_t n, uint32_t* written) {
  assert(!inside_poll && on_browser && n == packet && n == 256);
#ifdef DOLPHIN_AUDIO_PRODUCTION
  assert(stage() == Stage::mix);
#endif
  ++mixes;
  for (auto& fifo : mp::fifos) {
    fifo.consume(cursor);
    if (!simulate_rewind) fifo.consume(cursor + 1);
    else if (&fifo == &mp::fifos[0]) fifo.consume(cursor);
    else fifo.silence();
    fifo.advance(cursor + 2);
  }
  cursor += 2;
  pcm[0] = 41;
  pcm[2 * n - 1] = -17;
  *written = n;
  return DOLPHIN_OK;
}

#ifdef DOLPHIN_AUDIO_PRODUCTION
extern "C" int DolphinGuestServicePackets() {
  assert(on_browser && stage() == Stage::handoff);
  return 1;
}

void publication_trials() {
  auto& s = service::trial;
  const auto start = [&](int mode) {
    // Simulate a new worker for each one-shot trial.
    service::done = false;
    service::requested = 0;
    s = {};
    assert(service::request(mode) && !service::request(1));
    service::restore();
    ap::restore();
    assert(s.active && s.publication_gate && !ap::words[ap::pulls]);
    seed(0);
    burst[0] = burst[1] = 2;
    publish_at = 1;
    simulate_rewind = true;
    packet = 256;
  };
  const auto finish = [&] {
    for (unsigned i = 0; i < guest_replay::warmup; ++i) service::finish_field();
    assert(!s.active && service::report());
  };

  start(3);
  assert(wait(s, 1) == DOLPHIN_OK && !proxies && s.eligible == 1 && !s.ready);
  finish();
  assert(std::strstr(service::report(), "\"mode\":\"observe\"") && !s.checks);

  start(4);
  burst[1] = 1;
  assert(wait(s, 12) == DOLPHIN_OK && !proxies && !s.eligible);
  burst[0] = 1;
  burst[1] = 2;
  assert(wait(s, 12) == DOLPHIN_OK && !proxies && !s.eligible); // No carry from the prior wait.
  burst[0] = 2;
  packet = 0;
  assert(wait(s, 30) == DOLPHIN_OK && proxies == 1 && !mixes && s.eligible == 1);
  assert(ap::words[ap::pulls] == 1 && !ap::words[ap::requested] && !s.pulls);
  packet = 256;
  assert(wait(s, 1) == DOLPHIN_OK && proxies == 1 && submissions == 1);
  assert(s.eligible == 2 && s.checks == 2 && s.pulls == 1 && s.prepaid == packet);
  assert(s.dma.replayed == 1 && s.stream.stale == 1 && s.packets == 1 && !s.withoutPacket);
  assert(ap::words[ap::pulls] == 2 && ap::words[ap::requested] == packet);
  assert(ap::words[ap::mixed] == packet && !ap::words[ap::padded]);
  assert(ap::words[ap::handed_off] == packet && ap::words[ap::accepted] == packet);
  assert(!s.remaining(100) && wait(s, 10) == DOLPHIN_OK && !proxies && s.eligible == 3);
  assert(s.remaining(800) == 644 && s.debited == packet);
  mp::fifos[0].drop();
  finish();
  mp::fifos[0].drop(); // Post-window activity cannot rewrite the report.
  assert(s.allDma.dropped == 1 && !s.allStream.dropped);
  assert(s.allStream.published == mp::counter(1, mp::published));
  assert(std::strstr(service::report(), "\"mode\":\"advance\""));
  assert(std::strstr(service::report(), "\"eligible\":3"));
  assert(std::strstr(service::report(), "\"replayed\":1,\"stale\":0"));
  assert(std::strstr(service::report(), "\"replayed\":0,\"stale\":1"));

  start(4);
  publish_at = 8;
  assert(wait(s, 12) == DOLPHIN_OK && s.prepaid == packet);
  // Two late publications qualify even with only one provably fresh hop.
  assert(s.peak.frames == 256 && s.peak.pairedReady == 1 && s.checks == 1);
  assert(s.peak.dmaPublished == 2 && s.peak.streamPublished == 2);
  service::restore();
  assert(!s.active && !s.prepaid && !service::report() && !service::request(4));
  start(4);
  short_batch = true;
  assert(wait(s, 1) == DOLPHIN_REJECTED && !s.prepaid);
  assert(ap::words[ap::handed_off] == packet && ap::words[ap::accepted] == packet - 1);
}
#endif

int main() {
  // Publication alone never proves fresh input. Ignore the newest tag,
  // stale overlap, consumed windows after a rewind and unsupported rates.
  seed(4);
  auto& dma = mp::fifos[0];
  assert(dma.fresh_windows() == 3);
  dma.advance(1);
  assert(!dma.fresh_windows());
  dma.advance(2);
  dma.mixing(96000);
  assert(!dma.fresh_windows());
  dma.mixing(32000);
  dma.consume(3);
  assert(dma.fresh_windows() == 1);
  dma.advance(3);
  assert(!dma.fresh_windows());
  dma.reset();
  assert(!dma.fresh_windows());
  dma.mixing(48000);
  for (unsigned i = 253; i < 258; ++i) dma.publish(i % mp::slots);
  dma.advance(255);
  assert(dma.fresh_windows() == 2);

  service::Trial observe;
  seed(3);
  packet = 256;
  assert(wait(observe, 200) == DOLPHIN_OK);
  assert(!proxies && !mixes && !submissions && observe.ready == 1 && observe.peak.ms == 1600);

  auto& s = service::trial;
  assert(!service::request(0) && !service::request(5) && !service::report());
#ifndef DOLPHIN_AUDIO_PRODUCTION
  assert(!service::request(3) && !service::request(4));
#endif
  assert(service::request(2) && !service::request(1) && !s.active);
  service::restore();
#ifdef DOLPHIN_AUDIO_PRODUCTION
  ap::restore();
#endif
  assert(s.active && s.enabled);
  assert(wait(s, 200) == DOLPHIN_OK && !proxies); // Empty for a long wait.
  service::finish_field();
  seed(3);
  mp::fifos[1].reset();
  assert(wait(s, 6) == DOLPHIN_OK && !proxies); // Only DMA has fresh input.
  service::finish_field();
  seed(3);
  assert(wait(s, 1) == DOLPHIN_OK && !proxies);
  service::finish_field();
  packet = 0;
  assert(wait(s, 10) == DOLPHIN_OK && proxies == 3 && !mixes); // Healthy lead.
  service::finish_field();
  packet = 256;
  assert(wait(s, 201) == DOLPHIN_OK && proxies == 1 && mixes == 1 && submissions == 1);
  assert(s.peak.frames == 256 && s.peak.pairedReady == 2 && s.peak.field == 4);
  assert(s.dma.fresh == 2 && !s.dma.replayed && !s.dma.stale);
  assert(s.prepaid == packet && s.remaining(0) == 0 && s.remaining(100) == 0);
  service::finish_field();
  // Even with fresh data and prolonged backpressure there is no second advance.
  for (auto& fifo : mp::fifos) {
    fifo.publish(5);
    fifo.publish(6);
  }
  assert(wait(s, 100) == DOLPHIN_OK && !proxies && s.prepaid == 156);
  assert(s.remaining(801) == 645 && !s.prepaid && s.debited == packet);
  assert(s.remaining(800) == 800);
  service::finish_field();
  for (unsigned i = s.fields; i < guest_replay::warmup - 1; ++i) service::finish_field();
  assert(wait(s, 2) == DOLPHIN_OK && mixes == 1);
  service::finish_field();
  assert(!service::report()); // No publication of unsettled credit.
  assert(s.remaining(256) == 0);
  service::finish_field();
  assert(!s.active && s.fields == guest_replay::warmup && s.debited == s.frames);
  assert(s.dma.fresh == s.allDma.fresh && s.dma.fresh == 4);
  assert(std::strstr(service::report(), "\"frames\":512,\"debited\":512"));
  service::restore();
  assert(!s.active);

  service::Trial failing;
  failing.enabled = true;
  seed(0);
  assert(wait(failing, 8, DOLPHIN_FIELD_TIMEOUT) == DOLPHIN_FIELD_TIMEOUT && !proxies);
  seed(4);
  reject = true;
  assert(wait(failing, 8) == DOLPHIN_REJECTED && !mixes && !submissions);
  reject = false;
  simulate_rewind = true;
  assert(wait(failing, 8) == DOLPHIN_REJECTED && mixes == 1 && !submissions);
#ifdef DOLPHIN_AUDIO_PRODUCTION
  publication_trials();
#endif
}
