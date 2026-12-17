// SPDX-License-Identifier: GPL-2.0-or-later
// Drive the actual OpenAL adapter with a six-packet queue. Model a cached
// processed count that becomes current only when querying the source clock.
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

int main(void) {
   al_t device = {.source = 1, .rate = 48000, .num_buffers = 6, .tmpbuf_ptr = 80 * 4};
   browser_output = &device;
   played = 255;
   assert(Browser_AudioDemand(801, 48000) == 0);
   assert(audio_stats.limited == 1 && !audio_stats.asleep);
   // One packet reclaimed. The incomplete packet needs 176 more frames.
   played = 256;
   assert(Browser_AudioDemand(801, 48000) == 176);
   assert(audio_stats.limited == 2 && audio_stats.trimmed == 801 + 625);
   // Backpressure must not prevent detection of a suspended audio context.
   device.res_ptr = 0;
   running = false;
   assert(Browser_AudioDemand(801, 48000) == 801);
   assert(!browser_accept_audio(801 * 4));
   assert(audio_stats.asleep && audio_stats.resets == 1 && audio_stats.suspended == 801);
   assert(!audio_clock.started && !device.tmpbuf_ptr && device.res_ptr == device.num_buffers);
   running = true;
   assert(browser_accept_audio(801 * 4));
   assert(Browser_AudioDemand(801, 48000) == 1068);
   assert(!audio_stats.refills);
   // Capacity minus one spare packet and the 128-frame dead band.
   assert(Browser_AudioDemand(801, 48000) == 1536 - 256 - 128);
   assert(audio_stats.refills == 1 && audio_clock.reserve_ms > 0);
   Browser_ClearAudio();
   assert(!audio_clock.started && !audio_clock.reserve_ms);
#ifdef DOLPHIN_GUEST_REFILL
   assert(strstr(Browser_AudioStats(), "\"lowWater\":false,\"boosts\":0"));
   assert(!DolphinGuestRefill(-1) && !DolphinGuestRefill(2));
   assert(DolphinGuestRefill(1));
   device.num_buffers = 10;
   device.rate = 44100;
   Browser_ClearAudio(); // Restore clears the reserve but keeps the selected policy.
   assert(Browser_AudioDemand(801, 48000) == 1672); // Six packets from an empty queue.
   assert(strstr(Browser_AudioStats(), "\"lowWater\":true,\"boosts\":1"));
   device.res_ptr = 4;
   assert(Browser_AudioDemand(801, 48000) == 534); // Normal correction at healthy lead.
   assert(boosts == 1);
   device.is_paused = true;
   Browser_ClearAudio();
   assert(Browser_AudioDemand(801, 48000) == 801 && !audio_clock.started);
   device.is_paused = false;
   assert(DolphinGuestRefill(0));
   assert(Browser_AudioDemand(801, 48000) == 1068); // Exact baseline after disabling.
   assert(strstr(Browser_AudioStats(), "\"lowWater\":false,\"boosts\":1"));
#ifdef DOLPHIN_GUEST_SERVICE
   // Early service requests at most one packet and never advance the clock.
   assert(DolphinGuestServiceFrames(384) == 279);
   assert(!DolphinGuestServiceFrames(278));
   device.tmpbuf_ptr = 72 * 4;
   assert(DolphinGuestServiceFrames(384) == 201);
   device.res_ptr = 7;
   assert(!DolphinGuestServiceFrames(384)); // Already one field of lead.
   played = 256;
   assert(DolphinGuestServiceFrames(384) == 201 && device.res_ptr == 8);
   assert(!audio_clock.reserve_ms && boosts == 1);
   running = false;
   assert(!DolphinGuestServiceFrames(384));
   running = true;
   assert(DolphinGuestRefill(1) && !DolphinGuestServiceFrames(384));
   assert(DolphinGuestRefill(0));
   Browser_ClearAudio();
   assert(!DolphinGuestServiceFrames(384));
#endif
#else
   assert(!strstr(Browser_AudioStats(), "lowWater") && !strstr(Browser_AudioStats(), "boosts"));
#endif
}
