// SPDX-License-Identifier: GPL-2.0-or-later
#include "AudioCommon/Mixer.h"
#include "Common/ChunkFile.h"
#include <algorithm>
#include <array>
#include <cassert>
#include <cstdlib>
#include <memory>

void Common::Log::GenericLogFmtImpl(LogLevel, LogType, const char*, int, fmt::string_view,
                                    const fmt::format_args&) {}
bool Common::MsgAlertFmtImpl(bool, MsgType, Common::Log::LogType, const char*, int,
                             fmt::string_view, const fmt::format_args&) {
  std::abort();
}

namespace {
// Eight FIFOs, each with a divisor and two volumes. No PCM enters a checkpoint.
using State = std::array<u8, 8 * 3 * sizeof(u32)>;

void transfer(Mixer& mixer, State& state, PointerWrap::Mode mode) {
  auto* ptr = state.data();
  PointerWrap wrap(&ptr, state.size(), mode);
  mixer.DoState(wrap);
  assert(ptr == state.data() + state.size() && !wrap.IsMeasureMode());
}

State save(Mixer& mixer) {
  State state;
  transfer(mixer, state, PointerWrap::Mode::Write);
  return state;
}

void restore(Mixer& mixer, State state) {
  transfer(mixer, state, PointerWrap::Mode::Read);
  mixer.DiscardQueuedAudio();
  assert(save(mixer) == state);
}

void push(Mixer& mixer, s16 value, size_t frames) {
  std::array<s16, 4096> input;
  input.fill(value);
  assert(2 * frames <= input.size());
  mixer.PushSamples(input.data(), frames);
  mixer.PushStreamingSamples(input.data(), frames);
}

template<size_t Frames>
auto pull(Mixer& mixer) {
  std::array<s16, Frames * 2> out;
  assert(mixer.Mix(out.data(), Frames) == Frames);
  return out;
}

bool silent(const auto& out) {
  return std::all_of(out.begin(), out.end(), [](s16 x) { return x == 0; });
}

void empty(Mixer& mixer) {
  // Stop just beyond both first dequeue boundaries. An unpublished read
  // would advance tail past head and report 255 queued granules.
  assert(silent(pull<193>(mixer)));
  assert(mixer.GetQueuedMicroseconds() == 0);
}

void scenario(bool fill) {
  Config::MAIN_AUDIO_FILL_GAPS = fill;
  auto mixer = std::make_unique<Mixer>(48000);
  empty(*mixer);
  const State initial = save(*mixer);
  // Leave both channels mid-window, including input awaiting publication.
  push(*mixer, 0x1717, 1031);
  assert(!silent(pull<467>(*mixer)));
  const auto queued = mixer->GetQueuedMicroseconds();
  assert(queued > 0 && save(*mixer) == initial && mixer->GetQueuedMicroseconds() == queued);
  restore(*mixer, initial);
  empty(*mixer);
  assert(silent(pull<2048>(*mixer)));

  // Exercise a gap-fill rewind over pre-restore slots near the ring's end,
  // partial input, and non-default rates and volumes in the restored state.
  auto fresh = std::make_unique<Mixer>(48000);
  fresh->SetDMAInputSampleRateDivisor(2250);
  fresh->SetStreamInputSampleRateDivisor(3375);
  fresh->SetStreamingVolume(31, 203);
  State checkpoint = save(*fresh);
  assert(checkpoint != initial);
  for (int i = 0; i < 32; ++i) {
    push(*mixer, 0x2e2e, 1031);
    pull<1536>(*mixer);
  }
  pull<4096>(*mixer);
  restore(*mixer, checkpoint);
  push(*mixer, 0, 128);
  push(*fresh, 0, 128);
  assert(silent(pull<4096>(*mixer)));
  assert(silent(pull<4096>(*fresh)));
  // Real input must resume at exactly the fresh mixer's offset and gain.
  push(*mixer, 0x1212, 1536);
  push(*fresh, 0x1212, 1536);
  const auto reference = pull<2048>(*fresh);
  assert(!silent(reference) && pull<2048>(*mixer) == reference);
}
}  // namespace

int main() {
  scenario(false);
  scenario(true);
}
