// SPDX-License-Identifier: GPL-2.0-or-later
// Staged into a disposable NoGUI build only. All three entry points
// (after_load, pad and end_field) run on the guest CPU thread.
#pragma once

#include <array>
#include <atomic>
#include <chrono>
#include <cstdio>
#include <cstdlib>
#include <ctime>
#include <string_view>

#include <fmt/format.h>
#include <fmt/ranges.h>
#include <picojson.h>

#include "Core/Config/GraphicsSettings.h"
#include "Core/Config/MainSettings.h"
#include "Core/Config/SessionSettings.h"
#include "Core/CoreTiming.h"
#include "Core/HW/SystemTimers.h"
#include "Core/Host.h"
#include "Core/PowerPC/PowerPC.h"
#include "Core/System.h"
#include "InputCommon/GCPadStatus.h"
#include "VideoCommon/VideoBackendBase.h"
#include "VideoCommon/VideoConfig.h"
#include "VideoCommon/VideoEvents.h"
#include "guest-replay.h"

namespace desktop_replay {
using guest_replay::period;
using guest_replay::periods;
using guest_replay::warmup;
constexpr unsigned fields = period * periods;

inline bool requested() {
  const char* value = std::getenv("DOLPHIN_DESKTOP_REPLAY");
  return value && std::string_view(value) == "1";
}

struct PresentCounts {
  unsigned total = 0, fresh = 0;
};

struct Sample {
  u64 ticks;
  double cpu;
  PresentCounts video;
};

inline guest_replay::Sequence sequence;
inline bool active = false;
inline std::array<double, fields + 1> timeline;
inline std::array<Sample, periods + 1> samples;
// The GPU is the only writer. Publish both counters as a single snapshot.
inline std::atomic<PresentCounts> presented{PresentCounts{}};
static_assert(decltype(presented)::is_always_lock_free);

inline GCPadStatus pad(int port) {
  GCPadStatus result{};
  result.isConnected = port == 0;
  if (result.isConnected) {
    const auto input = sequence.poll();
    result.stickX = input.x;
    if (input.a) {
      result.button = PAD_BUTTON_A;
      result.analogA = 255;
    }
  }
  return result;
}

inline void finish(Core::System& system) {
  // No allocation, formatting or IPC in the measurement window.
  const auto& adapters = g_backend_info.Adapters;
  const auto selected = static_cast<std::size_t>(Config::Get(Config::GFX_ADAPTER));
  const auto& adapter = adapters.empty() ? g_backend_info.AdapterName :
                        adapters[selected < adapters.size() ? selected : 0];
  auto result = fmt::format(
      R"([desktop-profile]{{"warmup":{},"fields":{},"polls":{},"hash":{},)"
      R"("cpu":"{}","renderer":"{}","dualCore":{},"speed":{},"frequency":{},"fused":{},)"
      R"("adapter":{},"syncOnIdle":{},"timeline":[{}],"samples":[)",
      warmup, fields, sequence.polls, sequence.hash, system.GetPowerPC().GetCPUName(),
      g_video_backend->GetConfigName(), system.IsDualCoreMode(),
      Config::Get(Config::MAIN_EMULATION_SPEED), system.GetSystemTimers().GetTicksPerSecond(),
      int(Config::Get(Config::SESSION_USE_FMA)), picojson::value(adapter).serialize(),
      Config::Get(Config::MAIN_SYNC_ON_SKIP_IDLE), fmt::join(timeline, ","));
  for (unsigned i = 0; i <= periods; ++i) {
    if (i) result += ',';
    const auto& s = samples[i];
    result += fmt::format(R"({{"wall":{},"ticks":{},"cpu":{},"presents":{},"newPresents":{}}})",
                          timeline[i * period], s.ticks, s.cpu, s.video.total, s.video.fresh);
  }
  result += "]}";
  std::puts(result.c_str());
  std::fflush(stdout);
}

inline void end_field() {
  if (!active || ++sequence.field < warmup) return;
  const unsigned i = sequence.field - warmup;
  using Milliseconds = std::chrono::duration<double, std::milli>;
  timeline[i] = Milliseconds(std::chrono::steady_clock::now().time_since_epoch()).count();
  if (i % period) return;
  auto& system = Core::System::GetInstance();
  timespec cpu{};
  if (clock_gettime(CLOCK_THREAD_CPUTIME_ID, &cpu) != 0) {
    active = false;
    std::perror("Guest thread clock");
    Host_Message(HostMessageID::WMUserStop);
    return;
  }
  samples[i / period] = {system.GetCoreTiming().GetTicks(), cpu.tv_sec * 1000.0 + cpu.tv_nsec / 1e6,
                         presented.load(std::memory_order_relaxed)};
  if (i == fields) {
    active = false;
    finish(system);
    Host_Message(HostMessageID::WMUserStop);
  }
}

inline void after_load(Core::System& system, bool applied) {
  if (!requested()) return;
  // The stock after-load callback fires even after a failed load and undo.
  if (!applied || active || sequence.field != 0) {
    active = false;
    std::fputs("Desktop replay requires one successful checkpoint load\n", stderr);
    Host_Message(HostMessageID::WMUserStop);
    return;
  }
  static auto hook = system.GetVideoEvents().vi_end_field_event.Register(end_field);
  static auto video = system.GetVideoEvents().after_present_event.Register([](const PresentInfo& info) {
    auto counts = presented.load(std::memory_order_relaxed);
    ++counts.total;
    if (info.reason != PresentInfo::PresentReason::VideoInterfaceDuplicate)
      ++counts.fresh;
    presented.store(counts, std::memory_order_relaxed);
  });
  active = true;
}
}  // namespace desktop_replay
