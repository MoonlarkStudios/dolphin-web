// SPDX-License-Identifier: GPL-2.0-or-later
#include "engine.h"
#include "control.h"
#include "field-control.h"
#include "port.h"
#include "slot-wait.h"
#include <cstdio>

namespace {
using dolphin_engine::FieldControl;
namespace port = dolphin_engine::port;
using port::Operation;
using port::Wait;

enum class Phase { cold, initialized, running, stalled, retired };
Phase phase = Phase::cold;
FieldControl fields;
bool busy, webgpu;

// Pumping proxies or yielding to the worker can reenter the host. Hold this
// reservation across the entire command, including temporary file cleanup.
struct Command {
  Command() { busy = true; }
  ~Command() { busy = false; }
};

dolphin_status available() {
  if (busy) return DOLPHIN_BUSY;
  if (phase == Phase::retired) return DOLPHIN_RETIRED;
  return DOLPHIN_OK;
}

dolphin_status playable() {
  if (auto status = available()) return status;
  if (phase == Phase::stalled) return DOLPHIN_FIELD_TIMEOUT;
  return phase == Phase::running ? DOLPHIN_OK : DOLPHIN_REJECTED;
}

template<class Predicate>
bool wait_until(Predicate ready, Wait reason, double end) {
  do {
    if (port::now_ms() >= end) return false;
    port::pump();
    port::pause(reason, fields);
  } while (!ready());
  return true;
}

template<class Predicate>
bool wait_for(Predicate ready, Wait reason, int seconds) {
  return ready() || wait_until(ready, reason, port::now_ms() + seconds * 1000);
}

dolphin_status stall() {
  phase = Phase::stalled;
  return DOLPHIN_FIELD_TIMEOUT;
}

dolphin_status drain() {
  using Drain = FieldControl::Drain;
  auto result = fields.finish([](auto ready) { return wait_for(ready, Wait::field, 10); },
                              port::acknowledge);
  if (result == Drain::busy) return DOLPHIN_BUSY;
  if (result == Drain::timed_out) return stall();
  if (result == Drain::stopped) port::pump();
  return DOLPHIN_OK;
}

dolphin_status control(Operation action, const char* path = nullptr) {
  const int id = port::request(action, path, webgpu);
  if (id <= 0) return DOLPHIN_REJECTED;
  const auto result = dolphin_control::await_result([&] { return port::result(id); },
      [](auto done) { return wait_for(done, Wait::control, 65); });
  if (result == dolphin_control::Outcome::stuck) {
    phase = Phase::retired;
    port::abandon(id);
    return DOLPHIN_CONTROL_TIMEOUT;
  }
  return result == dolphin_control::Outcome::applied ? DOLPHIN_OK : DOLPHIN_REJECTED;
}

// Stop also applies to an accepted boot that never reached the first VI,
// and to a guest that did not acknowledge its last field.
dolphin_status stop() {
  const auto result = control(Operation::stop);
  if (result != DOLPHIN_OK) {
    phase = Phase::retired;
    return result == DOLPHIN_CONTROL_TIMEOUT ? result : DOLPHIN_RETIRED;
  }
  port::detach();
  phase = Phase::initialized;
  return DOLPHIN_OK;
}

struct TemporaryFile {
  const char* path = port::state_path();
  TemporaryFile() { std::remove(path); }
  ~TemporaryFile() {
    // A timed out CPU job can still read or write this file.
    if (phase != Phase::retired) std::remove(path);
  }
};
}  // namespace

dolphin_status dolphin_engine_enable_webgpu(uint32_t features) {
  if (auto status = available()) return status;
  if (phase != Phase::cold || webgpu) return DOLPHIN_REJECTED;
  Command command;
  webgpu = port::enable_webgpu(features);
  return webgpu ? DOLPHIN_OK : DOLPHIN_REJECTED;
}

dolphin_status dolphin_engine_init(uint32_t abi) {
  if (auto status = available()) return status;
  if (abi != DOLPHIN_ENGINE_ABI) return DOLPHIN_REJECTED;
  if (phase == Phase::initialized) return DOLPHIN_OK;
  if (phase != Phase::cold) return DOLPHIN_REJECTED;
  Command command;
  if (!port::initialize(webgpu)) return DOLPHIN_REJECTED;
  phase = Phase::initialized;
  return DOLPHIN_OK;
}

dolphin_status dolphin_engine_boot(const char* path, uint32_t queued, dolphin_game* game) {
  if (auto status = available()) return status;
  if (phase != Phase::initialized || !path || !*path || !game) return DOLPHIN_REJECTED;
  Command command;
  dolphin_game mounted{};
  if (!port::mount(path, mounted)) return DOLPHIN_REJECTED;
  fields.reset(queued != 0);
  if (!port::boot(path, fields)) {
    port::detach();
    return DOLPHIN_REJECTED;
  }
  // A malformed disc can pass the header check but exit before the first VI.
  const auto finished = [] { return fields.stop_requested() || !port::running(); };
  if (!wait_for(finished, Wait::boot, 30) || !port::running() ||
      !fields.complete_boot(port::acknowledge)) {
    const auto result = stop();
    return result == DOLPHIN_OK ? DOLPHIN_BOOT_FAILED : result;
  }
  *game = mounted;
  phase = Phase::running;
  return DOLPHIN_OK;
}

uint32_t dolphin_engine_ready() { return playable() == DOLPHIN_OK; }

dolphin_status dolphin_engine_stop() {
  if (auto status = available()) return status;
  if (phase != Phase::running && phase != Phase::stalled) return DOLPHIN_REJECTED;
  Command command;
  // Even when a VI timed out, Stop is the last opportunity for clean teardown.
  const auto drained = drain();
  const auto stopped = stop();
  return stopped == DOLPHIN_OK && drained == DOLPHIN_FIELD_TIMEOUT ? DOLPHIN_STOPPED_LATE : stopped;
}

dolphin_status dolphin_engine_wait_slot(uint32_t* was_full) {
  if (auto status = playable()) return status;
  Command command;
  const bool full = fields.full();
  if (was_full) *was_full = full;
  if (full && !wait_for([] { return !fields.full(); }, Wait::slot, 10)) return stall();
  return DOLPHIN_OK;
}

dolphin_status dolphin_engine::SlotWait::poll(uint32_t* was_full) {
  if (auto status = playable()) return status;
  Command command;
  const bool full = fields.full();
  if (was_full) *was_full = full;
  if (full) {
    const double now = port::now_ms();
    if (!deadline) deadline = now + 10000;
    const double until = now + 8 < deadline ? now + 8 : deadline;
    if (!wait_until([] { return !fields.full(); }, Wait::slot, until)) {
      if (port::now_ms() < deadline) return pending;
      deadline = 0;
      return stall();
    }
  }
  deadline = 0;
  return DOLPHIN_OK;
}

dolphin_status dolphin_engine_continue() {
  if (auto status = playable()) return status;
  Command command;
  if (fields.full()) return DOLPHIN_BUSY;
  if (fields.try_continue()) {
    port::pump();
    return DOLPHIN_OK;
  }
  if (auto status = drain()) return status;
  return DOLPHIN_IDLE;
}

dolphin_status dolphin_engine_start() {
  if (auto status = playable()) return status;
  Command command;
  if (!fields.start()) return DOLPHIN_BUSY;
  port::resume();
  return DOLPHIN_OK;
}

dolphin_status dolphin_engine_drain() {
  if (auto status = playable()) return status;
  Command command;
  return drain();
}

dolphin_status dolphin_engine_pad(uint32_t index, const dolphin_pad* pad, uint32_t sequence) {
  if (auto status = playable()) return status;
  if (!pad || index >= 4) return DOLPHIN_REJECTED;
  Command command;
  return port::pad(index, *pad, sequence) ? DOLPHIN_OK : DOLPHIN_REJECTED;
}

dolphin_status dolphin_engine_frame(dolphin_frame* image) {
  if (auto status = playable()) return status;
  if (!image) return DOLPHIN_REJECTED;
  Command command;
  if (auto status = drain()) return status;
  port::frame(*image);
  return DOLPHIN_OK;
}

dolphin_status dolphin_engine_mix(int16_t* pcm, uint32_t frames, uint32_t* written) {
  if (auto status = playable()) return status;
  if (!pcm || !written) return DOLPHIN_REJECTED;
  Command command;
  return port::mix(pcm, frames, *written) ? DOLPHIN_OK : DOLPHIN_REJECTED;
}

dolphin_status dolphin_engine_reset_pressed(uint32_t* pressed) {
  if (auto status = playable()) return status;
  if (!pressed) return DOLPHIN_REJECTED;
  Command command;
  if (auto status = drain()) return status;
  *pressed = port::reset_pressed();
  return DOLPHIN_OK;
}

dolphin_status dolphin_engine_reset() {
  if (auto status = playable()) return status;
  Command command;
  if (auto status = drain()) return status;
  return port::reset() ? DOLPHIN_OK : DOLPHIN_REJECTED;
}

dolphin_status dolphin_engine_save(uint8_t* bytes, uint32_t capacity, uint32_t* written) {
  if (auto status = playable()) return status;
  if (!bytes || !capacity || !written) return DOLPHIN_REJECTED;
  Command command;
  *written = 0;
  if (auto status = drain()) return status;
  TemporaryFile temp;
  if (auto status = control(Operation::save, temp.path)) return status;
  auto* file = std::fopen(temp.path, "rb");
  if (!file) return DOLPHIN_REJECTED;
  const auto count = std::fread(bytes, 1, capacity, file);
  const bool valid = count && std::fgetc(file) == EOF && !std::ferror(file);
  if (std::fclose(file) != 0 || !valid) return DOLPHIN_REJECTED;
  *written = static_cast<uint32_t>(count);
  return DOLPHIN_OK;
}

dolphin_status dolphin_engine_load(const uint8_t* bytes, uint32_t length) {
  if (auto status = playable()) return status;
  if (!bytes || !length) return DOLPHIN_REJECTED;
  Command command;
  if (auto status = drain()) return status;
  TemporaryFile temp;
  auto* file = std::fopen(temp.path, "wb");
  if (!file) return DOLPHIN_REJECTED;
  const bool wrote = std::fwrite(bytes, 1, length, file) == length;
  if (std::fclose(file) != 0 || !wrote) return DOLPHIN_REJECTED;
  if (auto status = control(Operation::load, temp.path)) return status;
  // CPU and frontend are quiescent until this command releases the engine.
  port::discard_queued_audio();
  return DOLPHIN_OK;
}
