// SPDX-License-Identifier: GPL-2.0-or-later
#pragma once
// The fake processed count becomes current only when querying the source clock.
#include <assert.h>
#include <stdbool.h>
#include <string.h>

typedef float ALfloat;
typedef unsigned ALuint;
enum { AL_SEC_OFFSET, AL_BUFFER, OPENAL_BUFSIZE = 1024 };
typedef struct {
   int rate, num_buffers, res_ptr, tmpbuf_ptr;
   ALuint source, buffers[12], res_buf[12];
   bool is_paused;
} al_t;
static al_t *browser_output;
static bool running = true, sampled;
static int played;
#define EM_ASM_INT(...) (running)
#define EMSCRIPTEN_KEEPALIVE
static void alSourceStop(ALuint source) { assert(source == 1); }
static void alSourcei(ALuint source, int key, int value) {
   assert(source == 1 && key == AL_BUFFER && value == 0);
}
static void alGetSourcef(ALuint source, int key, ALfloat *result) {
   assert(source == 1 && key == AL_SEC_OFFSET);
   *result = (ALfloat)played / browser_output->rate;
   sampled = true;
}
static void al_unqueue_buffers(al_t *al) {
   assert(sampled);
   sampled = false;
   al->res_ptr += played / 256;
   played %= 256;
}

#include "../emulatorjs/platform/openal.h"
