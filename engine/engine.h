// SPDX-License-Identifier: GPL-2.0-or-later
#pragma once
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

// One engine per module. The host serializes commands (including synchronous
// frontend dispatch). A command servicing host jobs rejects nested commands.
// No caller-supplied pointer is retained after a call.
enum { DOLPHIN_ENGINE_ABI = 1 };
typedef int32_t dolphin_status;
enum {
  DOLPHIN_OK = 0,
  DOLPHIN_BUSY,              // reentrant command or full continuation queue
  DOLPHIN_IDLE,              // continue lost the race, CPU acknowledged idle
  DOLPHIN_REJECTED,          // invalid argument, state or operation
  DOLPHIN_BOOT_FAILED,       // asynchronous boot failed and was stopped
  DOLPHIN_STOPPED_LATE,      // final drain timed out but stop was acknowledged
  DOLPHIN_FIELD_TIMEOUT,     // only stop is allowed
  DOLPHIN_CONTROL_TIMEOUT,   // discard the module, job may still own its state
  DOLPHIN_RETIRED            // failed stop or previously abandoned instance
};

typedef struct {
  char id[8];
  uint32_t pal;
  uint32_t initial_frame;
} dolphin_game;

typedef struct {
  uint32_t connected, buttons;
  int32_t x, y, cx, cy, l, r, a, b;
} dolphin_pad;

typedef struct {
  uint32_t number, width, height;
  const uint32_t* rgba;
} dolphin_frame;

// Optional renderer selection before initialization. Boot returns at the
// first acknowledged field. A clean stop permits another boot.
dolphin_status dolphin_engine_enable_webgpu(uint32_t features);
dolphin_status dolphin_engine_init(uint32_t abi);
dolphin_status dolphin_engine_boot(const char* path, uint32_t queued, dolphin_game* game);
uint32_t dolphin_engine_ready(void);
dolphin_status dolphin_engine_stop(void);

// Wait for admission before sampling fresh input. Continue only queues a
// second field. Start wakes an idle guest. Drain fences all accepted work.
dolphin_status dolphin_engine_wait_slot(uint32_t* was_full);
dolphin_status dolphin_engine_continue(void);
dolphin_status dolphin_engine_start(void);
dolphin_status dolphin_engine_drain(void);

// Publish the latest locked pad snapshot. A field already running may see
// this update. The sequence identifies the input sample, not a queued VI.
dolphin_status dolphin_engine_pad(uint32_t port, const dolphin_pad* pad, uint32_t sequence);

// Reading the software image drains the CPU. Its borrowed pixels expire on
// the next start, reset, load or stop. Audio goes to caller-owned storage in
// interleaved stereo frames. The frontend handles short pulls.
dolphin_status dolphin_engine_frame(dolphin_frame* frame);
dolphin_status dolphin_engine_mix(int16_t* pcm, uint32_t frames, uint32_t* written);

// Commands below drain automatically. States are raw bytes, without a
// frontend envelope. The caller checks game identity and format before load.
dolphin_status dolphin_engine_reset(void);
dolphin_status dolphin_engine_reset_pressed(uint32_t* pressed);
dolphin_status dolphin_engine_save(uint8_t* bytes, uint32_t capacity, uint32_t* written);
dolphin_status dolphin_engine_load(const uint8_t* bytes, uint32_t length);

#ifdef __cplusplus
}
#endif
