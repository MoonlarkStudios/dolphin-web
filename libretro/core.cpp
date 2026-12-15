// SPDX-License-Identifier: GPL-2.0-or-later
// RetroArch can run on the browser thread or its own Emscripten pthread.
// Direct WebGPU presents to the browser canvas. Other modes deliver XRGB8888.
#include <libretro.h>
#include <emscripten/emscripten.h>
#include <emscripten/threading.h>
#include <emscripten/proxying.h>
#include <algorithm>
#include <array>
#include <atomic>
#include <chrono>
#include <cstdint>
#include <cstdio>
#include <cstring>

#include "Core/Core.h"
#include "Core/HW/CPU.h"
#include "Core/HW/ProcessorInterface.h"
#include "Core/System.h"
#include "VideoCommon/VideoEvents.h"
#include "control.h"
#include "stick.h"

// Public C entry points from the pinned Dolphin browser port.
extern "C" {
int CoreInit();
int SetVideoBackend(const char*);
std::uint32_t SetRendererFeatureMask(std::uint32_t);
void SetWebGpuGeometryPackEnabled(int);
void SetWebGpuGeometryRangeEnabled(int);
void SetWebGpuGeometryCacheEnabled(int);
void SetWebGpuUboCacheEnabled(int);
void SetWebGpuUboPackEnabled(int);
int SetCpuThread(int);
int SetCpuCore(const char*);
std::uint32_t SetCachedInterpreterDisableMask(std::uint32_t);
int SetEmulationSpeed(float);
int SetFastSoftwareRaster(int);
void SetPpcWasmJitWarmup(int, std::uint32_t);
int SetAudioMuted(int);
int MountDisc(const char*);
const char* GetPlatform();
const char* GetRegion();
const char* GetGameId();
int BootDisc(const char*);
void PumpHostJobs();
int ResetCore();
int RequestCoreControl(int, const char*);
int CoreControlResult(int);
void CoreControlAbandon(int);
std::uint32_t GetFrame();
int FrameWidth();
int FrameHeight();
std::uint32_t* FrameBuffer();
int AudioBufferFrames();
std::int16_t* AudioBuffer();
int MixAudio(int);
int SetPadState(int, int, std::uint32_t, int, int, int, int, int, int, int, int, std::uint32_t);
}

namespace {
constexpr unsigned max_width = 720, max_height = 576;
constexpr unsigned sample_rate = 48000;
constexpr size_t state_capacity = 64 * 1024 * 1024;
constexpr char scratch[] = "/tmp/retro-dolphin.sav";
constexpr char version[] = "aff2fd53-1";
struct StateHeader {
  char version[16];
  char game[8];
  std::uint32_t length;
};

retro_environment_t environment;
retro_input_poll_t poll;
retro_input_state_t input;
retro_video_refresh_t video;
retro_audio_sample_t sample;
retro_audio_sample_batch_t batch;
std::array<bool, 4> plugged{true, false, false, false};
bool initialized, loaded, failed, pal;
bool abandoned;
em_proxying_queue* frontend_queue;
bool webgpu, direct_video, field_pending;
bool sent_placeholder;
unsigned sample_remainder, input_sequence;
unsigned (*audio_demand)(unsigned) = nullptr;
std::uint32_t last_frame;
std::array<std::uint32_t, max_width * max_height> pixels;
unsigned width, height;
Common::EventHook field_hook;
std::atomic<unsigned> field_stops;
unsigned observed_stops;
// Direct presentation can tolerate one queued field behind the running
// field. Only retro_run adds work and only the emulation thread consumes it.
std::atomic<unsigned> direct_fields;

// Benchmark-only wall times on the host thread. The CPU and replay worker
// can be running concurrently. No clock reads while profiling is off.
struct RunProfile {
  bool active = false;
  unsigned calls = 0, workerCalls = 0, continued = 0, full = 0, overBudget = 0;
  double total = 0, longest = 0, queue = 0, pads = 0, sync = 0, video = 0, audio = 0, resume = 0;
} profile;

struct RunTimer {
  const double start = profile.active ? emscripten_get_now() : 0;
  double last = start;

  void mark(double& time) {
    if (!profile.active) return;
    const double now = emscripten_get_now();
    time += now - last;
    last = now;
  }

  ~RunTimer() {
    if (!profile.active) return;
    const double ms = emscripten_get_now() - start;
    ++profile.calls;
    if (!emscripten_is_main_runtime_thread()) ++profile.workerCalls;
    profile.total += ms;
    profile.longest = std::max(profile.longest, ms);
    if (ms > (pal ? 20.0 : 1001.0 / 60)) ++profile.overBudget;
  }
};

void shutdown(const char* reason) {
  std::fprintf(stderr, "Dolphin Libretro: %s\n", reason);
  failed = true;
  if (environment) environment(RETRO_ENVIRONMENT_SHUTDOWN, nullptr);
}

// Runs on Dolphin's emulation thread. Break requests stepping without blocking
// the CPU inside the VI handler. This leaves it able to process state/stop jobs.
void end_field() {
  if (direct_video && direct_fields.load() != 0 && direct_fields.fetch_sub(1) == 2) return;
  Core::System::GetInstance().GetCPU().Break();
  field_stops.fetch_add(1, std::memory_order_release);
}

// The frontend runs on Dolphin's host thread. Service its jobs and
// Emscripten pthread proxies while waiting.
template<bool yield, class Predicate>
bool wait_for(Predicate ready, int seconds) {
  const auto end = std::chrono::steady_clock::now() + std::chrono::seconds(seconds);
  while (!ready()) {
    if (std::chrono::steady_clock::now() >= end) return false;
    PumpHostJobs();
    if constexpr (yield)
      emscripten_sleep(1);
    else
      emscripten_thread_sleep(1);
  }
  return true;
}

// Break() is asynchronous. Wait for the final VI and for the CPU to
// acknowledge it before reading guest state or submitting control operations.
bool finish_field() {
  if (!field_pending) return true;
  field_pending = false;
  if (!wait_for<false>([] { return field_stops.load(std::memory_order_acquire) != observed_stops; }, 10)) {
    shutdown("No VI field from the emulation thread");
    return false;
  }
  Core::System::GetInstance().GetCPU().SetStepping(true);
  observed_stops = field_stops.load(std::memory_order_acquire);
  PumpHostJobs();
  return true;
}

// The fork uses these setters to invalidate packed upload offsets. Advance
// the placement epoch before loading a state, while the guest is stopped.
void configure_uploads() {
  SetWebGpuUboCacheEnabled(0);
  SetWebGpuUboPackEnabled(1);
  SetWebGpuGeometryPackEnabled(1);
  SetWebGpuGeometryRangeEnabled(1);
}

// RequestCoreControl acknowledges a state only after the CPU has applied it.
enum Operation { Save = 1, Load = 2, Stop = 5 };
bool control(Operation action) {
  if (abandoned) return false;
  if (!finish_field() && action != Stop) return false;
  if (webgpu && action == Load) configure_uploads();
  const int id = RequestCoreControl(action, action == Stop ? nullptr : scratch);
  if (id <= 0) return false;
  // GameManager state calls and RetroArch teardown from the animation loop
  // cannot suspend. Pump pthread proxies on the browser thread. The standalone
  // worker uses JSPI for all three operations.
  const bool synchronous = emscripten_is_main_browser_thread() || !emscripten_is_main_runtime_thread();
  const auto result = dolphin_control::await_result([&] { return CoreControlResult(id); },
      [&](auto done) { return synchronous ? wait_for<false>(done, 65) : wait_for<true>(done, 65); });
  if (result == dolphin_control::Outcome::stuck) {
    abandoned = true;
    CoreControlAbandon(id);
    shutdown("Core control timed out");
    return false;
  }
  return result == dolphin_control::Outcome::applied;
}

void update_pads() {
  poll();
  // In SetPadState bit order. Right shoulder maps to GameCube Z and
  // triggers map to the analog L/R buttons with a digital end stop.
  constexpr unsigned buttons[] = {
    RETRO_DEVICE_ID_JOYPAD_A, RETRO_DEVICE_ID_JOYPAD_B, RETRO_DEVICE_ID_JOYPAD_X,
    RETRO_DEVICE_ID_JOYPAD_Y, RETRO_DEVICE_ID_JOYPAD_START, RETRO_DEVICE_ID_JOYPAD_L2,
    RETRO_DEVICE_ID_JOYPAD_R2, RETRO_DEVICE_ID_JOYPAD_R, RETRO_DEVICE_ID_JOYPAD_UP,
    RETRO_DEVICE_ID_JOYPAD_DOWN, RETRO_DEVICE_ID_JOYPAD_LEFT, RETRO_DEVICE_ID_JOYPAD_RIGHT
  };
  ++input_sequence;
  for (unsigned port = 0; port < plugged.size(); ++port) {
    unsigned mask = 0;
    auto axis = [port](unsigned stick, unsigned direction) {
      return plugged[port] ? input(port, RETRO_DEVICE_ANALOG, stick, direction) : 0;
    };
    if (plugged[port]) {
      for (unsigned i = 0; i < std::size(buttons); ++i) {
        if (input(port, RETRO_DEVICE_JOYPAD, 0, buttons[i])) mask |= 1u << i;
      }
    }
    const auto pressure = [mask](unsigned bit) { return mask & (1u << bit) ? 255 : 0; };
    const auto main = dolphin_input::stick(axis(0, 0), axis(0, 1), false);
    const auto c = dolphin_input::stick(axis(1, 0), axis(1, 1), true);
    SetPadState(port, plugged[port], mask, main.x, main.y, c.x, c.y,
                pressure(5), pressure(6), pressure(0), pressure(1), input_sequence);
  }
}

void present() {
  if (direct_video) {
    // Keep Libretro's video clock and geometry, without uploading a blank
    // CPU framebuffer every field. The worker owns the visible canvas.
    video(sent_placeholder ? nullptr : pixels.data(), width, height, width * sizeof(pixels[0]));
    sent_placeholder = true;
    return;
  }
  const auto number = GetFrame();
  // In WebGPU mode the browser thread publishes a complete worker frame to
  // pixels between retro_run calls. Never replace it with the CPU metadata image.
  if (!webgpu && number != last_frame) {
    last_frame = number;
    const unsigned w = FrameWidth(), h = FrameHeight();
    if (w && h && w <= max_width && h <= max_height) {
      width = w;
      height = h;
      // The fork writes little-endian RGBA. Libretro XRGB8888 is 0x00RRGGBB.
      const auto* source = FrameBuffer();
      for (size_t i = 0; i < w * h; ++i) {
        const auto c = source[i];
        pixels[i] = ((c & 255) << 16) | (c & 0xff00) | ((c >> 16) & 255);
      }
    }
  }
  video(pixels.data(), width, height, width * sizeof(pixels[0]));
}

void mix_audio() {
  // Rational accumulation prevents long-term drift at 60000/1001 fields/s.
  const unsigned numerator = pal ? 50 : 60000;
  sample_remainder += sample_rate * (pal ? 1 : 1001);
  const unsigned nominal = sample_remainder / numerator;
  sample_remainder %= numerator;
  const unsigned frames = audio_demand ? audio_demand(nominal) : nominal;
  if (frames > static_cast<unsigned>(AudioBufferFrames())) {
    shutdown("Mixer buffer too small");
    return;
  }
  auto* pcm = AudioBuffer();
  const unsigned mixed = std::clamp(MixAudio(frames), 0, static_cast<int>(frames));
  std::fill(pcm + mixed * 2, pcm + frames * 2, 0);
  if (batch) {
    batch(pcm, frames);
  } else {
    for (unsigned i = 0; i < frames; ++i) sample(pcm[2*i], pcm[2*i+1]);
  }
}

// RetroArch's GL context, OpenAL and DOM input queues belong to the runtime
// thread. The standalone Libretro host already runs on its runtime thread.
template<void (*callback)()>
void frontend() {
  if (emscripten_is_main_runtime_thread()) return callback();
  if (!emscripten_proxy_sync(frontend_queue, emscripten_main_runtime_thread_id(),
                            [](void*) { callback(); }, nullptr))
    shutdown("Frontend proxy failed");
}

struct TemporaryFile {
  TemporaryFile() { std::remove(scratch); }
  ~TemporaryFile() { if (!abandoned) std::remove(scratch); }
};
} // namespace

// Keep the ordinary C ABI visible even with the fork's whole-program LTO.
#define ENTRY extern "C" EMSCRIPTEN_KEEPALIVE

ENTRY unsigned retro_api_version() { return RETRO_API_VERSION; }
ENTRY void retro_set_environment(retro_environment_t cb) { environment = cb; }
ENTRY void retro_set_video_refresh(retro_video_refresh_t cb) { video = cb; }
ENTRY void retro_set_audio_sample(retro_audio_sample_t cb) { sample = cb; }
ENTRY void retro_set_audio_sample_batch(retro_audio_sample_batch_t cb) { batch = cb; }
ENTRY void retro_set_input_poll(retro_input_poll_t cb) { poll = cb; }
ENTRY void retro_set_input_state(retro_input_state_t cb) { input = cb; }

ENTRY void retro_get_system_info(retro_system_info* info) {
  *info = {"Dolphin Web", version, "iso|gcm|rvz", true, false};
}
ENTRY void retro_get_system_av_info(retro_system_av_info* info) {
  info->geometry = {640, 480, max_width, max_height, 4.0f / 3};
  info->timing = {pal ? 50.0 : 60000.0 / 1001, sample_rate};
}
ENTRY unsigned retro_get_region() { return pal ? RETRO_REGION_PAL : RETRO_REGION_NTSC; }

// Only the EmulatorJS build exports this. The host supplies the device's
// capabilities before retro_init. Pixel storage never moves during a session.
extern "C" std::uint32_t* DolphinWeb_EnableWebGPU(unsigned features, int direct) {
  if (initialized || webgpu || !SetVideoBackend("WebGPU-Real")) return nullptr;
  SetRendererFeatureMask(features);
  configure_uploads();
  SetWebGpuGeometryCacheEnabled(1);
  webgpu = true;
  direct_video = direct != 0;
  return pixels.data();
}

ENTRY void retro_init() {
  if (initialized) return;
  // Lifetime of the runtime. Only the linked worker uses this queue.
  if (direct_video && !frontend_queue) {
    frontend_queue = em_proxying_queue_create();
    if (!frontend_queue) return shutdown("Cannot allocate frontend queue");
  }
  if (!webgpu) SetVideoBackend("Software Renderer");
  SetCpuCore("cached");
  // Match the pinned src/core-host.js defaults. A zero mask opts into
  // experimental block merging and compiling two-instruction prefixes.
  constexpr unsigned disable_merge = 1u << 17, disable_short_prefix = 1u << 21;
  constexpr unsigned region_fragments = 1u << 16, region_chain_cache = 1u << 18,
                     region_mtmsr = 1u << 27;
  SetCachedInterpreterDisableMask(disable_merge | disable_short_prefix |
      region_fragments | region_chain_cache | region_mtmsr);
  SetCpuThread(1);
  if (!webgpu) SetFastSoftwareRaster(1);
  SetEmulationSpeed(0); // The frontend owns pacing.
  initialized = CoreInit() != 0;
  if (!initialized) shutdown("Initialization failed");
}

ENTRY void retro_set_controller_port_device(unsigned port, unsigned device) {
  if (port >= plugged.size()) return;
  const auto base = device & RETRO_DEVICE_MASK;
  plugged[port] = base == RETRO_DEVICE_JOYPAD || base == RETRO_DEVICE_ANALOG;
}

ENTRY bool retro_load_game(const retro_game_info* game) {
  if (!initialized || loaded || failed || !game || !game->path || !*game->path || !environment)
    return false;
  retro_pixel_format format = RETRO_PIXEL_FORMAT_XRGB8888;
  if (!environment(RETRO_ENVIRONMENT_SET_PIXEL_FORMAT, &format)) return false;
  if (direct_video) {
    bool can_dupe = false;
    if (!environment(RETRO_ENVIRONMENT_GET_CAN_DUPE, &can_dupe) || !can_dupe) return false;
    sent_placeholder = false;
  }
  if (!MountDisc(game->path) || std::strcmp(GetPlatform(), "GameCube") != 0) return false;
  pal = std::strcmp(GetRegion(), "PAL") == 0;
  sample_remainder = observed_stops = input_sequence = 0;
  field_stops.store(0);
  direct_fields.store(0);
  width = 640;
  height = 480;
  pixels.fill(0);
  last_frame = GetFrame(); // Exclude the fork's pre-boot metadata image.
  SetPpcWasmJitWarmup(1, 60);
  SetAudioMuted(0);
  auto& system = Core::System::GetInstance();
  field_hook = system.GetVideoEvents().vi_end_field_event.Register(end_field);
  loaded = BootDisc(game->path) != 0;
  // Let Emscripten service the worker's asynchronous startup traffic.
  // Stop at a VI boundary so even the first retro_run consumes the supplied input.
  if (!loaded) {
    field_hook.reset();
    return false;
  }
  // BootDisc submits work to the emulation thread. A malformed image can
  // pass the header check but stop the CPU before the first field.
  const auto boot_finished = [&] {
    return field_stops.load() != 0 || !Core::IsRunningOrStarting(system);
  };
  if (!wait_for<true>(boot_finished, 30) || !Core::IsRunningOrStarting(system)) {
    retro_unload_game();
    return false;
  }
  system.GetCPU().SetStepping(true);
  observed_stops = field_stops.load(std::memory_order_acquire);
  return true;
}

extern "C" int DolphinWeb_CanRunWorker() {
  return direct_video && loaded && !failed;
}

extern "C" void DolphinWeb_PumpFrontend() {
  if (frontend_queue) emscripten_proxy_execute_queue(frontend_queue);
}

// The linked worker can request extra samples to recover a low output queue.
// Ordinary Libretro hosts always receive the exact rational field cadence.
extern "C" void DolphinWeb_SetAudioDemand(unsigned (*demand)(unsigned)) {
  audio_demand = demand;
}

ENTRY void retro_run() {
  if (!loaded || failed) return;
  if (!poll || !input || !video || (!batch && !sample)) {
    shutdown("Missing frontend callbacks");
    return;
  }
  RunTimer timer;
  if (direct_video) {
    // A slow field can be followed by a short duplicate. Let the second
    // run without blocking the browser at the first boundary. SetPadState
    // publishes locked snapshots and the mixer supports concurrent pulls.
    if (profile.active && direct_fields.load() == 2) ++profile.full;
    if (!wait_for<false>([] { return direct_fields.load() < 2; }, 10)) {
      shutdown("Direct video queue stalled");
      return;
    }
    timer.mark(profile.queue);
    frontend<update_pads>();
    timer.mark(profile.pads);
    unsigned running = 1;
    if (direct_fields.compare_exchange_strong(running, 2)) {
      if (profile.active) ++profile.continued;
      PumpHostJobs();
      timer.mark(profile.sync);
      frontend<present>();
      timer.mark(profile.video);
      frontend<mix_audio>();
      timer.mark(profile.audio);
      return;
    }
    // The CPU already committed to Break(). Acknowledge before restarting.
    if (!finish_field()) return;
    direct_fields.store(1);
    timer.mark(profile.sync);
  } else {
    if (!finish_field()) return;
    update_pads();
  }
  const auto start_field = [] {
    field_pending = true;
    Core::System::GetInstance().GetCPU().SetStepping(false);
  };
  // Software needs this field's CPU framebuffer synchronously. Both WebGPU
  // paths overlap the next VI with the browser's animation loop.
  if (!webgpu) {
    start_field();
    if (!finish_field()) return;
  }
  frontend<present>();
  timer.mark(profile.video);
  frontend<mix_audio>();
  timer.mark(profile.audio);
  if (webgpu && !failed) start_field();
  timer.mark(profile.resume);
}

// Only the linked frontend exports this hook. Take snapshots synchronously
// between callbacks so no data is shared with an emulation pthread.
extern "C" const char* DolphinWeb_Profile(int begin) {
  if (!loaded || failed || !direct_video || profile.active == (begin != 0)) return nullptr;
  if (begin) {
    profile = {};
    profile.active = true;
    return "started";
  }
  profile.active = false;
  static char json[512];
  const int size = std::snprintf(json, sizeof(json),
      R"({"calls":%u,"workerCalls":%u,"continued":%u,"full":%u,"overBudget":%u,"total":%.3f,"longest":%.3f,)"
      R"("queue":%.3f,"pads":%.3f,"sync":%.3f,"video":%.3f,"audio":%.3f,"resume":%.3f})",
      profile.calls, profile.workerCalls, profile.continued, profile.full, profile.overBudget, profile.total,
      profile.longest, profile.queue, profile.pads, profile.sync, profile.video, profile.audio, profile.resume);
  return size > 0 && size < static_cast<int>(sizeof(json)) ? json : nullptr;
}

ENTRY void retro_reset() {
  if (!loaded || failed || !finish_field()) return;
  if (!ResetCore()) return shutdown("Reset failed");
  MAIN_THREAD_EM_ASM({ Module['_DolphinWeb_ClearAudio']?.(); });
}

// Fence direct diagnostic reads outside Libretro (ticks and controller state).
extern "C" int DolphinWeb_SyncField() {
  return loaded && !failed && finish_field();
}

// The EmulatorJS smoke test samples the active-low switch between retro_run
// calls while the CPU is idle. A reset is a button tap, not a new boot.
extern "C" int DolphinWeb_ResetPressed() {
  if (!DolphinWeb_SyncField() || !observed_stops) return -1;
  const auto cause = Core::System::GetInstance().GetProcessorInterface().GetCause();
  return (cause & ProcessorInterface::INT_CAUSE_RST_BUTTON) == 0;
}

ENTRY void retro_unload_game() {
  if (!loaded) return;
  profile.active = false;
  const bool stopped = control(Stop);
  if (!stopped && !failed) shutdown("Stop failed");
  // A failed Stop leaves live CPU callbacks and possibly a control job.
  // Leave their resources alone until the host discards the entire instance.
  if (stopped) field_hook.reset();
  loaded = false;
  if (stopped && webgpu) EM_ASM({ if (Module['stopDolphinGPU']) Module['stopDolphinGPU'](); });
  // RetroArch can switch to its dummy core after a fatal error. Let the host
  // retire the game UI once the current frame finishes unwinding.
  if (failed && emscripten_is_main_browser_thread()) {
    EM_ASM({
      const retire = !$0;
      queueMicrotask(() => {
        if (retire) Module['PThread'].terminateAllThreads();
        Module['onDolphinStop']?.();
      });
    }, stopped);
  }
}
ENTRY void retro_deinit() {
  retro_unload_game();
  audio_demand = nullptr;
  initialized = false;
  plugged = {true, false, false, false};
}

ENTRY size_t retro_serialize_size() { return loaded && !failed && observed_stops ? state_capacity : 0; }
ENTRY bool retro_serialize(void* data, size_t size) {
  if (!loaded || failed || !data || size < state_capacity || !observed_stops) return false;
  TemporaryFile temp;
  if (!control(Save)) return false;
  auto* file = std::fopen(scratch, "rb");
  if (!file) return false;
  StateHeader header{};
  std::strncpy(header.version, version, sizeof(header.version) - 1);
  std::strncpy(header.game, GetGameId(), sizeof(header.game) - 1);
  auto* payload = static_cast<unsigned char*>(data) + sizeof(header);
  constexpr size_t limit = state_capacity - sizeof(header);
  header.length = std::fread(payload, 1, limit, file);
  const bool ok = header.length && std::fgetc(file) == EOF && !std::ferror(file);
  std::fclose(file);
  if (!ok) return false;
  std::memcpy(data, &header, sizeof(header));
  std::memset(payload + header.length, 0, limit - header.length);
  return true;
}
ENTRY bool retro_unserialize(const void* data, size_t size) {
  if (!loaded || failed || !data || size < sizeof(StateHeader)) return false;
  StateHeader header;
  std::memcpy(&header, data, sizeof(header));
  if (std::strncmp(header.version, version, sizeof(header.version)) ||
      std::strncmp(header.game, GetGameId(), sizeof(header.game)) ||
      !header.length || header.length > state_capacity - sizeof(header) ||
      header.length > size - sizeof(header)) return false;
  TemporaryFile temp;
  auto* file = std::fopen(scratch, "wb");
  if (!file) return false;
  const auto* payload = static_cast<const unsigned char*>(data) + sizeof(header);
  const bool wrote = std::fwrite(payload, 1, header.length, file) == header.length;
  if (std::fclose(file) != 0 || !wrote || !control(Load)) return false;
  MAIN_THREAD_EM_ASM({ Module['_DolphinWeb_ClearAudio']?.(); });
  // The frontend clock continues across a rewind. Preserve the fractional
  // output sample and discard any duplicate image from the previous timeline.
  pixels.fill(0);
  if (webgpu) MAIN_THREAD_EM_ASM({ if (Module['resetDolphinGPU']) Module['resetDolphinGPU'](); });
  return true;
}

// Optional Libretro features outside the prototype.
ENTRY bool retro_load_game_special(unsigned, const retro_game_info*, size_t) { return false; }
ENTRY void retro_cheat_reset() {}
ENTRY void retro_cheat_set(unsigned, bool, const char*) {}
ENTRY void* retro_get_memory_data(unsigned) { return nullptr; }
ENTRY size_t retro_get_memory_size(unsigned) { return 0; }
