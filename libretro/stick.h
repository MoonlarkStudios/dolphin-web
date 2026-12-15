// SPDX-License-Identifier: GPL-2.0-or-later
#pragma once
#include <algorithm>
#include <cmath>

namespace dolphin_input {
struct Stick { int x, y; };

// Same octagonal gate and radii as the pinned player's src/input.js.
// RetroArch has already applied its dead zone and uses positive Y down.
inline Stick stick(int x, int y, bool c_stick) {
  if (!x && !y) return {128, 128};
  const int major = std::max(std::abs(x), std::abs(y));
  const int minor = std::min(std::abs(x), std::abs(y));
  const double travel = std::min(1.0, std::hypot(x, y) / 32767);
  const double scale = travel * 127 * (c_stick ? 0.7221375 : 0.7937125) /
                       (major + (std::sqrt(2.0) - 1) * minor);
  return {int(std::round(128 + x * scale)), int(std::round(128 - y * scale))};
}
}
