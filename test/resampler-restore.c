// SPDX-License-Identifier: GPL-2.0-or-later
#include <audio/audio_driver.h>
#include "openal-fixture.h"

// Exercise the production timeline callback with a synchronous host.
static bool dispatch = true, fresh, restored;
bool Browser_Dispatch(void (*callback)(void*), void *context)
{
   if (!dispatch) return false;
   callback(context);
   return true;
}
static void browser_event(bool loaded, bool reset)
{
   Browser_ClearAudio();
   restored = loaded;
   fresh = reset;
}
#define MAIN_THREAD_EM_ASM(code, ...) browser_event(__VA_ARGS__)
#include "../emulatorjs/dolphin.c"

// The lifecycle callbacks are linked but never called by this host.
unsigned Browser_AudioFrames(unsigned nominal) { return nominal; }
bool Browser_Start(int (*can_run)(void)) { return can_run(); }
int Browser_Fence(void) { abort(); }
void Browser_ResetClock(void) { abort(); }
int DolphinWeb_CanRunWorker(void) { abort(); }
int DolphinWeb_AttachFrontend(const core_frontend *host) { (void)host; abort(); }

static audio_driver_state_t driver;
audio_driver_state_t *audio_state_get_ptr(void) { return &driver; }
uint64_t cpu_features_get(void) { return 0; }
retro_resampler_t sinc_resampler = {.ident = "sinc"};

static size_t process(float value)
{
   float input[64], output[128];
   for (unsigned i = 0; i < 64; ++i) input[i] = value;
   struct resampler_data data = {input, output, 32, 0, driver.src_ratio_orig};
   driver.resampler->process(driver.resampler_data, &data);
   assert(data.output_frames > 0 && data.output_frames <= 64);
   size_t nonzero = 0;
   for (size_t i = 0; i < data.output_frames * 2; ++i) nonzero += output[i] != 0;
   return nonzero;
}

static void *fail_init(const struct resampler_config *config, double bandwidth,
      enum resampler_quality quality, resampler_simd_mask_t mask)
{
   (void)config;
   (void)mask;
   assert(quality == driver.resampler_quality && bandwidth == driver.src_ratio_orig);
   return NULL;
}

static void scenario(double ratio)
{
   driver.src_ratio_orig = ratio;
   driver.src_ratio_curr = ratio * 1.002;
   driver.resampler_quality = RESAMPLER_QUALITY_NORMAL;
   assert(retro_resampler_realloc(&driver.resampler_data, &driver.resampler, "CC",
         driver.resampler_quality, driver.src_ratio_orig));
   assert(driver.resampler == &CC_resampler);
   // Ordinary clears and the hardware reset button do not start a new timeline.
   driver.data_ptr = 16;
   assert(process(1.0f));
   DolphinWeb_ClearAudio();
   changed(CORE_RESET);
   assert(!restored && driver.data_ptr == 16);
   assert(process(0.0f) > 0);

   // The same signal followed by a successful restore has no old CC tail.
   assert(process(1.0f));
   changed(CORE_RESTORED);
   assert(restored && fresh && driver.data_ptr == 0);
   assert(driver.resampler == &CC_resampler && driver.src_ratio_curr == ratio * 1.002);
   assert(process(0.0f) == 0);
   assert(process(1.0f));

   // Force the real allocator down its rejection path. Reuse the old
   // handle, report failure and allow the next restore to recover.
   driver.data_ptr = 8;
   void *previous = driver.resampler_data;
   const resampler_init_t init = CC_resampler.init;
   CC_resampler.init = fail_init;
   changed(CORE_RESTORED);
   assert(restored && !fresh && driver.data_ptr == 0);
   assert(driver.resampler == &CC_resampler && driver.resampler_data == previous);
   assert(process(1.0f));
   CC_resampler.init = init;
   dispatch = false;
   changed(CORE_RESTORED);
   assert(restored && !fresh && driver.resampler_data == previous);
   dispatch = true;
   changed(CORE_RESTORED);
   assert(restored && fresh && process(0.0f) == 0);
   driver.resampler->free(driver.resampler_data);
   driver = (audio_driver_state_t){0};
}

int main(void)
{
   al_t device = {.source = 1, .rate = 48000, .num_buffers = 6};
   browser_output = &device;
   assert(browser_accept_audio(0));
   changed(CORE_RESTORED);
   assert(restored && fresh); // no active audio driver
   scenario(1.0);
   scenario(44100.0 / 48000);
}
