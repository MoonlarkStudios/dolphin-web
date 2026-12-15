// SPDX-License-Identifier: GPL-2.0-or-later
#include "../engine/field-control.h"
#include <cassert>
#include <chrono>
#include <future>
#include <thread>

using dolphin_engine::FieldControl;
using Drain = FieldControl::Drain;

static void unexpected() { assert(false); }
static constexpr auto no_wait = [](auto) { unexpected(); return false; };

static void await(std::future<void>& event) {
  assert(event.wait_for(std::chrono::seconds(5)) == std::future_status::ready);
}

static void boot(FieldControl& fields, bool direct) {
  fields.reset(direct);
  assert(!fields.booted() && !fields.stop_requested() && !fields.full());
  assert(fields.finish(no_wait, unexpected) == Drain::busy);
  assert(!fields.start() && !fields.try_continue() && !fields.complete_boot(unexpected));
  int breaks = 0;
  assert(!fields.end_field([&] { ++breaks; }));
  assert(breaks == 1 && fields.stop_requested() && !fields.booted());
  assert(fields.complete_boot([&] {
    assert(!fields.start() && !fields.complete_boot(unexpected));
    assert(fields.finish(no_wait, unexpected) == Drain::busy);
  }));
  assert(fields.booted() && !fields.stop_requested() && !fields.complete_boot(unexpected));
}

static void host_first(FieldControl& fields) {
  assert(fields.start() && !fields.start());
  assert(fields.try_continue() && fields.full() && !fields.try_continue());
  int breaks = 0, acks = 0;
  // A pause or save must drain both admitted fields, even when a slot opens.
  const auto drain = fields.finish([&](auto ready) {
    assert(!ready() && fields.end_field(unexpected));
    assert(!fields.full() && !ready());
    assert(!fields.try_continue() && fields.finish(no_wait, unexpected) == Drain::busy);
    assert(!fields.end_field([&] { ++breaks; }));
    return ready();
  }, [&] {
    assert(breaks == 1 && !fields.start());
    ++acks;
  });
  assert(drain == Drain::stopped && acks == 1 && !fields.stop_requested());
  assert(fields.finish(no_wait, unexpected) == Drain::idle);
}

static void guest_first(FieldControl& fields) {
  assert(fields.start());
  // Hold the guest inside Break between spending its credit and publishing
  // the stop. No sleeps or scheduler assumptions determine who wins.
  std::promise<void> entered, release, published, leave;
  auto committed = entered.get_future();
  auto unblock = release.get_future();
  auto stopped = published.get_future();
  auto exit_handler = leave.get_future();
  std::thread guest([&] {
    assert(!fields.end_field([&] {
      entered.set_value();
      await(unblock);
    }));
    published.set_value();
    await(exit_handler);
  });
  await(committed);
  assert(!fields.try_continue() && !fields.start());
  bool acknowledged = false;
  const auto drain = fields.finish([&](auto ready) {
    assert(!ready());
    release.set_value();
    await(stopped);
    return ready();
  }, [&] {
    // The stop has been published but the VI handler is still active.
    assert(!fields.start() && fields.stop_requested());
    leave.set_value();
    guest.join();
    acknowledged = true;
  });
  assert(drain == Drain::stopped && acknowledged && !fields.stop_requested());
}

static void timeout(FieldControl& fields) {
  assert(fields.start());
  assert(fields.finish([](auto ready) { return ready(); }, unexpected) == Drain::timed_out);
  assert(!fields.booted() && !fields.try_continue() && !fields.start());
  // A late stop cannot revive a timed-out session or satisfy the next boot.
  assert(!fields.end_field([] {}));
  assert(fields.finish(no_wait, unexpected) == Drain::timed_out);
}

int main() {
  FieldControl fields;
  boot(fields, true);
  host_first(fields);
  guest_first(fields);
  timeout(fields);
  boot(fields, false);
  assert(fields.start() && !fields.try_continue());
  assert(!fields.end_field([] {}));
  assert(fields.finish([](auto ready) { return ready(); }, [] {}) == Drain::stopped);
}
