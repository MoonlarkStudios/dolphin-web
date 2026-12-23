// SPDX-License-Identifier: GPL-2.0-or-later
// Exercise the actual worker credit ledger and driver on one fake clock.
#include "worker-service.h"
#define DOLPHIN_GUEST_SERVICE
extern "C" {
#include "openal-fixture.h"
}

dolphin_status dolphin_engine_mix(int16_t*, uint32_t n, uint32_t* mixed) {
  *mixed = n;
  return DOLPHIN_OK;
}

// The ordinary callback at each VI observes real OpenAL capacity. Pass
// through the staged driver to catch fit-before-debit and double correction.
static unsigned demand(unsigned nominal) { return Browser_AudioDemand(nominal, 48000); }

static int converted_output;
static size_t batch(const int16_t*, size_t n) {
  const auto output = converted_output ? converted_output : static_cast<int>(n);
  assert(browser_accept_audio(output * 4));
  const auto filled = browser_output->tmpbuf_ptr / 4 + output;
  browser_output->res_ptr -= filled / 256;
  browser_output->tmpbuf_ptr = filled % 256 * 4;
  return n;
}

static void compare(int lead, int partial, int elapsed, unsigned expected, int slots = 12,
                    int rate = 48000, int converted = 0) {
  al_t device{};
  browser_output = &device;
  device.source = 1;
  device.rate = rate;
  device.num_buffers = slots;
  device.res_ptr = slots - (lead + 255) / 256;
  device.tmpbuf_ptr = partial * 4;
  played = (slots - device.res_ptr) * 256 - lead;
  audio_clock = {0, true};
  audio_stats = {};
  auto baseline = audio_clock;
  const auto planned = browser_audio_frames(&baseline, 800, 48000, rate,
      std::max(0, lead - elapsed), partial, slots * 256);

  worker_service::Trial trial;
  converted_output = converted;
  assert(trial.pull(batch, trial.limit) && trial.prepaid);
  assert(!audio_clock.reserve_ms && trial.prepaid <= planned);
#ifdef DOLPHIN_AUDIO_PRODUCTION
  const bool completed = partial + static_cast<int>(converted ? converted : trial.frames) >= 256;
  assert(trial.packets == completed && trial.withoutPacket == !completed);
  ++packet_errors;
  assert(DolphinGuestServicePackets() == -1);
#endif
  played += elapsed;
  const unsigned rest = trial.field_frames(800, demand);
  assert(rest + trial.frames == expected);
  if (rate == 48000) assert(trial.frames == 256 - static_cast<unsigned>(partial));
  assert(!trial.prepaid && trial.debited == trial.frames && !service.credit);
  assert(audio_clock.reserve_ms == baseline.reserve_ms);
  assert(expected == trial.frames + browser_audio_fit(planned - trial.frames, 48000, rate,
      device.res_ptr * 256, device.tmpbuf_ptr / 4));
  assert(audio_stats.added + 800 == expected + audio_stats.trimmed);
  browser_output = nullptr;
}

int main() {
  compare(650, 0, 0, 1066);      // Service raises lead above a field.
  compare(300, 0, 0, 1600);      // ... and above the half-field recovery threshold.
  compare(650, 0, 300, 1600);    // Clock advanced before admission.
  compare(300, 96, 380, 1600);   // Playback reached a packet completed from a partial.
  compare(300, 96, 556, 1600);   // The entire service packet played.
  compare(450, 0, 0, 512, 4);   // Fit only unpaid frames into the final slot.
  compare(300, 0, 0, 1600, 12, 44100, 255); // Still staged after resampling.
  compare(300, 0, 0, 1600, 12, 44100, 257); // One packet and a partial.
}
