// SPDX-License-Identifier: GPL-2.0-or-later
#pragma once

#include <cstdint>

// Both probes advance once at VI end and call poll() on every port 0
// serial query. Repeated polls in one field must count separately.
namespace guest_replay {
constexpr unsigned warmup = 300, period = 240, periods = 6;

struct Pad {
  bool a;
  std::uint8_t x;
};

struct Sequence {
  unsigned field = 0, polls = 0;
  std::uint32_t hash = 2166136261u;

  Pad poll() {
    // Quantize the 4 s movement in measure-canvas.mjs to NTSC VI fields.
    const bool a = field >= warmup + 18;
    const unsigned phase = a ? (field - warmup) % period : 0;
    const int x = phase < 18 || phase >= 174 ? 0 : phase < 57 || phase >= 135 ? 1 : -1;
    const Pad pad{a, static_cast<std::uint8_t>(128 + x * 101)};
    ++polls;
    // Preserve the browser mask (A = 1) independently of Dolphin's PAD_BUTTON_A.
    const std::uint32_t words[] = {field, a, pad.x};
    for (auto word : words)
      hash = (hash ^ word) * 16777619u;
    return pad;
  }
};
}  // namespace guest_replay
