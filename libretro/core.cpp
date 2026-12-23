// SPDX-License-Identifier: GPL-2.0-or-later
// RetroArch can run on the browser thread or its own Emscripten pthread.
// Direct WebGPU presents to the browser canvas. Other modes deliver XRGB8888.
#include <libretro.h>
#include <emscripten/emscripten.h>
#include <emscripten/threading.h>
#include "frontend.h"
#include <algorithm>
#include <array>
#include <cstdint>
#include <cstdio>
#include <cstring>

#include "../engine/engine.h"
#include "stick.h"
#ifdef DOLPHIN_GUEST_PROFILE
#include "guest-controls.h"
#endif
#ifdef DOLPHIN_GUEST_SERVICE
#include "worker-service.h"
#endif
#ifdef DOLPHIN_AUDIO_PRODUCTION
#include "audio-guest.h"
#include "audio-production.h"
#include "audio-worker.h"
using audio_production::Stage;
#endif

namespace {
constexpr unsigned max_width = 720, max_height = 576;
constexpr unsigned sample_rate = 48000;
constexpr size_t state_capacity = 64 * 1024 * 1024;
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
bool initialized, loading, loaded, failed, pal;
dolphin_game title{};
core_frontend host{};
bool webgpu, direct_video;
bool sent_placeholder;
unsigned sample_remainder, input_sequence;
std::uint32_t last_frame;
std::array<std::uint32_t, max_width * max_height> pixels;
unsigned width, height;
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

bool accepted(dolphin_status status) {
  if (!failed && status == DOLPHIN_FIELD_TIMEOUT) shutdown("No VI field from the emulation thread");
  if (!failed && status == DOLPHIN_CONTROL_TIMEOUT) shutdown("Core control timed out");
  return status == DOLPHIN_OK;
}

bool finish_field() { return accepted(dolphin_engine_drain()); }

void unloaded(dolphin_status status) {
  profile.active = false;
  loaded = false;
  const bool stopped = status == DOLPHIN_OK || status == DOLPHIN_BOOT_FAILED ||
                       status == DOLPHIN_STOPPED_LATE;
  if (!failed && status == DOLPHIN_STOPPED_LATE) shutdown("No VI field from the emulation thread");
  if (!failed && !stopped)
    shutdown(status == DOLPHIN_CONTROL_TIMEOUT ? "Core control timed out" : "Stop failed");
  if (host.unloaded) host.unloaded(stopped, failed);
}

void update_pads() {
#ifdef DOLPHIN_AUDIO_PRODUCTION
  const audio_production::ReturnTo back{audio_production::enter(Stage::pads)};
#endif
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
    const dolphin_pad pad{plugged[port], mask, main.x, main.y, c.x, c.y,
                          pressure(5), pressure(6), pressure(0), pressure(1)};
    if (dolphin_engine_pad(port, &pad, input_sequence) != DOLPHIN_OK)
      return shutdown("Input submission failed");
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
  // In WebGPU mode the browser thread publishes a complete worker frame to
  // pixels between retro_run calls. Never replace it with the CPU metadata image.
  dolphin_frame frame;
  if (!webgpu && accepted(dolphin_engine_frame(&frame)) && frame.number != last_frame) {
    last_frame = frame.number;
    const unsigned w = frame.width, h = frame.height;
    if (w && h && w <= max_width && h <= max_height) {
      width = w;
      height = h;
      // The fork writes little-endian RGBA. Libretro XRGB8888 is 0x00RRGGBB.
      const auto* source = frame.rgba;
      for (size_t i = 0; i < w * h; ++i) {
        const auto c = source[i];
        pixels[i] = ((c & 255) << 16) | (c & 0xff00) | ((c >> 16) & 255);
      }
    }
  }
  video(pixels.data(), width, height, width * sizeof(pixels[0]));
}

void mix_audio() {
#ifdef DOLPHIN_AUDIO_PRODUCTION
  audio_production::enter(Stage::demand);
#endif
  // Rational accumulation prevents long-term drift at 60000/1001 fields/s.
  const unsigned numerator = pal ? 50 : 60000;
  sample_remainder += sample_rate * (pal ? 1 : 1001);
  const unsigned nominal = sample_remainder / numerator;
  sample_remainder %= numerator;
#ifdef DOLPHIN_GUEST_SERVICE
  const unsigned frames = worker_service::trial.field_frames(nominal, host.audio_frames);
#else
  const unsigned frames = host.audio_frames ? host.audio_frames(nominal) : nominal;
#endif
#ifdef DOLPHIN_AUDIO_PRODUCTION
  audio_production::request(frames);
#endif
  if (!frames) return;
  static std::array<int16_t, 4096 * 2> pcm;
  uint32_t mixed;
  if (frames > pcm.size() / 2 || dolphin_engine_mix(pcm.data(), frames, &mixed) != DOLPHIN_OK) {
    shutdown("Mixer buffer too small");
    return;
  }
  std::fill(pcm.data() + mixed * 2, pcm.data() + frames * 2, 0);
#ifdef DOLPHIN_AUDIO_PRODUCTION
  audio_production::handoff(frames, mixed);
#endif
  if (batch) {
#ifdef DOLPHIN_AUDIO_PRODUCTION
    audio_production::accept(batch(pcm.data(), frames));
#else
    batch(pcm.data(), frames);
#endif
  } else {
    for (unsigned i = 0; i < frames; ++i) sample(pcm[2*i], pcm[2*i+1]);
#ifdef DOLPHIN_AUDIO_PRODUCTION
    audio_production::accept(frames);
#endif
  }
}

// Video and audio always have the same owner. Keep the input poll early,
// then publish both outputs in order with one synchronous dispatch.
template<class Callback>
bool frontend(Callback callback) {
  if (libretro_host::invoke(host, callback)) return true;
  shutdown("Frontend proxy failed");
  return false;
}

bool output(RunTimer& timer) {
#ifdef DOLPHIN_AUDIO_PRODUCTION
  audio_production::enter(Stage::outputProxy);
#endif
  return frontend([&] {
#ifdef DOLPHIN_AUDIO_PRODUCTION
    const audio_production::ReturnTo back{audio_production::enter(Stage::present)};
#endif
    present();
    timer.mark(profile.video);
    mix_audio();
#ifdef DOLPHIN_GUEST_SERVICE
    worker_service::finish_field();
#endif
  });
}
} // namespace

// Keep the ordinary C ABI visible even with the fork's whole-program LTO.
#define ENTRY extern "C" EMSCRIPTEN_KEEPALIVE

#ifdef DOLPHIN_GUEST_SERVICE
ENTRY int DolphinGuestService(int mode) { return worker_service::request(mode); }
ENTRY const char* DolphinGuestServiceStats() { return worker_service::report(); }
#endif

#ifdef DOLPHIN_AUDIO_PRODUCTION
ENTRY const void* DolphinGuestAudioProduction(int guard) {
  return audio_production::arm(guard, Browser_AudioWorkerStamp(), Browser_AudioWorkerTicks(), audio_guest::stamp);
}
#endif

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
  if (initialized || webgpu || dolphin_engine_enable_webgpu(features) != DOLPHIN_OK) return nullptr;
  webgpu = true;
  direct_video = direct != 0;
  return pixels.data();
}

ENTRY void retro_init() {
  if (initialized) return;
  initialized = dolphin_engine_init(DOLPHIN_ENGINE_ABI) == DOLPHIN_OK;
  if (!initialized) shutdown("Initialization failed");
}

ENTRY void retro_set_controller_port_device(unsigned port, unsigned device) {
  if (port >= plugged.size()) return;
  const auto base = device & RETRO_DEVICE_MASK;
  plugged[port] = base == RETRO_DEVICE_JOYPAD || base == RETRO_DEVICE_ANALOG;
}

ENTRY bool retro_load_game(const retro_game_info* game) {
  if (!initialized || loading || loaded || failed || !environment) return false;
  if (!game || !game->path || !*game->path) return false;
  retro_pixel_format format = RETRO_PIXEL_FORMAT_XRGB8888;
  if (!environment(RETRO_ENVIRONMENT_SET_PIXEL_FORMAT, &format)) return false;
  if (direct_video) {
    bool can_dupe = false;
    if (!environment(RETRO_ENVIRONMENT_GET_CAN_DUPE, &can_dupe) || !can_dupe) return false;
    sent_placeholder = false;
  }
  width = 640;
  height = 480;
  pixels.fill(0);
  loading = true;
  const auto status = dolphin_engine_boot(game->path, direct_video, &title);
  loading = false;
  if (status != DOLPHIN_OK) {
    if (status == DOLPHIN_BOOT_FAILED || status == DOLPHIN_RETIRED ||
        status == DOLPHIN_CONTROL_TIMEOUT) unloaded(status);
    return false;
  }
  loaded = true;
  pal = title.pal != 0;
  sample_remainder = input_sequence = 0;
  last_frame = title.initial_frame;
  return true;
}

extern "C" int DolphinWeb_Ready() {
  return loaded && !failed && dolphin_engine_ready();
}

extern "C" int DolphinWeb_CanRunWorker() {
  return direct_video && DolphinWeb_Ready();
}

extern "C" int DolphinWeb_AttachFrontend(const core_frontend* frontend) {
  if (initialized || loaded || !frontend) return 0;
  host = *frontend;
  return 1;
}

ENTRY void retro_run() {
#ifdef DOLPHIN_AUDIO_PRODUCTION
  const audio_production::ReturnTo finish{Stage::outside};
#endif
  if (!DolphinWeb_Ready()) return;
  if (!poll || !input || !video || (!batch && !sample)) {
    shutdown("Missing frontend callbacks");
    return;
  }
  RunTimer timer;
#ifdef DOLPHIN_AUDIO_PRODUCTION
  audio_production::enter(direct_video ? Stage::waitSlot : Stage::sync);
#endif
  if (direct_video) {
    // A slow field can be followed by a short duplicate. Let the second
    // run without blocking the browser at the first boundary. The engine
    // publishes locked snapshots and the mixer supports concurrent pulls.
    uint32_t was_full;
#ifdef DOLPHIN_GUEST_SERVICE
    const auto slot = worker_service::wait(&was_full, host, batch, emscripten_get_now);
    if (slot == DOLPHIN_REJECTED) shutdown("Worker audio service failed");
#else
    const auto slot = dolphin_engine_wait_slot(&was_full);
#endif
    if (slot != DOLPHIN_OK) {
      if (slot == DOLPHIN_FIELD_TIMEOUT) shutdown("Direct video queue stalled");
      return;
    }
    if (profile.active && was_full) ++profile.full;
    timer.mark(profile.queue);
#ifdef DOLPHIN_AUDIO_PRODUCTION
    audio_production::enter(Stage::padsProxy);
#endif
    if (!frontend(update_pads) || failed) return;
    timer.mark(profile.pads);
#ifdef DOLPHIN_AUDIO_PRODUCTION
    audio_production::enter(Stage::sync);
#endif
    const auto result = dolphin_engine_continue();
    if (result == DOLPHIN_OK) {
      if (profile.active) ++profile.continued;
      timer.mark(profile.sync);
      if (!output(timer)) return;
      timer.mark(profile.audio);
      return;
    }
    // The guest had already committed to Break(). Continue fenced the stop.
    if (result != DOLPHIN_IDLE) {
      accepted(result);
      return;
    }
    timer.mark(profile.sync);
  } else {
    if (!finish_field()) return;
    update_pads();
    if (failed) return;
  }
  const auto start_field = [] {
#ifdef DOLPHIN_AUDIO_PRODUCTION
    audio_production::enter(Stage::resume);
#endif
    if (dolphin_engine_start() != DOLPHIN_OK) {
      shutdown("CPU was not stopped before field start");
      return false;
    }
#ifdef DOLPHIN_AUDIO_PRODUCTION
    if (!webgpu) audio_production::enter(Stage::sync);
#endif
    return true;
  };
  // Software needs this field's CPU framebuffer synchronously. Both WebGPU
  // paths overlap the next VI with the browser's animation loop.
  if (!webgpu && (!start_field() || !finish_field())) return;
  // The direct presenter is independent of the CPU framebuffer. Test
  // overlapping a restart with the same output callback as a continued VI.
#ifdef DOLPHIN_GUEST_PROFILE
  if (direct_video && (guest_controls::selected & guest_controls::early_resume)) {
    if (!start_field()) return;
    timer.mark(profile.resume);
    if (!output(timer)) return;
    timer.mark(profile.audio);
    return;
  }
#endif
  if (!output(timer)) return;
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
  if (!DolphinWeb_Ready()) return;
  const auto status = dolphin_engine_reset();
  if (status == DOLPHIN_REJECTED) return shutdown("Reset failed");
  if (!accepted(status)) return;
  if (host.timeline_changed) host.timeline_changed(CORE_RESET);
}

// Fence direct diagnostic reads outside Libretro (ticks and controller state).
extern "C" int DolphinWeb_SyncField() {
  return loaded && !failed && finish_field();
}

// The EmulatorJS smoke test samples the active-low switch between retro_run
// calls while the CPU is idle. A reset is a button tap, not a new boot.
extern "C" int DolphinWeb_ResetPressed() {
  uint32_t pressed;
  if (!DolphinWeb_Ready() || !accepted(dolphin_engine_reset_pressed(&pressed))) return -1;
  return static_cast<int>(pressed);
}

ENTRY void retro_unload_game() {
  if (!loaded) return;
  const auto status = dolphin_engine_stop();
  if (status != DOLPHIN_BUSY) unloaded(status);
}
ENTRY void retro_deinit() {
  if (loading) return;
  retro_unload_game();
  if (loaded) return;
  initialized = false;
  plugged = {true, false, false, false};
}

ENTRY size_t retro_serialize_size() { return DolphinWeb_Ready() ? state_capacity : 0; }
ENTRY bool retro_serialize(void* data, size_t size) {
  if (!DolphinWeb_Ready() || !data || size < state_capacity) return false;
  StateHeader header{};
  std::strncpy(header.version, version, sizeof(header.version) - 1);
  std::memcpy(header.game, title.id, sizeof(header.game));
  auto* payload = static_cast<uint8_t*>(data) + sizeof(header);
  constexpr size_t limit = state_capacity - sizeof(header);
  if (!accepted(dolphin_engine_save(payload, limit, &header.length))) return false;
  std::memcpy(data, &header, sizeof(header));
  std::memset(payload + header.length, 0, limit - header.length);
  return true;
}
ENTRY bool retro_unserialize(const void* data, size_t size) {
  if (!DolphinWeb_Ready() || !data || size < sizeof(StateHeader)) return false;
  StateHeader header;
  std::memcpy(&header, data, sizeof(header));
  if (std::strncmp(header.version, version, sizeof(header.version)) ||
      std::strncmp(header.game, title.id, sizeof(header.game)) ||
      !header.length || header.length > state_capacity - sizeof(header) ||
      header.length > size - sizeof(header)) return false;
  const auto* payload = static_cast<const uint8_t*>(data) + sizeof(header);
  if (!accepted(dolphin_engine_load(payload, header.length))) return false;
#ifdef DOLPHIN_GUEST_SERVICE
  worker_service::restore();
#endif
#ifdef DOLPHIN_AUDIO_PRODUCTION
  audio_production::restore();
#endif
  // The frontend clock continues across a rewind. Preserve the fractional
  // output sample and discard any duplicate image from the previous timeline.
  pixels.fill(0);
  if (host.timeline_changed) host.timeline_changed(CORE_RESTORED);
  return true;
}

// Optional Libretro features outside the prototype.
ENTRY bool retro_load_game_special(unsigned, const retro_game_info*, size_t) { return false; }
ENTRY void retro_cheat_reset() {}
ENTRY void retro_cheat_set(unsigned, bool, const char*) {}
ENTRY void* retro_get_memory_data(unsigned) { return nullptr; }
ENTRY size_t retro_get_memory_size(unsigned) { return 0; }
