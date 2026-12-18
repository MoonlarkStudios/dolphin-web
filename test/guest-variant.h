// SPDX-License-Identifier: GPL-2.0-or-later
#pragma once
// The staged interpreter reports the compiled switches independently of its manifest.
static_assert(DOLPHIN_WEB_STATIC_EXIT_LINKS);
#ifdef DOLPHIN_GUEST_CENSUS
static_assert(DOLPHIN_GUEST_DEAD_LOADS && DOLPHIN_GUEST_COMPACT_FRAME);
#endif
#if defined(DOLPHIN_GUEST_FP_GUARD) + \
    defined(DOLPHIN_GUEST_FAST_LOOKUP) + \
    defined(DOLPHIN_GUEST_CR_SELECT) + \
    defined(DOLPHIN_GUEST_DEAD_LOADS) + \
    defined(DOLPHIN_GUEST_COMPACT_FRAME) + \
    defined(DOLPHIN_GUEST_JOIN) + defined(DOLPHIN_GUEST_CHAIN) + \
    defined(DOLPHIN_GUEST_REGIONS) > 1 + defined(DOLPHIN_GUEST_CENSUS)
#error Expected an isolated direct CPU experiment
#endif
#if defined(DOLPHIN_GUEST_FP_GUARD) || \
    defined(DOLPHIN_GUEST_FAST_LOOKUP) || \
    defined(DOLPHIN_GUEST_CR_SELECT) || \
    defined(DOLPHIN_GUEST_DEAD_LOADS) || \
    defined(DOLPHIN_GUEST_COMPACT_FRAME) || \
    defined(DOLPHIN_GUEST_JOIN) || defined(DOLPHIN_GUEST_CHAIN) || defined(DOLPHIN_GUEST_REGIONS)
static_assert(DOLPHIN_WEB_DIRECT_WASM_BLOCK_DISPATCH && DOLPHIN_GUEST_FAST_EXIT);
#endif

extern "C" int DolphinGuestVariant()
{
#if defined(DOLPHIN_GUEST_REGION_FE)
  static_assert(DOLPHIN_GUEST_REGIONS && DOLPHIN_GUEST_REGION_FE);
#ifdef DOLPHIN_GUEST_REGION_MODES
#error Keep FE execution separate from the scanner
#endif
#ifdef DOLPHIN_GUEST_REGION_MSR
#ifdef DOLPHIN_GUEST_MIXER
#error Measure guarded mtmsr without the mixer probe
#endif
#ifdef DOLPHIN_GUEST_REGION_RFI
  static_assert(DOLPHIN_GUEST_REGION_XER);
#ifdef DOLPHIN_GUEST_REGION_RETURNS
#error Measure guarded rfi separately from return attribution
#endif
#ifdef DOLPHIN_GUEST_REGION_CONTINUE
  return 30;
#elif defined(DOLPHIN_GUEST_REGION_UNMATCHED)
  return 29;
#else
  return 28;
#endif
#elif defined(DOLPHIN_GUEST_REGION_RETURNS)
  static_assert(DOLPHIN_GUEST_REGION_XER);
  return 27;
#elif defined(DOLPHIN_GUEST_REGION_XER)
  return 26;
#else
  return 25;
#endif
#elif defined(DOLPHIN_GUEST_MIXER)
  return 24;
#else
  return 23;
#endif
#elif defined(DOLPHIN_GUEST_REGION_MODES)
  static_assert(DOLPHIN_GUEST_REGIONS);
  return 22;
#elif defined(DOLPHIN_GUEST_REGIONS)
  return 21;
#elif defined(DOLPHIN_GUEST_JOIN_ENTRY)
  static_assert(DOLPHIN_GUEST_JOIN && DOLPHIN_GUEST_JOIN_ENTRY);
  return 19;
#elif defined(DOLPHIN_GUEST_JOIN)
  static_assert(DOLPHIN_GUEST_JOIN);
  return 18;
#elif defined(DOLPHIN_GUEST_CENSUS)
  return 17;
#elif defined(DOLPHIN_GUEST_CHAIN)
  static_assert(DOLPHIN_GUEST_CHAIN);
  return 16;
#elif defined(DOLPHIN_GUEST_COMPACT_FRAME)
  return 15;
#elif defined(DOLPHIN_GUEST_DEAD_LOADS)
  return 14;
#elif defined(DOLPHIN_GUEST_CR_SELECT)
  return 13;
#elif defined(DOLPHIN_GUEST_FAST_LOOKUP)
  static_assert(DOLPHIN_GUEST_FAST_LOOKUP && !DOLPHIN_WEB_FALLBACK_MAP_DIAGNOSTICS);
  return 12;
#elif defined(DOLPHIN_GUEST_FP_GUARD)
  return 11;
#elif defined(DOLPHIN_GUEST_FAST_EXIT) && DOLPHIN_GUEST_FAST_EXIT
  return DOLPHIN_WEB_DIRECT_WASM_BLOCK_DISPATCH ? 10 : 9;
#else
  static_assert(DOLPHIN_WEB_DIRECT_WASM_BLOCK_DISPATCH);
  return 8;
#endif
}
