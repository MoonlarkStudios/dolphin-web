// SPDX-License-Identifier: GPL-2.0-or-later
#pragma once
#include "AudioCommon/Enums.h"
#include "Common/CommonTypes.h"
#include <cassert>
#include <string>

namespace Config {
struct ConfigChangedCallbackID {};
inline auto AddConfigChangedCallback(auto) { return ConfigChangedCallbackID{}; }
inline void RemoveConfigChangedCallback(ConfigChangedCallbackID) {}
inline auto Get(auto setting) { return setting; }
constexpr auto MAIN_DPL2_QUALITY = AudioCommon::DPL2Quality::High;
constexpr float MAIN_EMULATION_SPEED = 1;
constexpr bool MAIN_AUDIO_PRESERVE_PITCH = false;
constexpr int MAIN_AUDIO_BUFFER_SIZE = 80;
inline bool MAIN_AUDIO_FILL_GAPS = true;
}

namespace AudioCommon {
struct SurroundDecoder {
  SurroundDecoder(u32, u32) {}
  void Clear() {}
  size_t QueryFramesNeededForSurroundOutput(size_t) { return 0; }
  void PutFrames(const s16*, size_t) { assert(false); }
  void ReceiveFrames(float*, size_t) { assert(false); }
};
}

struct WaveFileWriter {
  bool Start(const std::string&, u32) { return false; }
  void Stop() {}
  void SetSkipSilence(bool) {}
  void AddStereoSamplesBE(const s16*, u32, u32, int, int) { assert(false); }
};

namespace Core {
struct System {
  static System& GetInstance() { static System system; return system; }
};
enum class State { Running, Paused };
inline State GetState(System&) { return State::Running; }
}
