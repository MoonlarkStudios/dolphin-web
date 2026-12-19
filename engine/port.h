// SPDX-License-Identifier: GPL-2.0-or-later
#pragma once
#include "engine.h"

namespace dolphin_engine {
class FieldControl;

// The pinned port and the native fixture each supply one implementation.
// Calls are resolved at link time, including the guest's video interrupt.
namespace port {
enum class Wait { boot, slot, field, control };
enum class Operation { save, load, stop };

bool enable_webgpu(uint32_t features);
bool initialize(bool webgpu);
bool mount(const char* path, dolphin_game& game);
bool boot(const char* path, FieldControl& fields);
bool running();
void detach();
void acknowledge();
void resume();
void pump();
double now_ms();
void pause(Wait reason, FieldControl& fields);
bool reset();
bool reset_pressed();
bool pad(uint32_t index, const dolphin_pad& state, uint32_t sequence);
void frame(dolphin_frame& image);
void discard_queued_audio();
bool mix(int16_t* pcm, uint32_t frames, uint32_t& written);

const char* state_path();
int request(Operation operation, const char* path, bool webgpu);
int result(int id);
void abandon(int id);
}  // namespace port
}  // namespace dolphin_engine
