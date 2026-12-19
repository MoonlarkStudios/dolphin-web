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

#ifdef DOLPHIN_AUDIO_PRODUCTION
static unsigned packet_errors;
#endif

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
   audio_clock = (browser_audio_clock){0, false};
   if (!al) return;
   alSourceStop(al->source);
   alSourcei(al->source, AL_BUFFER, 0);
   memcpy(al->res_buf, al->buffers, al->num_buffers * sizeof(ALuint));
   al->res_ptr = al->num_buffers;
   al->tmpbuf_ptr = 0;
   audio_stats.playing = false;
   ++audio_stats.resets;
}

#ifdef EMULATORJS
// Only the RetroArch driver has this state. The CC filter retains both
// sample history and fractional phase outside the OpenAL queue.
bool Browser_ResetResampler(void)
{
   audio_driver_state_t *st = audio_state_get_ptr();
   const retro_resampler_t *next = NULL;
   void *data = NULL;

   st->data_ptr = 0;
   if (!st->resampler || !st->resampler_data) return true;
   // realloc frees an existing handle first. Build a replacement separately
   // so allocation failure leaves a usable driver for the restored game.
   if (!retro_resampler_realloc(&data, &next, st->resampler->ident,
            st->resampler_quality, st->src_ratio_orig))
      return false;
   st->resampler->free(st->resampler_data);
   st->resampler = next;
   st->resampler_data = data;
   return true;
}
#endif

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

static int browser_audio_scheduled(al_t *al)
{
   // In Emscripten 5.0.7 AL_BUFFERS_PROCESSED is cached between scheduling
   // passes. AL_SEC_OFFSET advances the source clock and includes processed
   // packets that have not been unqueued yet. Read both before reclaiming.
   ALfloat seconds = 0;
   alGetSourcef(al->source, AL_SEC_OFFSET, &seconds);
   int scheduled = (al->num_buffers - al->res_ptr) * OPENAL_BUFSIZE / 4;
   scheduled -= (int)(seconds * al->rate);
   if (scheduled < 0) scheduled = 0;
   al_unqueue_buffers(al);
   return scheduled;
}

#ifdef DOLPHIN_GUEST_SERVICE
// Browser-thread only. Record the staging packet before mixing and
// reconstruct actual output from driver writes after resampling.
static struct {
   unsigned accepted, credit;
#ifdef DOLPHIN_AUDIO_PRODUCTION
   unsigned rejected, suspended, errors;
#endif
   int partial;
} service;

// Referenced only by the separate admission probe. Completing one packet
// can improve lead during a stall. Don't advance the field clock here.
unsigned DolphinGuestServiceFrames(unsigned limit)
{
   al_t *al = browser_output;
#ifdef DOLPHIN_GUEST_REFILL
   if (low_water) return 0;
#endif
   if (!al || !audio_clock.started || audio_stats.asleep || al->is_paused ||
         al->rate < 32000 || al->rate > 96000 ||
         !EM_ASM_INT({ return Module['AL'].currentCtx.audioCtx.state === 'running'; }))
      return 0;
   const int scheduled = browser_audio_scheduled(al);
   const int capacity = al->num_buffers * OPENAL_BUFSIZE / 4;
   const int partial = al->tmpbuf_ptr / 4;
   if (capacity < 1024 || scheduled * 60 >= al->rate ||
         scheduled + 256 > browser_audio_target(&audio_clock, al->rate, capacity) ||
         partial >= 256) return 0;
   const unsigned frames = ((256 - partial) * 48000 + al->rate - 1) / al->rate;
   if (frames > limit || frames != browser_audio_fit(frames, 48000, al->rate,
         al->res_ptr * OPENAL_BUFSIZE / 4, partial)) return 0;
   service.partial = partial;
   service.accepted = audio_stats.submitted - audio_stats.rejected;
#ifdef DOLPHIN_AUDIO_PRODUCTION
   service.rejected = audio_stats.rejected;
   service.suspended = audio_stats.suspended;
   service.errors = packet_errors;
#endif
   return frames;
}

// A Libretro batch can return success without flushing the resampler.
// Count only complete packets appended during this synchronous handoff.
static int service_appended(int partial)
{
   const unsigned accepted = audio_stats.submitted - audio_stats.rejected - service.accepted;
   return service.partial + (int)accepted - partial;
}

#ifdef DOLPHIN_AUDIO_PRODUCTION
int DolphinGuestServicePackets(void)
{
   if (!browser_output || service.errors != packet_errors ||
         service.rejected != audio_stats.rejected || service.suspended != audio_stats.suspended)
      return -1;
   const int frames = service_appended(browser_output->tmpbuf_ptr / 4);
   if (frames < 0 || frames % 256) return -1;
   return frames / 256;
}
#endif

// Pass the outstanding source-frame balance through one synchronous
// frontend call. The trial remains the sole owner of the balance.
unsigned DolphinGuestServiceDemand(unsigned (*demand)(unsigned), unsigned nominal, unsigned prepaid)
{
   service.credit = prepaid;
   const unsigned total = demand(nominal);
   service.credit = 0;
   return total;
}
#endif

unsigned Browser_AudioDemand(unsigned nominal, int source_rate)
{
   al_t *al = browser_output;
   if (!al || audio_stats.asleep || al->is_paused) return nominal;
   int scheduled = browser_audio_scheduled(al);
   const int capacity = al->num_buffers * OPENAL_BUFSIZE / 4;
   const int actual_partial = al->tmpbuf_ptr / 4;
   int partial = actual_partial;
#ifdef DOLPHIN_GUEST_SERVICE
   if (service.credit && audio_clock.started)
   {
      // The completed packets joined the tail. Removing their full length
      // from the current lead (down to zero) also handles playback into or
      // beyond those packets. Without service the old partial would remain
      // staged. Recover that view before *both* reserve and demand decisions.
      const int appended = service_appended(actual_partial);
      scheduled = scheduled > appended ? scheduled - appended : 0;
      partial = service.partial;
   }
#endif
   unsigned desired = browser_audio_frames(&audio_clock, nominal, source_rate, al->rate,
         scheduled, partial, capacity);
#ifdef DOLPHIN_GUEST_REFILL
   const unsigned ordinary = desired;
   if (low_water)
      desired = browser_audio_refill(&audio_clock, ordinary, nominal, source_rate,
            al->rate, scheduled, partial, capacity);
#endif
   // Return the whole field grant. Only its unpaid part needs real slots.
   unsigned reserved = 0;
#ifdef DOLPHIN_GUEST_SERVICE
   reserved = service.credit < desired ? service.credit : desired;
#endif
   const unsigned frames = reserved + browser_audio_fit(desired - reserved, source_rate, al->rate,
         al->res_ptr * OPENAL_BUFSIZE / 4, actual_partial);
   // If there will be no write, still detect suspension and clear stale audio.
   if (frames == reserved && !browser_accept_audio(0)) return nominal;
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
#ifdef DOLPHIN_AUDIO_PRODUCTION
   static char json[384];
#else
   static char json[256];
#endif
   snprintf(json, sizeof(json),
         "{"
#ifdef DOLPHIN_AUDIO_PRODUCTION
         "\"capacity\":%u,\"partial\":%u,\"packetErrors\":%u,"
#endif
#ifdef DOLPHIN_GUEST_REFILL
         "\"lowWater\":%s,\"boosts\":%u,"
#endif
         "\"submitted\":%u,\"rejected\":%u,\"suspended\":%u,\"restarts\":%u,"
         "\"resets\":%u,\"added\":%u,\"trimmed\":%u,\"limited\":%u,\"refills\":%u,\"rate\":%d}",
#ifdef DOLPHIN_AUDIO_PRODUCTION
         browser_output ? (unsigned)(browser_output->num_buffers * OPENAL_BUFSIZE / 4) : 0,
         browser_output ? (unsigned)(browser_output->tmpbuf_ptr / 4) : 0, packet_errors,
#endif
#ifdef DOLPHIN_GUEST_REFILL
         low_water ? "true" : "false", boosts,
#endif
         audio_stats.submitted, audio_stats.rejected, audio_stats.suspended,
         audio_stats.restarts, audio_stats.resets, audio_stats.added, audio_stats.trimmed,
         audio_stats.limited, audio_stats.refills, browser_output ? browser_output->rate : 0);
   return json;
}
