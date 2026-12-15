// SPDX-License-Identifier: GPL-2.0-or-later
// Included in the staged OpenAL driver after al_unqueue_buffers. All calls
// are on the browser thread, including the worker's proxied audio callback.
#include <emscripten/emscripten.h>
#include <stdio.h>
#include "pacing.h"
#include "browser.h"

static struct {
   unsigned submitted, rejected, suspended, restarts, resets, added, trimmed;
   bool playing, asleep;
} audio_stats;

void Browser_ClearAudio(void)
{
   al_t *al = browser_output;
   if (!al) return;
   alSourceStop(al->source);
   alSourcei(al->source, AL_BUFFER, 0);
   memcpy(al->res_buf, al->buffers, al->num_buffers * sizeof(ALuint));
   al->res_ptr = al->num_buffers;
   al->tmpbuf_ptr = 0;
   audio_stats.playing = false;
   ++audio_stats.resets;
}

static bool browser_accept_audio(size_t bytes)
{
   audio_stats.submitted += bytes / 4;
   if (EM_ASM_INT({ return Module['AL'].currentCtx.audioCtx.state === 'running'; }))
   {
      audio_stats.asleep = false;
      return true;
   }
   if (!audio_stats.asleep) Browser_ClearAudio();
   audio_stats.asleep = true;
   audio_stats.suspended += bytes / 4;
   return false;
}

unsigned Browser_AudioDemand(unsigned nominal, int source_rate)
{
   al_t *al = browser_output;
   if (!al || audio_stats.asleep || al->is_paused) return nominal;
   // In Emscripten 5.0.7 AL_BUFFERS_PROCESSED is cached between scheduling
   // passes. AL_SEC_OFFSET advances the source clock and includes processed
   // packets that have not been unqueued yet. Read both before reclaiming.
   ALfloat seconds = 0;
   alGetSourcef(al->source, AL_SEC_OFFSET, &seconds);
   int buffered = ((al->num_buffers - al->res_ptr) * OPENAL_BUFSIZE + al->tmpbuf_ptr) / 4;
   buffered -= (int)(seconds * al->rate);
   if (buffered < 0) buffered = 0;
   al_unqueue_buffers(al);
   const int capacity = al->num_buffers * OPENAL_BUFSIZE / 4;
   const unsigned frames = browser_audio_frames(nominal, source_rate, al->rate, buffered, capacity);
   if (frames > nominal) audio_stats.added += frames - nominal;
   else audio_stats.trimmed += nominal - frames;
   return frames;
}

const char *Browser_AudioStats(void)
{
   static char json[256];
   snprintf(json, sizeof(json),
         "{\"submitted\":%u,\"rejected\":%u,\"suspended\":%u,\"restarts\":%u,"
         "\"resets\":%u,\"added\":%u,\"trimmed\":%u,\"rate\":%d}",
         audio_stats.submitted, audio_stats.rejected, audio_stats.suspended,
         audio_stats.restarts, audio_stats.resets, audio_stats.added, audio_stats.trimmed,
         browser_output ? browser_output->rate : 0);
   return json;
}
