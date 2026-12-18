// SPDX-License-Identifier: GPL-2.0-or-later
// One worker owns one module for its entire lifetime. JS only sees scalar
// arguments and byte buffers, never pointers into a C struct or a guest.
#include "../engine/engine.h"
#include "../engine/guest-clock.h"
#ifdef DOLPHIN_GUEST_MIXER
#include "mixer-provenance.h"
#endif
#include "../platform/field-clock.h"
#include <emscripten/emscripten.h>
#ifdef DOLPHIN_GUEST_PROFILE
#include "../engine/slot-wait.h"
#include "guest-trace.h"
#endif

extern "C" uint32_t GetLastLoadedCoreTicksHigh();
extern "C" uint32_t GetLastLoadedCoreTicksLow();

namespace {
dolphin_game game{};
browser_deadline_clock clock_state{};
int16_t samples[2048 * 2];
uint32_t count;
}

#define ENTRY extern "C" EMSCRIPTEN_KEEPALIVE
ENTRY int browser_init(uint32_t features) {
  if (auto status = dolphin_engine_enable_webgpu(features)) return status;
  return dolphin_engine_init(DOLPHIN_ENGINE_ABI);
}

ENTRY int browser_boot(const char* path) { return dolphin_engine_boot(path, 1, &game); }
ENTRY const char* browser_id() { return game.id; }
ENTRY double browser_ticks() { return static_cast<double>(dolphin_engine::guest_clock.read()); }
// Negative scheduled time starts a new timeline after a control command.
// A turn grants no credit. The worker must still wait for a slot and step.
ENTRY double browser_deadline(double now, double scheduled, [[maybe_unused]] double requested) {
  if (scheduled < 0) clock_state.active = false;
#ifdef DOLPHIN_GUEST_PROFILE
  guest_trace::admit(scheduled, requested);
  const bool recover = guest_trace::recovery;
#else
  constexpr bool recover = false;
#endif
  return browser_next_deadline(&clock_state, now, game.pal ? 20.0 : 1001.0 / 60, recover);
}
ENTRY int browser_wait() { return dolphin_engine_wait_slot(nullptr); }
#ifdef DOLPHIN_GUEST_PROFILE
ENTRY int browser_wait_slice() {
  static dolphin_engine::SlotWait wait;
  return wait.poll();
}
#endif
ENTRY int browser_pad(uint32_t port, uint32_t sequence, uint32_t connected, uint32_t buttons,
                      int x, int y, int cx, int cy, int l, int r, int a, int b) {
  const dolphin_pad pad{connected, buttons, x, y, cx, cy, l, r, a, b};
  return dolphin_engine_pad(port, &pad, sequence);
}

ENTRY int browser_step() {
  const auto status = dolphin_engine_continue();
  return status == DOLPHIN_IDLE ? dolphin_engine_start() : status;
}

ENTRY int browser_drain() { return dolphin_engine_drain(); }
ENTRY int browser_stop() { return dolphin_engine_stop(); }
ENTRY int16_t* browser_samples() { return samples; }
ENTRY uint32_t browser_count() { return count; }
ENTRY int browser_mix(uint32_t frames) {
  if (frames > 2048) return DOLPHIN_REJECTED;
  return dolphin_engine_mix(samples, frames, &count);
}
ENTRY int browser_save(uint8_t* bytes, uint32_t capacity) {
  return dolphin_engine_save(bytes, capacity, &count);
}
ENTRY int browser_load(const uint8_t* bytes, uint32_t length) {
  const auto status = dolphin_engine_load(bytes, length);
  if (status != DOLPHIN_OK) return status;
  // The CPU is still stopped. The first step only admits a field, so
  // samples before that field finishes must already see the new timeline.
  const uint64_t high = GetLastLoadedCoreTicksHigh();
  dolphin_engine::guest_clock.publish((high << 32) | GetLastLoadedCoreTicksLow());
#ifdef DOLPHIN_GUEST_MIXER
  mixer_provenance::begin_epoch();
#endif
  return DOLPHIN_OK;
}
#ifdef DOLPHIN_GUEST_MIXER
ENTRY uint32_t browser_audio_counter(unsigned fifo, unsigned metric) {
  return mixer_provenance::counter(fifo, metric);
}
ENTRY double browser_audio_depth(unsigned fifo) {
  const auto& channels = mixer_provenance::fifos;
  return fifo < channels.size() ? channels[fifo].queued_ms() : -1;
}
#endif
