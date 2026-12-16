// SPDX-License-Identifier: GPL-2.0-or-later
#pragma once
#include <array>
#include <cstdint>
#include <vector>

namespace guest_frame {
// Block-local numbering. Local 0 is the state pointer and 1..7 are
// fixed scratch locals used directly by the pinned emitter. Assign all
// other slots in first-use order, before emitting any local.get/set/tee.
class Layout {
  using Byte = std::uint8_t;

  std::array<Byte, 32> gprs{};
  std::array<Byte, 16> scalars{};
  std::array<Byte, 4> vectors{};
  Byte next = 8;

  // WASM declares runs of equal types. Even if every slot starts a new
  // run, both the group count and each run length fit in one LEB byte.
  std::array<Byte, 9 + 2 * (32 + 16 + 4)> header{4, 3, 0x7f, 2, 0x7e, 1, 0x7c, 1, 0x7f};

  unsigned reserve(Byte& slot, Byte type) {
    if (!slot) {
      Byte& runs = header[0];
      if (header[2 * runs] != type) {
        ++runs;
        header[2 * runs] = type;
      }
      ++header[2 * runs - 1];
      slot = next++;
    }
    return slot;
  }

public:
  unsigned count() const { return next - 1; }  // Excludes the state pointer parameter.
  unsigned gpr(unsigned n) { return reserve(gprs[n], 0x7f); }
  unsigned fp(unsigned n) { return reserve(scalars[n], 0x7c); }
  unsigned simd(unsigned n) { return reserve(vectors[n], 0x7b); }
  void prepend(std::vector<Byte>& body) const {
    body.insert(body.begin(), header.begin(), header.begin() + 1 + 2 * header[0]);
  }
};
}  // namespace guest_frame
