// SPDX-License-Identifier: GPL-2.0-or-later
// Link the production command layer against a deterministic guest and clock.
#include "../engine/engine.h"
#include "../engine/field-control.h"
#include "../engine/guest-clock.h"
#include "../engine/port.h"
#include "../engine/slot-wait.h"
#include <cassert>
#include <cstring>
#include <filesystem>
#include <fstream>

extern "C" void boot_from_c(uint32_t queued);
extern "C" int browser_load(const uint8_t*, uint32_t);
extern "C" int browser_step();
extern "C" double browser_ticks();

static uint64_t restored_ticks;
extern "C" uint32_t GetLastLoadedCoreTicksHigh() { return restored_ticks >> 32; }
extern "C" uint32_t GetLastLoadedCoreTicksLow() { return static_cast<uint32_t>(restored_ticks); }

namespace {
using dolphin_engine::FieldControl;
using dolphin_engine::port::Operation;
using dolphin_engine::port::Wait;
const char* scratch;
FieldControl* hook;
Operation pending;
bool accepted, alive, frozen, breaking, idle, stuck, abandoned;
int stops, detached, acknowledgements, pauses, response = 1;
int audio_discards;
double elapsed;
uint32_t pixel = 0x1234;
constexpr uint8_t state[] = {0x81, 0, 0xfe};

void check_payload() {
  std::ifstream input(scratch, std::ios::binary);
  uint8_t bytes[sizeof(state)];
  assert(input.read(reinterpret_cast<char*>(bytes), sizeof(bytes)));
  assert(!std::memcmp(bytes, state, sizeof(bytes)) && input.get() == EOF);
}

// Simulate callbacks nested inside a host pump or JSPI suspension. The
// competing load must not replace even a single byte of an in-flight file.
void reenter() {
  dolphin_engine::SlotWait wait;
  assert(wait.poll() == DOLPHIN_BUSY);
  uint8_t byte = 16;
  uint32_t count;
  assert(!dolphin_engine_ready());
  assert(dolphin_engine_save(&byte, 1, &count) == DOLPHIN_BUSY);
  assert(dolphin_engine_load(&byte, 1) == DOLPHIN_BUSY);
  assert(dolphin_engine_reset() == DOLPHIN_BUSY);
  assert(dolphin_engine_start() == DOLPHIN_BUSY);
  assert(dolphin_engine_continue() == DOLPHIN_BUSY);
  assert(dolphin_engine_stop() == DOLPHIN_BUSY);
}
}  // namespace

namespace dolphin_engine::port {
bool enable_webgpu(uint32_t features) { return features == 42; }
bool initialize(bool webgpu) { return webgpu; }
bool mount(const char* path, dolphin_game& game) {
  game = {"ABCDEF", 1, 19};
  return !std::strcmp(path, "disc");
}
bool boot(const char*, FieldControl& fields) {
  assert(!hook);
  hook = &fields;
  idle = breaking = false;
  return accepted;
}
bool running() { return alive; }
void detach() {
  assert(hook);
  hook = nullptr;
  ++detached;
}
void acknowledge() {
  assert(hook && breaking && !idle);
  ++acknowledgements;
  breaking = false;
  idle = true;
}
void resume() {
  assert(idle && !breaking);
  idle = false;
}
void pump() { reenter(); }
double now_ms() { return elapsed; }
void pause(Wait wait, FieldControl& fields) {
  assert(&fields == hook);
  elapsed += 1000;
  if (wait == Wait::control) {
    ++pauses;
    reenter();
    return;
  }
  if (frozen) return;
  assert(!idle && !breaking);
  const bool continued = fields.end_field([] { breaking = true; });
  if (wait == Wait::slot) assert(continued);
  if (wait == Wait::boot) assert(!continued);
}
bool reset() { return idle; }
bool reset_pressed() { return idle; }
bool pad(uint32_t index, const dolphin_pad& pad, uint32_t sequence) {
  return index == 3 && pad.buttons == 17 && sequence == 600;
}
void frame(dolphin_frame& image) {
  assert(idle);
  image = {20, 1, 1, &pixel};
}
void discard_queued_audio() {
  assert(idle && !breaking && pending == Operation::load && response > 0);
  reenter();
  ++audio_discards;
}
bool mix(int16_t* pcm, uint32_t frames, uint32_t& written) {
  assert(frames == 2);
  pcm[0] = 12;
  pcm[1] = -34;
  written = 1;
  return true;
}

const char* state_path() { return scratch; }
int request(Operation operation, const char* path, bool webgpu) {
  assert(hook && webgpu);
  pauses = 0;
  pending = operation;
  if (operation == Operation::stop) {
    assert(!path);
    ++stops;
  } else {
    assert(idle && !breaking && path == scratch);
    if (operation == Operation::save) {
      std::ofstream output(path, std::ios::binary);
      output.write(reinterpret_cast<const char*>(state), sizeof(state));
    }
    check_payload();
  }
  return 77;
}
int result(int id) {
  assert(id == 77);
  if (!pauses || stuck) return -2;
  if (pending != Operation::stop) check_payload();
  return response;
}
void abandon(int id) {
  assert(id == 77 && !abandoned);
  abandoned = true;
}
}  // namespace dolphin_engine::port

static void boot_failures() {
  dolphin_game game{};
  assert(dolphin_engine_boot("other", 0, &game) == DOLPHIN_REJECTED);
  assert(!hook && !detached && !stops);
  assert(dolphin_engine_boot("disc", 0, &game) == DOLPHIN_REJECTED);
  assert(!hook && detached == 1 && !stops);

  // Boot submitted, but the guest exits or stalls before its first VI.
  accepted = true;
  assert(dolphin_engine_boot("disc", 0, &game) == DOLPHIN_BOOT_FAILED);
  assert(!hook && detached == 2 && stops == 1);
  alive = frozen = true;
  assert(dolphin_engine_boot("disc", 0, &game) == DOLPHIN_BOOT_FAILED);
  assert(!hook && detached == 3 && stops == 2 && !acknowledgements);
  assert(!dolphin_engine_ready() && !game.id[0]);
  frozen = false;
}

static void boot(bool queued) {
  boot_from_c(queued);
  assert(hook && idle);
}

static void queued_execution() {
  boot(true);
  dolphin_pad pad{};
  pad.buttons = 17;
  assert(dolphin_engine_pad(3, &pad, 600) == DOLPHIN_OK);
  assert(dolphin_engine_continue() == DOLPHIN_IDLE);
  assert(dolphin_engine_start() == DOLPHIN_OK);
  assert(dolphin_engine_start() == DOLPHIN_BUSY);
  assert(dolphin_engine_continue() == DOLPHIN_OK);
  assert(dolphin_engine_continue() == DOLPHIN_BUSY);
  uint32_t full;
  assert(dolphin_engine_wait_slot(&full) == DOLPHIN_OK && full);
  assert(dolphin_engine_wait_slot(&full) == DOLPHIN_OK && !full);
  assert(dolphin_engine_continue() == DOLPHIN_OK);

  uint32_t count;
  int16_t pcm[] = {0, 0, 45, 56};
  dolphin_engine::SlotWait wait;
  frozen = true;
  const double start = elapsed;
  assert(wait.poll(&full) == wait.pending && full && elapsed == start + 1000);
  assert(dolphin_engine_ready() && hook->full());
  assert(dolphin_engine_mix(pcm, 2, &count) == DOLPHIN_OK && count == 1);
  assert(pcm[0] == 12 && pcm[1] == -34 && pcm[2] == 45 && pcm[3] == 56 && !idle);
  frozen = false;
  assert(wait.poll() == DOLPHIN_OK && !hook->full());
  assert(wait.poll(&full) == DOLPHIN_OK && !full && elapsed == start + 2000);
  assert(dolphin_engine_continue() == DOLPHIN_OK);

  uint8_t bytes[sizeof(state)];
  response = 2; // applied after advisory deadline
  assert(dolphin_engine_save(bytes, sizeof(bytes), &count) == DOLPHIN_OK);
  assert(idle && acknowledgements == 2 && count == sizeof(bytes));
  assert(!std::memcmp(bytes, state, count) && !std::filesystem::exists(scratch));
  assert(dolphin_engine_save(bytes, 1, &count) == DOLPHIN_REJECTED && !count);
  assert(!std::filesystem::exists(scratch));
  assert(audio_discards == 0);
  assert(dolphin_engine_load(state, sizeof(state)) == DOLPHIN_OK);
  assert(audio_discards == 1);
  response = -1;
  assert(dolphin_engine_load(state, sizeof(state)) == DOLPHIN_REJECTED);
  assert(audio_discards == 1);
  assert(dolphin_engine_ready() && !std::filesystem::exists(scratch));

  response = 1;
  assert(dolphin_engine_start() == DOLPHIN_OK);
  assert(!hook->end_field([] { breaking = true; }));
  assert(dolphin_engine_continue() == DOLPHIN_IDLE && idle);
  assert(dolphin_engine_start() == DOLPHIN_OK);
  assert(dolphin_engine_reset() == DOLPHIN_OK && idle);
  uint32_t pressed;
  assert(dolphin_engine_reset_pressed(&pressed) == DOLPHIN_OK && pressed);
  assert(dolphin_engine_stop() == DOLPHIN_OK && !hook);
  assert(dolphin_engine_stop() == DOLPHIN_REJECTED && stops == 3);
}

static void stalled_queue(bool sliced) {
  boot(true);
  assert(dolphin_engine_start() == DOLPHIN_OK);
  assert(dolphin_engine_continue() == DOLPHIN_OK);
  frozen = true;
  uint32_t full;
  const double start = elapsed;
  if (sliced) {
    dolphin_engine::SlotWait wait;
    for (int i = 0; i < 9; ++i) assert(wait.poll() == wait.pending);
    assert(wait.poll() == DOLPHIN_FIELD_TIMEOUT);
  } else {
    assert(dolphin_engine_wait_slot(&full) == DOLPHIN_FIELD_TIMEOUT && full);
  }
  assert(elapsed == start + 10000);
  assert(!dolphin_engine_ready() && hook);
  assert(dolphin_engine_continue() == DOLPHIN_FIELD_TIMEOUT);
  assert(dolphin_engine_stop() == DOLPHIN_STOPPED_LATE && !hook);
  frozen = false;
}

static void restore_clock() {
  boot(true);
  dolphin_engine::guest_clock.publish(0x300000001);
  restored_ticks = 0x1fedcba98;
  assert(browser_load(state, sizeof(state)) == DOLPHIN_OK);
  assert(browser_ticks() == 0x1fedcba98);
  // Admission is asynchronous. Both slots can fill before the first VI.
  assert(browser_step() == DOLPHIN_OK && !idle);
  assert(browser_step() == DOLPHIN_OK && hook->full());
  assert(browser_ticks() == 0x1fedcba98);
  dolphin_engine::guest_clock.publish(0x200000001);
  assert(browser_ticks() == 0x200000001);
  restored_ticks = 0;
  response = -1;
  assert(browser_load(state, sizeof(state)) == DOLPHIN_REJECTED);
  assert(browser_ticks() == 0x200000001);
  response = 1;
  assert(dolphin_engine_stop() == DOLPHIN_OK);
}

static void synchronous_execution() {
  boot(false);
  assert(dolphin_engine_start() == DOLPHIN_OK);
  dolphin_frame frame{};
  assert(dolphin_engine_frame(&frame) == DOLPHIN_OK && frame.rgba == &pixel && idle);
  assert(dolphin_engine_start() == DOLPHIN_OK);
  frozen = true;
  assert(dolphin_engine_drain() == DOLPHIN_FIELD_TIMEOUT && !dolphin_engine_ready());
  assert(dolphin_engine_start() == DOLPHIN_FIELD_TIMEOUT);
  assert(dolphin_engine_stop() == DOLPHIN_STOPPED_LATE && !hook);
  frozen = false;
}

int main(int argc, char** argv) {
  assert(argc == 3);
  scratch = argv[1];
  assert(dolphin_engine_init(DOLPHIN_ENGINE_ABI + 1) == DOLPHIN_REJECTED);
  assert(dolphin_engine_enable_webgpu(42) == DOLPHIN_OK);
  assert(dolphin_engine_init(DOLPHIN_ENGINE_ABI) == DOLPHIN_OK);
  assert(dolphin_engine_enable_webgpu(42) == DOLPHIN_REJECTED);
  boot_failures();
  queued_execution();
  restore_clock();
  stalled_queue(false);
  stalled_queue(true);
  synchronous_execution();

  // The live VI callback and any pending file belong to the discarded
  // instance. Exercise each terminal failure in a fresh process.
  boot(true);
  if (!std::strcmp(argv[2], "timeout")) {
    stuck = true;
    assert(dolphin_engine_load(state, sizeof(state)) == DOLPHIN_CONTROL_TIMEOUT);
    assert(pauses == 65 && abandoned);
    check_payload();
  } else {
    response = -1;
    assert(dolphin_engine_stop() == DOLPHIN_RETIRED && !abandoned);
  }
  const int before = stops;
  assert(!dolphin_engine_ready() && hook);
  assert(dolphin_engine_stop() == DOLPHIN_RETIRED && stops == before);
  assert(dolphin_engine_init(DOLPHIN_ENGINE_ABI) == DOLPHIN_RETIRED);
  assert(dolphin_engine_start() == DOLPHIN_RETIRED);
  assert(dolphin_engine_load(state, sizeof(state)) == DOLPHIN_RETIRED);
  assert(audio_discards == 2); // one queued and one direct restore
  if (stuck) check_payload();
}
