// SPDX-License-Identifier: GPL-2.0-or-later
// The only native bridge between the Dolphin adapter and RetroArch's web
// platform. Keep the existing JS entry points stable for the player.
#include <emscripten/emscripten.h>
#include "platform/browser.h"
#include "../libretro/frontend.h"

extern int DolphinWeb_AttachFrontend(const core_frontend *host);
extern int DolphinWeb_CanRunWorker(void);

static void reset_resampler(void *ok)
{
   *(bool*)ok = Browser_ResetResampler();
}

static void changed(enum timeline_event event)
{
   // Reset is a controller button tap. Only a successful state restore
   // invalidates the presentation epoch. OpenAL is browser-owned in both.
   bool fresh = true;
   if (event == CORE_RESTORED && !Browser_Dispatch(reset_resampler, &fresh))
      fresh = false;
   MAIN_THREAD_EM_ASM({
      Module['_DolphinWeb_ClearAudio']();
      if (!$1) console.warn('Dolphin retained resampler history after restore');
      if ($0) Module['presentation']?.reset();
   }, event == CORE_RESTORED, fresh);
}

static void unloaded(bool stopped, bool failed)
{
   MAIN_THREAD_EM_ASM({
      if ($0) Module['presentation']?.stop();
      if ($1) {
         const retire = !$0;
         queueMicrotask(() => {
            if (retire) Module['retireDolphin']();
            Module['onDolphinStop']?.();
         });
      }
   }, stopped, failed);
}

EMSCRIPTEN_KEEPALIVE int DolphinWeb_BindFrontend(void)
{
   const core_frontend host = {Browser_Dispatch, Browser_AudioFrames, changed, unloaded};
   return DolphinWeb_AttachFrontend(&host);
}

EMSCRIPTEN_KEEPALIVE int DolphinWeb_Loop(int command)
{
   switch (command)
   {
      case 0: return Browser_Fence();
      case 1: return Browser_Start(DolphinWeb_CanRunWorker);
      case 2: Browser_ResetClock(); return 1;
      default: return 0;
   }
}

EMSCRIPTEN_KEEPALIVE void DolphinWeb_ClearAudio(void) { Browser_ClearAudio(); }
EMSCRIPTEN_KEEPALIVE const char *DolphinWeb_AudioStats(void) { return Browser_AudioStats(); }
