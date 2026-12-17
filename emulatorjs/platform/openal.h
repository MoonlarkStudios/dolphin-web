// SPDX-License-Identifier: GPL-2.0-or-later
// Included in the staged OpenAL driver after al_unqueue_buffers. All calls
// are on the browser thread, including the worker's proxied audio callback.
#include <emscripten/emscripten.h>
#include <stdio.h>
#include "pacing.h"
#include "browser.h"

static struct {
   unsigned submitted, rejected, suspended, restarts, resets, added, trimmed, limited, refills;
   bool playing, asleep;
} audio_stats;
static browser_audio_clock audio_clock;

#ifdef DOLPHIN_GUEST_REFILL
// Only the dedicated worker probes expose this switch. The harness sets
// the policy on the browser thread before requesting the replay restore.
static bool low_water;
static unsigned boosts;
EMSCRIPTEN_KEEPALIVE int DolphinGuestRefill(int enabled)
{
   if (!browser_output || (enabled != 0 && enabled != 1)) return 0;
   low_water = enabled != 0;
   return 1;
}
#endif

void Browser_ClearAudio(void)
{
   al_t *al = browser_output;
   audio_clock = (browser_audio_clock){0};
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
   int scheduled = (al->num_buffers - al->res_ptr) * OPENAL_BUFSIZE / 4;
   scheduled -= (int)(seconds * al->rate);
   if (scheduled < 0) scheduled = 0;
   al_unqueue_buffers(al);
   const int capacity = al->num_buffers * OPENAL_BUFSIZE / 4;
   const int partial = al->tmpbuf_ptr / 4;
   unsigned desired = browser_audio_frames(&audio_clock, nominal, source_rate, al->rate,
         scheduled, partial, capacity);
#ifdef DOLPHIN_GUEST_REFILL
   const unsigned ordinary = desired;
   if (low_water)
      desired = browser_audio_refill(&audio_clock, ordinary, nominal, source_rate,
            al->rate, scheduled, partial, capacity);
#endif
   const unsigned frames = browser_audio_fit(desired, source_rate, al->rate,
         al->res_ptr * OPENAL_BUFSIZE / 4, partial);
   // If there will be no write, still detect suspension and clear stale audio.
   if (!frames && !browser_accept_audio(0)) return nominal;
   if (frames < desired) ++audio_stats.limited;
#ifdef DOLPHIN_GUEST_REFILL
   if (frames > ordinary) ++boosts;
#endif
   if (frames > nominal + nominal / 3) ++audio_stats.refills;
   if (frames > nominal) audio_stats.added += frames - nominal;
   else audio_stats.trimmed += nominal - frames;
   return frames;
}

const char *Browser_AudioStats(void)
{
   static char json[256];
   snprintf(json, sizeof(json),
         "{"
#ifdef DOLPHIN_GUEST_REFILL
         "\"lowWater\":%s,\"boosts\":%u,"
#endif
         "\"submitted\":%u,\"rejected\":%u,\"suspended\":%u,\"restarts\":%u,"
         "\"resets\":%u,\"added\":%u,\"trimmed\":%u,\"limited\":%u,\"refills\":%u,\"rate\":%d}",
#ifdef DOLPHIN_GUEST_REFILL
         low_water ? "true" : "false", boosts,
#endif
         audio_stats.submitted, audio_stats.rejected, audio_stats.suspended,
         audio_stats.restarts, audio_stats.resets, audio_stats.added, audio_stats.trimmed,
         audio_stats.limited, audio_stats.refills, browser_output ? browser_output->rate : 0);
   return json;
}
