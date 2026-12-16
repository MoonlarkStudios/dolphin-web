// SPDX-License-Identifier: GPL-2.0-or-later
#pragma once
#include <algorithm>
#include <cstdint>
#include <vector>

// The port appends every installed block to its WASM table. No guest code,
// address or table index leaves the worker. Only the census build counts hits.
namespace guest_census {
struct Shape {
  unsigned ops = 0, locals = 0, present = 0, loaded = 0;
};

struct Totals {
  std::uint64_t entries = 0, ops = 0, locals = 0, present = 0, loaded = 0;
  std::uint64_t skipped = 0, short_blocks = 0, hottest = 0;
  unsigned active = 0, errors = 0;
};

class Table {
  struct Slot {
    Shape shape;
    std::uint64_t hits = 0;
  };
  std::vector<Slot> slots;
  unsigned errors = 0;

public:
  static constexpr unsigned limit = 1 << 20;

  void install(unsigned handle, Shape shape) {
    if (!handle || handle >= limit || !shape.ops || shape.loaded > shape.present ||
        shape.present > 32 || shape.locals < 7 + shape.present || shape.locals > 27 + shape.present) {
      ++errors;
      return;
    }
    if (handle >= slots.size()) slots.resize(handle + 1);
    if (slots[handle].shape.ops) {
      ++errors;
      return;
    }
    slots[handle].shape = shape;
  }

  void enter(unsigned handle) {
    if (handle < slots.size() && slots[handle].shape.ops)
      ++slots[handle].hits;
    else
      ++errors;
  }

  // Blocks installed before restore and during warmup can still execute.
  void begin() {
    for (auto& slot : slots) slot.hits = 0;
  }

  Totals summarize() const {
    Totals total;
    total.errors = errors;
    for (const auto& [shape, hits] : slots) {
      if (!hits) continue;
      ++total.active;
      total.entries += hits;
      total.ops += hits * shape.ops;
      total.locals += hits * shape.locals;
      total.present += hits * shape.present;
      total.loaded += hits * shape.loaded;
      if (shape.loaded < shape.present) total.skipped += hits;
      if (shape.ops <= 8) total.short_blocks += hits;
      total.hottest = std::max(total.hottest, hits);
    }
    return total;
  }
};

inline thread_local Table table;
}  // namespace guest_census
