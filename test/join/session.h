// SPDX-License-Identifier: GPL-2.0-or-later
#pragma once
#include "emit.h"
#include "select.h"
#include <memory>

namespace guest_join {
// Only the measured window varies. All modes train, install and enter
// joined paths during warmup, using the same compiled scanner.
enum class Policy : unsigned { Execute, Lookup, Track, Idle };
inline thread_local std::uint64_t helper_serial;

struct Plan {
  std::array<unsigned, 4> handles;
  unsigned fn;
};
struct Counts {
  std::uint64_t attempts = 0, full = 0, stops = 0, halts = 0, inside = 0, barriers = 0;
  std::uint64_t bypassed = 0;
};

// One direct replay per worker. Learn from the restored scene only, but allow
// it to reuse complete blocks compiled before restore. Handles are append-only.
struct Session {
  static constexpr unsigned maxPlans = 128;
  static constexpr unsigned maxBytes = 64 * 1024 * 1024;
  bool collecting = true, training = false;
  Body pending;
  std::array<int, 17> functions{};
  Selector selector;
  std::vector<std::unique_ptr<Body>> bodies;
  unsigned retained = 0;
  unsigned captured = 0, denied = 0;
  std::uint64_t missing = 0, untracked = 0;
  std::vector<unsigned char> slots;
  std::vector<Plan> plans;
  unsigned rejected = 0, bytes = 0, skipped = 0;
  double compileMs = 0;
  Counts counts;
  Policy policy = Policy::Execute;
  std::uint64_t warmAttempts = 0, initialHelpers = 0;

  void begin_measurement(Policy selected) {
    warmAttempts = counts.attempts;
    counts = {};
    initialHelpers = helper_serial;
    policy = selected;
  }

  std::uint64_t helpers() const { return helper_serial - initialHelpers; }

  void restore() {
    if (!collecting) *this = Session{};
    selector = {};
    training = true;
  }

  void retain(unsigned handle) {
    if (!collecting || pending.ops.empty()) return;
    if (!handle || handle >= Selector::limit) {
      ++denied;
      return;
    }
    if (handle < bodies.size() && bodies[handle]) return;
    auto size = sizeof(Body) + pending.types.capacity() + pending.imports.capacity() +
                pending.locals.capacity() + pending.ops.capacity();
    for (const auto& load : pending.loads) size += load.capacity();
    if (size > maxBytes - retained) {
      ++denied;
      return;
    }
    if (handle >= bodies.size()) bodies.resize(handle + 1);
    retained += size;
    bodies[handle] = std::make_unique<Body>(std::move(pending));
  }

  void observe(unsigned source, unsigned target) {
    if (!source || !target) return;
    if (source < bodies.size() && bodies[source] && target < bodies.size() && bodies[target])
      selector.observe(source, target);
    else
      ++missing;
  }

  template<class Installer>
  void freeze(Installer install) {
    if (!training) return;
    training = collecting = false;
    for (const auto& path : selector.choose(maxPlans)) {
      const auto& h = path.handles;
      const auto module = emit({bodies[h[0]].get(), bodies[h[1]].get(),
                                bodies[h[2]].get(), bodies[h[3]].get()}, 4);
      const int fn = module.bytes.empty() ? 0 : install(module.bytes);
      if (fn <= 0) {
        ++rejected;
        continue;
      }
      bytes += module.bytes.size();
      skipped += module.skipped;
      plans.push_back({h, static_cast<unsigned>(fn)});
      if (h[0] >= slots.size()) slots.resize(h[0] + 1);
      slots[h[0]] = static_cast<unsigned char>(plans.size());
    }
    captured = retained;
    untracked = selector.untracked();
    selector = {};
    bodies.clear();
    bodies.shrink_to_fit();
    pending = {};
    retained = 0;
  }

  const Plan* lookup(unsigned handle) const {
    return handle < slots.size() && slots[handle] ? &plans[slots[handle] - 1] : nullptr;
  }
};

inline thread_local Session session;
inline void mark_helper() {
  // Idle is selected after training and can never enter a joined path.
  if (session.policy != Policy::Idle) ++helper_serial;
}
}  // namespace guest_join
