// SPDX-License-Identifier: GPL-2.0-or-later
#pragma once
#include "engine.h"

namespace dolphin_engine {
// A frontend may service audio between slices of a single admission wait.
// Only the serialized owner may resume it. Never yield to the command queue
// or sample input until poll returns DOLPHIN_OK.
class SlotWait {
public:
  static constexpr dolphin_status pending = -1;
  dolphin_status poll();

private:
  double deadline = 0;
};
}  // namespace dolphin_engine
