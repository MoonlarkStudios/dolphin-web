// SPDX-License-Identifier: GPL-2.0-or-later
#pragma once

// Diagnostic ABI only. The worker publishes its stage in the low nibble
// and increments the upper 28 bits on every transition. The browser posts
// to the existing signed tick count, which includes the running iteration.
enum audio_worker_stage {
   AUDIO_WORKER_COLD,
   AUDIO_WORKER_ADMISSION,
   AUDIO_WORKER_SLEEP,
   AUDIO_WORKER_MAINLOOP,
   AUDIO_WORKER_RETURNING,
   AUDIO_WORKER_EXIT
};

#ifdef __cplusplus
extern "C" {
#endif

// Process-lifetime atomic words. Read the stamp on both sides of the
// queue depth and core counters. A post can change depth during sleep.
const void *Browser_AudioWorkerStamp(void);
const void *Browser_AudioWorkerTicks(void);

#ifdef __cplusplus
}
#endif
