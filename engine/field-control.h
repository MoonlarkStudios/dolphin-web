// SPDX-License-Identifier: GPL-2.0-or-later
#pragma once
#include <atomic>

namespace dolphin_engine {
// One host submits fields and drains the CPU. Only the guest calls end_field.
// The queue counts the running field and at most one continuation. Zero
// credits alone never proves that the CPU has stopped.
class FieldControl {
public:
  enum class Drain { idle, stopped, busy, timed_out };

  // Set the policy before attaching the guest's video interrupt listener.
  void reset(bool allow_continuation) {
    allow_continuation_ = allow_continuation;
    credits_.store(0);
    stops_.store(0);
    observed_ = 0;
    state_ = State::boot;
  }

  bool booted() const { return state_ == State::idle || state_ == State::running; }
  bool full() const { return credits_.load() == 2; }

  // Competes with the guest spending its last credit. If that happened
  // first the host must finish the stop handshake before resuming.
  bool try_continue() {
    if (state_ != State::running) return false;
    unsigned running = 1;
    return credits_.compare_exchange_strong(running, 2);
  }

  // Called immediately before waking a stopped CPU. Synchronous renderers
  // always stop after one VI and do not use the continuation slot.
  bool start() {
    if (state_ != State::idle) return false;
    state_ = State::running;
    if (allow_continuation_) credits_.store(1);
    return true;
  }

  // The first VI during boot has no credit. Publish a stop only after
  // requesting the asynchronous break. Return true only if execution continues.
  template<class Break>
  bool end_field(Break request_break) {
    if (allow_continuation_ && credits_.load() != 0 && credits_.fetch_sub(1) == 2)
      return true;
    request_break();
    stops_.fetch_add(1, std::memory_order_release);
    return false;
  }

  bool stop_requested() const { return stops_.load(std::memory_order_acquire) != observed_; }

  // Boot has a separate wait because the guest may exit before the first VI.
  template<class Acknowledge>
  bool complete_boot(Acknowledge wait_idle) {
    if (state_ != State::boot || !stop_requested()) return false;
    state_ = State::draining;
    acknowledge(wait_idle);
    return true;
  }

  template<class Wait, class Acknowledge>
  Drain finish(Wait wait, Acknowledge wait_idle) {
    if (state_ == State::idle) return Drain::idle;
    if (state_ == State::timed_out) return Drain::timed_out;
    if (state_ != State::running) return Drain::busy;
    // The wait can service host jobs. Reject reentrant submissions while
    // draining, including after the guest has freed its continuation slot.
    state_ = State::draining;
    if (!wait([this] { return stop_requested(); })) {
      state_ = State::timed_out;
      return Drain::timed_out;
    }
    acknowledge(wait_idle);
    return Drain::stopped;
  }

  // Profiling builds can wait/notify on the slot address without polling.
  std::atomic<unsigned>& slot_signal() { return credits_; }

private:
  // A stop request only allows the host to begin waiting for the CPU to
  // leave the VI handler. The acknowledgement must block until it is idle.
  template<class Acknowledge>
  void acknowledge(Acknowledge wait_idle) {
    wait_idle();
    observed_ = stops_.load(std::memory_order_acquire);
    state_ = State::idle;
  }

  bool allow_continuation_ = false;
  std::atomic<unsigned> credits_{0};
  std::atomic<unsigned> stops_{0};
  unsigned observed_ = 0;  // host only
  enum class State { boot, idle, running, draining, timed_out };
  State state_ = State::boot;  // host only
};
}  // namespace dolphin_engine
