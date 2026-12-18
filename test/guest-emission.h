// SPDX-License-Identifier: GPL-2.0-or-later
#pragma once
#include <cstdint>

namespace guest_emission {
// Count output on the guest CPU only. Never keep generated code, guest
// addresses or block identities. Warmup and measurement use separate deltas.
struct Counts {
  std::uint64_t modules = 0, ops = 0, bytes = 0, body = 0, gprs = 0;
};
inline thread_local Counts counts;

inline void record(unsigned ops, unsigned bytes, unsigned body, const bool (&present)[32]) {
  ++counts.modules;
  counts.ops += ops;
  counts.bytes += bytes;
  counts.body += body;
  for (bool used : present) counts.gprs += used;
}
}  // namespace guest_emission
