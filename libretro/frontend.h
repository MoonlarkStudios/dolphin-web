// SPDX-License-Identifier: GPL-2.0-or-later
#pragma once

// Optional host services for a statically linked frontend. All calls are
// synchronous. A plain Libretro host uses the callbacks on its own thread
// and the core's exact sample count. No platform or renderer types cross here.
#include <stdbool.h>

#ifdef __cplusplus
extern "C" {
#endif

enum timeline_event { CORE_RESET, CORE_RESTORED };
typedef struct {
  // Return false without invoking the callback if dispatch failed. The
  // context belongs to the caller and is valid only until dispatch returns.
  bool (*dispatch)(void (*callback)(void*), void* context);
  // A host with a full output queue may defer mixing by returning zero.
  unsigned (*audio_frames)(unsigned nominal);
  void (*timeline_changed)(enum timeline_event event);
  void (*unloaded)(bool stopped, bool failed);
} core_frontend;

#ifdef __cplusplus
}

namespace libretro_host {
template<class Callback>
bool invoke(const core_frontend& host, Callback callback) {
  if (host.dispatch)
    return host.dispatch([](void* context) { (*static_cast<Callback*>(context))(); }, &callback);
  callback();
  return true;
}
}
#endif
