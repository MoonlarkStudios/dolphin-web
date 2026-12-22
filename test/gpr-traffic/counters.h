// SPDX-License-Identifier: GPL-2.0-or-later
#pragma once
#include <cassert>
#include <cstdint>

namespace guest_gpr {
// The translator embeds a bin address in each generated increment. The CPU
// thread alone updates the bins, resets them after warmup and reads them
// after the final field. Volatile makes the separately compiled writes
// visible here. No PC or per-site allocation survives in the histogram.
struct Totals {
  std::uint64_t count = 0, first = 0, second = 0, third = 0;
};

class Histogram {
  static constexpr unsigned width = 33;  // population counts of 32-bit masks
  alignas(8) volatile std::uint64_t bins[width][width][width]{};

public:
  volatile std::uint64_t& at(unsigned a, unsigned b, unsigned c) {
    assert(a < width && b < width && c < width);
    return bins[a][b][c];
  }

  void clear() {
    for (auto& plane : bins)
      for (auto& row : plane)
        for (auto& count : row) count = 0;
  }

  Totals sum() const {
    Totals result;
    for (unsigned a = 0; a < width; ++a) {
      for (unsigned b = 0; b < width; ++b) {
        for (unsigned c = 0; c < width; ++c) {
          const std::uint64_t count = bins[a][b][c];
          if (!count) continue;
          result.count += count;
          result.first += count * a;
          result.second += count * b;
          result.third += count * c;
        }
      }
    }
    return result;
  }
};

inline Histogram entries[2], edges[2];

inline volatile std::uint64_t& entry(bool memory, unsigned loads, unsigned firstWrite,
                                    unsigned proven) {
  return entries[memory].at(loads, firstWrite, proven);
}

inline volatile std::uint64_t& edge(bool memory, unsigned dirty, unsigned reloads,
                                   unsigned overwritten) {
  return edges[memory].at(dirty, reloads, overwritten);
}

inline void begin() {
  for (auto& histogram : entries) histogram.clear();
  for (auto& histogram : edges) histogram.clear();
}

inline void report() {
  for (unsigned memory = 0; memory < 2; ++memory) {
    const auto a = entries[memory].sum();
    const auto b = edges[memory].sum();
    EM_ASM({
      if (!$0) globalThis.dolphinRegions.gpr = ({entries:[], edges:[]});
      globalThis.dolphinRegions.gpr.entries[$0] = ({count:$1, loads:$2, firstWrite:$3, proven:$4});
      globalThis.dolphinRegions.gpr.edges[$0] = ({count:$5, dirty:$6, reloads:$7, overwritten:$8});
    }, int(memory), double(a.count), double(a.first), double(a.second), double(a.third),
       double(b.count), double(b.first), double(b.second), double(b.third));
  }
}
}  // namespace guest_gpr
