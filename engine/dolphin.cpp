// SPDX-License-Identifier: GPL-2.0-or-later
// Pinned Dolphin and Emscripten bindings. No frontend policy lives here.
#include "port.h"
#include "field-control.h"
#ifdef DOLPHIN_AUDIO_PRODUCTION
#include "audio-production.h"
#endif
#include <algorithm>
#include <cstdint>
#include <cstring>
#include <emscripten/emscripten.h>
#include <emscripten/threading.h>
#include "AudioCommon/SoundStream.h"
#include "Common/Config/Config.h"
#include "Core/Config/MainSettings.h"
#include "Core/Core.h"
#include "Core/HW/CPU.h"
#include "Core/HW/ProcessorInterface.h"
#include "Core/System.h"
#include "VideoCommon/VideoEvents.h"
#ifdef DOLPHIN_BROWSER_CLOCK
#include "Core/CoreTiming.h"
#include "guest-clock.h"
#endif
#ifdef DOLPHIN_GUEST_PROFILE
#include "guest-controls.h"
#include "guest-trace.h"
#endif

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

namespace dolphin_engine::port {
namespace {
Common::EventHook field_hook;

// Runs on Dolphin's emulation thread. Break requests stepping without blocking
// the CPU inside the VI handler. This leaves it able to process state/stop jobs.
void end_field(FieldControl& fields) {
#ifdef DOLPHIN_BROWSER_CLOCK
  guest_clock.publish(Core::System::GetInstance().GetCoreTiming().GetTicks());
#endif
  [[maybe_unused]] const bool continued = fields.end_field([] {
    Core::System::GetInstance().GetCPU().Break();
#ifdef DOLPHIN_GUEST_PROFILE
    guest_trace::stopped();
#endif
  });
#ifdef DOLPHIN_GUEST_PROFILE
  if (continued && (guest_controls::selected & guest_controls::wake_slot))
    emscripten_atomic_notify(&fields.slot_signal(), 1);
#endif
}

// The fork uses these setters to invalidate packed upload offsets. Advance
// the placement epoch before loading a state, while the guest is stopped.
void configure_uploads() {
  SetWebGpuUboCacheEnabled(0);
  SetWebGpuUboPackEnabled(1);
  SetWebGpuGeometryPackEnabled(1);
  SetWebGpuGeometryRangeEnabled(1);
}
}  // namespace

bool enable_webgpu(uint32_t features) {
  if (!SetVideoBackend("WebGPU-Real")) return false;
  SetRendererFeatureMask(features);
  configure_uploads();
  SetWebGpuGeometryCacheEnabled(1);
  return true;
}

bool initialize(bool webgpu) {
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
  return CoreInit() != 0;
}

bool mount(const char* path, dolphin_game& game) {
  if (!MountDisc(path) || std::strcmp(GetPlatform(), "GameCube") != 0) return false;
  game.pal = std::strcmp(GetRegion(), "PAL") == 0;
  std::strncpy(game.id, GetGameId(), sizeof(game.id) - 1);
  game.initial_frame = GetFrame(); // Exclude the pre-boot metadata image.
  return true;
}

bool boot(const char* path, FieldControl& fields) {
  // The host owns play history. Dolphin joins its desktop tracker on
  // shutdown, but that thread can be waiting for a TimePlayed.ini fsync
  // on the same browser thread that is synchronously stopping the core.
  // Apply this per boot. Never change the user's persistent configuration.
  Config::SetCurrent(Config::MAIN_TIME_TRACKING, false);
  SetPpcWasmJitWarmup(1, 60);
  SetAudioMuted(0);
#ifdef DOLPHIN_AUDIO_PRODUCTION
  audio_production::observe_credits(fields.slot_signal());
#endif
  auto& events = Core::System::GetInstance().GetVideoEvents();
  field_hook = events.vi_end_field_event.Register([&fields] { end_field(fields); });
  return BootDisc(path) != 0;
}

bool running() { return Core::IsRunningOrStarting(Core::System::GetInstance()); }
void detach() { field_hook.reset(); }
void acknowledge() { Core::System::GetInstance().GetCPU().SetStepping(true); }
void resume() {
#ifdef DOLPHIN_GUEST_PROFILE
  guest_trace::resuming();
#endif
  Core::System::GetInstance().GetCPU().SetStepping(false);
}
void pump() { PumpHostJobs(); }
double now_ms() { return emscripten_get_now(); }

void pause(Wait reason, [[maybe_unused]] FieldControl& fields) {
  // Only boot and standalone worker controls can suspend. Browser callbacks
  // and the RetroArch pthread must continue serving synchronous proxies.
  if (reason == Wait::boot || (reason == Wait::control &&
      !emscripten_is_main_browser_thread() && emscripten_is_main_runtime_thread())) {
    emscripten_sleep(1);
    return;
  }
#ifdef DOLPHIN_GUEST_PROFILE
  if (reason == Wait::slot) return guest_controls::wait_for_slot(fields.slot_signal());
#endif
  emscripten_thread_sleep(1);
}

bool reset() { return ResetCore() != 0; }

const char* state_path() { return "/tmp/retro-dolphin.sav"; }
int request(Operation operation, const char* path, bool webgpu) {
  switch (operation) {
    case Operation::save: return RequestCoreControl(1, path);
    case Operation::load:
      if (webgpu) configure_uploads();
      return RequestCoreControl(2, path);
    case Operation::stop: return RequestCoreControl(5, nullptr);
  }
  return 0;
}

int result(int id) { return CoreControlResult(id); }
void abandon(int id) { CoreControlAbandon(id); }

bool pad(uint32_t index, const dolphin_pad& state, uint32_t sequence) {
  return SetPadState(index, state.connected, state.buttons, state.x, state.y, state.cx, state.cy,
                     state.l, state.r, state.a, state.b, sequence) != 0;
}

void frame(dolphin_frame& image) {
  image.number = GetFrame();
  image.width = FrameWidth();
  image.height = FrameHeight();
  image.rgba = FrameBuffer();
}

void discard_queued_audio() {
  if (auto* stream = Core::System::GetInstance().GetSoundStream())
    stream->GetMixer()->DiscardQueuedAudio();
}

bool mix(int16_t* pcm, uint32_t frames, uint32_t& written) {
  if (frames > static_cast<uint32_t>(AudioBufferFrames())) return false;
  written = std::clamp(MixAudio(frames), 0, static_cast<int>(frames));
  std::memcpy(pcm, AudioBuffer(), written * 2 * sizeof(*pcm));
  return true;
}

bool reset_pressed() {
  const auto cause = Core::System::GetInstance().GetProcessorInterface().GetCause();
  return (cause & ProcessorInterface::INT_CAUSE_RST_BUTTON) == 0;
}
}  // namespace dolphin_engine::port
