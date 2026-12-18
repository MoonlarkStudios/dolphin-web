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

void seed(unsigned windows) {
  mp::begin_epoch();
  cursor = 2;
  for (auto& fifo : mp::fifos) {
    fifo.mixing(48000);
    // First two publications can contain input predating the restore.
    for (unsigned i = 0; i < windows + 2; ++i) fifo.publish(i);
    fifo.advance(2);
  }
}

bool dispatch(void (*fn)(void*), void* data) {
  assert(!inside_poll && !on_browser);
  ++proxies;
  if (reject) return false;
  on_browser = true;
  fn(data);
  on_browser = false;
  return true;
}

size_t batch(const int16_t* pcm, size_t count) {
  assert(on_browser && !inside_poll && count == packet);
  assert(pcm[0] == 41 && pcm[2 * count - 1] == -17);
  ++submissions;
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
  const auto status = trial.admit(admission, &full, host, batch, [] { return elapsed; });
  assert(full == (slices != 0) && (status == DOLPHIN_REJECTED || polls == slices + 1));
  return status;
}
}  // namespace

extern "C" unsigned DolphinGuestServiceFrames(unsigned budget) {
  assert(on_browser && !inside_poll && budget > 0 && budget <= 384);
  return packet <= budget ? packet : 0;
}

dolphin_status dolphin_engine_mix(int16_t* pcm, uint32_t n, uint32_t* written) {
  assert(!inside_poll && on_browser && n == packet && n == 256);
  ++mixes;
  for (auto& fifo : mp::fifos) {
    fifo.consume(cursor);
    if (simulate_rewind) fifo.consume(cursor);
    fifo.consume(cursor + 1);
    fifo.advance(cursor + 2);
  }
  cursor += 2;
  pcm[0] = 41;
  pcm[2 * n - 1] = -17;
  *written = n;
  return DOLPHIN_OK;
}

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
  assert(!service::request(0) && !service::request(3) && !service::report());
  assert(service::request(2) && !service::request(1) && !s.active);
  service::restore();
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
}
