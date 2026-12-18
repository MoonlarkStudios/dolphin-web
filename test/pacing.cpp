// SPDX-License-Identifier: GPL-2.0-or-later
#include "../platform/field-clock.h"
#include "../emulatorjs/platform/pacing.h"
#include <cassert>
#include <cmath>
#include <initializer_list>

static void check_field_clock() {
  for (double fps : {50.0, 60000.0 / 1001, 72.0}) {
    for (int hz : {50, 60, 90, 120, 144}) {
      browser_field_clock clock{};
      unsigned total = 0;
      for (int i = 0; i < hz * 120; ++i) {
        const int due = browser_due_fields(&clock, i * 1000.0 / hz + (i % 2) * 0.4, fps);
        assert(due >= 0 && due <= BROWSER_MAX_TICKS);
        total += due;
      }
      assert(std::abs(total - 120 * fps) <= 1.0);
      assert(browser_due_fields(&clock, 180000, fps) == 1); // hidden for a minute
      assert(browser_due_fields(&clock, 180001, fps) == 0);
      assert(browser_due_fields(&clock, 180081, fps) == 2); // cap a short stall
      assert(browser_due_fields(&clock, 180082, fps) == 0);
      clock.active = false;
      assert(browser_due_fields(&clock, 180083, fps) == 1);
    }
  }
  // A 60 Hz animation source drifts through several decision boundaries
  // against NTSC. Callback jitter must not turn each crossing into a burst.
  for (double fps : {60.0, 60000.0 / 1001}) {
    browser_field_clock clock{};
    int fields = 0;
    for (int i = 0; i < 7200; ++i) {
      const int due = browser_due_fields(&clock, i * 1000.0 / 60 + (i % 2) * 2.0, fps);
      assert(due == 1 || (fps < 60 && due == 0));
      fields += due;
      assert(std::abs(fields - (i + 1) * fps / 60) < 1);
    }
  }
}

static void check_deadline_clock() {
  // Reproduce the original worker's deadlines, including a long stall.
  browser_deadline_clock baseline{};
  const double ntsc = 1001.0 / 60;
  auto next = [&](double now) { return browser_next_deadline(&baseline, now, ntsc, false); };
  assert(next(0) == ntsc);
  assert(next(17) == 2 * ntsc);
  assert(next(500) == 500);
  assert(next(504) > 516);
  baseline.active = false;
  assert(next(510) == 510 + ntsc);

  for (bool recovery : {false, true}) {
    // Ordinary jitter on a timer must not accumulate into drift.
    for (double period : {20.0, 1001.0 / 60, 1000.0 / 72}) {
      browser_deadline_clock clock{};
      for (int i = 0; i < 7200; ++i) {
        const double start = i * period + (i % 2) * 2;
        const double next = browser_next_deadline(&clock, start, period, recovery);
        assert(std::abs(next - (i + 1) * period) < 1e-6);
      }
      clock.active = false;
      assert(browser_next_deadline(&clock, 90, period, recovery) == 90 + period);
    }

    browser_deadline_clock clock{};
    auto advance = [&](double now) { return browser_next_deadline(&clock, now, 20, recovery); };
    assert(advance(0) == 20);
    assert(advance(45) == (recovery ? 40 : 45)); // five milliseconds late
    assert(advance(49) == (recovery ? 60 : 65));
    assert(advance(149) == (recovery ? 129 : 149)); // maximum short stall
    assert(advance(150) == (recovery ? 149 : 169));
    assert(advance(151) == (recovery ? 169 : 189)); // bounded catch-up
    assert(advance(252) == (recovery ? 272 : 252)); // gap over 100 ms
    assert(advance(0) == (recovery ? 20 : 272)); // clock rewind
    clock.active = false;
    assert(advance(3) == 23);
  }
}

static void check_audio_demand() {
  browser_audio_clock audio{};
  assert(browser_audio_frames(&audio, 801, 48000, 48000, 0, 0, 2816) == 1068);
  assert(audio.started && audio.reserve_ms == 0);
  assert(browser_audio_frames(&audio, 801, 48000, 48000, 1024, 0, 2816) == 801);
  assert(browser_audio_frames(&audio, 801, 48000, 48000, 2816, 0, 2816) == 534);
  assert(browser_audio_frames(&audio, 801, 48000, 48000, 480, 0, 512) == 801);
  assert(browser_audio_frames(&audio, 444, 32000, 48000, 1158, 0, 2816) == 444);
  audio = {};
  assert(browser_audio_frames(&audio, 960, 48000, 44100, 790, 0, 2560) == 960);
  // A partial packet cannot cover a late mix. Its frames are still real
  // and must not be requested again when calculating demand.
  auto control = audio;
  auto partial = browser_audio_frames(&audio, 960, 48000, 44100, 700, 200, 2560);
  auto empty = browser_audio_frames(&control, 960, 48000, 44100, 700, 0, 2560);
  assert(audio.reserve_ms == control.reserve_ms && audio.reserve_ms > 4 && partial < empty);
  for (int i = 0; i < 100; ++i)
    assert(browser_audio_frames(&audio, 960, 48000, 44100, 0, 0, 2560) == 1920);
  assert(audio.reserve_ms == 18);
  // Small devices still keep one packet free at maximum reserve.
  assert(browser_audio_frames(&audio, 960, 48000, 44100, 900, 0, 1280) == 640);
  for (int i = 0; i < 1000; ++i)
    browser_audio_frames(&audio, 960, 48000, 44100, 1024, 0, 2560);
  assert(audio.reserve_ms == 0);
  // A late field followed by several immediate writes can fill the queue.
  // A packet in flight is unavailable even if most of it has played.
  assert(browser_audio_fit(801, 48000, 48000, 1024, 10) == 801);
  assert(browser_audio_fit(801, 48000, 44100, 512, 71) == 480);
  assert(browser_audio_fit(801, 48000, 44100, 0, 200) == 0);
  for (int rate : {44100, 48000}) {
    browser_audio_clock burst{};
    int queued = 0, partial = 0;
    for (int i = 0; i < 10; ++i) {
      const auto desired = browser_audio_frames(&burst, 801, 48000, rate, queued, partial, 2560);
      const auto pull = browser_audio_fit(desired, 48000, rate, 2560 - queued, partial);
      const int output = partial + std::lround(pull * rate / 48000.0 * 1.005);
      queued += output / 256 * 256;
      partial = output % 256;
      assert(queued <= 2560);
      if (i == 9) assert(pull == 0);
    }
  }
}

static void check_low_water_refill() {
  // A 33 ms delay on the first NTSC callback at 44.1 kHz loses audio
  // with the ordinary three packets. Six complete packets cover it.
  browser_audio_clock startup{};
  const auto first = browser_audio_frames(&startup, 801, 48000, 44100, 0, 0, 2560);
  const auto fill = browser_audio_refill(&startup, first, 801, 48000, 44100, 0, 0, 2560);
  auto playable = [](unsigned request) { return request * 44100 / 48000 / 256 * 256; };
  assert(playable(first) == 768 && playable(fill) == 1536);
  assert(playable(first) < 1456 && playable(fill) >= 1456 && startup.reserve_ms == 0);
  // Below one field, an existing partial packet makes 1160 new frames
  // enough to queue five complete packets before a second deadline.
  assert(browser_audio_refill(&startup, 1068, 801, 48000, 48000, 500, 120, 2816) == 1160);
  assert(browser_audio_refill(&startup, 1068, 801, 48000, 48000, 801, 0, 2816) == 1068);
  assert(browser_audio_refill(&startup, 1068, 801, 48000, 48000, 0, 0, 1536) == 1280);
  assert(browser_audio_refill(&startup, 801, 801, 48000, 48000, 0, 0, 512) == 801);
  assert(browser_audio_refill(&startup, 801, 801, 0, 48000, 0, 0, 2816) == 801);
  assert(browser_audio_refill(&startup, 801, 801, 48000, 0, 0, 0, 2816) == 801);

  for (int rate : {44100, 48000}) {
    for (unsigned nominal : {800u, 801u, 960u}) {
      // Vary packet phase and queue lead independently across the
      // recovery threshold, including a settled high reserve.
      for (int lead = 0; lead <= 1024; ++lead) {
        for (int partial = 0; partial < 256; ++partial) {
          browser_audio_clock clock{lead % 2 ? 18.0 : 0.0, true};
          const auto base = browser_audio_frames(&clock, nominal, 48000, rate, lead, partial, 2560);
          const auto trial = browser_audio_refill(&clock, base, nominal, 48000, rate, lead, partial, 2560);
          if (trial == base) continue;
          assert(trial > base && lead * 48000 < int(nominal) * rate);
          const int output = int(trial) * rate / 48000 + partial;
          const int less = (int(trial) - 1) * rate / 48000 + partial;
          assert(output % 256 == 0 && less < output);
          const int covered = lead + output;
          const int target = browser_audio_target(&clock, rate, 2560);
          assert(covered <= target && covered <= 2560 - 256);
          const int two = (2 * int(nominal) * rate + 47999) / 48000;
          assert(covered >= two || covered + 256 > target);
          assert(covered < two + 256);
        }
      }
    }
  }
}

// Delay a callback by one full field every second, then catch up on the
// next callback. Only whole packets are playable. Model a simple resampler
// here, and exercise the real one in the browser stability runs.
static void check_delivery(int rate, int fps) {
  browser_audio_clock audio{};
  int scheduled = 0, partial = 0, last = 0;
  for (int i = 0; i < 120 * fps; ++i) {
    const int delayed = i % fps == fps / 2 ? 1 : 0;
    const int elapsed = (i + delayed) * rate / fps;
    scheduled -= elapsed - last;
    last = elapsed;
    if (i > 3 * fps) assert(scheduled >= 0); // allow the reserve to settle
    if (scheduled < 0) scheduled = 0;
    const unsigned nominal = 48000 / fps;
    const unsigned demand = browser_audio_frames(&audio, nominal, 48000, rate, scheduled, partial, 5120);
    assert(demand >= nominal - nominal / 3 && demand <= 2 * nominal);
    if (scheduled >= rate / (2 * fps)) assert(demand <= nominal + nominal / 3);
    const int frames = partial + std::lround(demand * rate / 48000.0);
    scheduled += frames / 256 * 256;
    partial = frames % 256;
    assert(scheduled < rate * 64 / 1000);
  }
}

int main() {
  check_field_clock();
  check_deadline_clock();
  check_audio_demand();
  check_low_water_refill();
  for (int rate : {44100, 48000})
    for (int fps : {50, 60})
      check_delivery(rate, fps);
}
