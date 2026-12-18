# GameCube game settings

The locally linked Libretro, EmulatorJS and direct browser players share
[one build policy](../scripts/game-settings.mjs). The policy adds
`Video_Settings.CPUCull` to the pinned port's nine settings. Dolphin
chooses the value at boot using its [normal profile precedence](https://github.com/dolphin-emu/dolphin/blob/e22551eae1c84a7e4d0b6a5c519ef4ed4ef69df1/Source/Core/Core/ConfigLoaders/GameConfigLoader.cpp#L33-L58).
No host selects a game by ID or writes a user override. The original
standalone player copied by `npm run build` retains the port's original
filter and its reproducible binary hashes.

Dolphin can discard a batch of triangles before issuing a draw if none
of them can contribute to the picture. The [upstream performance report](https://dolphin-emu.org/blog/2023/02/12/dolphin-progress-report-december-2022-january-2023/)
explains both the reduction in GPU work and the cost of doing more work
on the CPU. Leave the default off. All eight opt-ins at this revision
come from Dolphin. Seven extend an existing profile and one adds a file.
Four of these families also have CPU threading overrides that the port
does not apply. Culling alone cannot establish compatibility.

## Coverage at the pinned revision

The [port's filter](https://github.com/Remenby31/wasm-dolphin/blob/aff2fd53b0a5d28c6615c83607978d6e80bcd54f/tools/gamesettings-filter.mjs)
selects 596 INI files with prefixes G, D, P or U. These include regional
variants, a shared profile and some demos for other hardware. File counts
cannot be read as counts of playable titles.

| Profile set | Files with settings | Distinct section/key pairs | Assignments |
| --- | ---: | ---: | ---: |
| Dolphin source under this prefix filter | 319 | 43 | 512 |
| Pinned port | 193 | 9 | 246 |
| Locally linked players | 194 | 10 | 254 |

The existing filter keeps `Core.MMU`, `Core.FPRF`,
`Video_Settings.SafeTextureCacheColorSamples` and six `Video_Hacks`
settings covering XFB and EFB copies, CPU access, bounding boxes,
deferred copies and vertex rounding.
The following 33 keys remain excluded. Counts in parentheses are source
assignments. Matching defaults describe the regular player with no
diagnostic overrides.

| Reason to review separately | Omitted settings |
| --- | --- |
| Match regular defaults | ImmediateXFBEnable (116), SyncOnSkipIdle (8), ForceTextureFiltering (7), HLE_BS2 (3), FastDepthCalc (2), VISkip (2), EnablePixelLighting (1) |
| Threading and CPU behavior | CPUThread (44), DisableICache (4), JITFollowBranch (3), DivByZeroExceptions (2), PageTableFastmem (2) |
| Storage and boot | MemoryCardSize (8), ProgressiveScan (1) |
| Rendering accuracy and timing | EFBEmulateFormatChanges (5), EarlyXFBOutput (4), ArbitraryMipmapDetection (4), EFBAccessTileSize (1), MissingColorValue (1) |
| Presentation and backend support | SuggestedAspectRatio (10), PerfQueriesEnable (3), WidescreenHeuristicStandardRatio (2), WidescreenHeuristicWidescreenRatio (2), WidescreenHeuristicAspectRatioSlop (1), MSAA (1), CapImmediateXFB (1) |
| Stereo output | StereoConvergence (14), StereoEFBMonoDepth (1) |
| Peripheral or other hardware | HSPDevice (1), Overclock (1), OverclockEnable (1), FastTextureSampling (1), RealWiiRemoteRepeatReports (1) |

## CPU and GPU threading

All 44 threading overrides request `CPUThread = False` at family scope.
The player still defaults to separate CPU and video threads. In [single-core
mode](https://github.com/dolphin-emu/dolphin/blob/e22551eae1c84a7e4d0b6a5c519ef4ed4ef69df1/Source/Core/Core/Core.cpp#L606-L619)
Dolphin runs FIFO processing on the guest CPU thread. RetroArch and the
browser's WebGPU replay worker still have separate responsibilities.
Restricting the browser to two physical cores leaves this choice unchanged.

Use the [threading comparison](../test/endurance.md#cpu-and-gpu-threading)
to test the local profile path before changing the build filter. Check
FIFO warnings, field scheduling, same-mode and cross-mode restores, and
shutdown on affected discs. A performance result from an unrelated game
cannot establish whether an override fixes the original compatibility issue.

Treat memory card sizes as a storage
compatibility change. Test arbitrary mipmap detection with upscaling or
anisotropy where its [sampling correction](https://github.com/dolphin-emu/dolphin/blob/e22551eae1c84a7e4d0b6a5c519ef4ed4ef69df1/Source/Core/VideoCommon/TextureCacheBase.cpp#L1082-L1094)
can affect the result.

## Frame patches

The build excludes frame patches and cheat lists. The [source audit](../test/frame-patches.mjs)
finds 97 patch definitions in 87 files. Of these, 74 default-enabled
entries cover 31 families. One entry applies to a family, 71 to exact
disc IDs and two to specific revisions. A name alone cannot identify a
patch. The audit hashes each enabled definition with its source filename
and ordered writes. It counts 190 writes, including 25 conditional writes.
One file includes both an enabled and an optional definition.

Of the 74 entries, 29 also belong to families requesting single-core
mode. Evaluate each change separately and then together. Keep selection and
application in [Dolphin's patch engine](https://github.com/dolphin-emu/dolphin/blob/e22551eae1c84a7e4d0b6a5c519ef4ed4ef69df1/Source/Core/Core/PatchEngine.cpp#L177-L357),
which resolves enabled names and checks the guest state before writing.
Before shipping a patch, test the exact affected revision, guard mismatch,
repeated application, restore and invalidation of already compiled code.
Use disposable storage for changes affecting memory cards. Keep optional
definitions, Action Replay and Gecko codes out of the build.

## Verify or update the policy

After the [source build](README.md#build-on-linux-x86-64), run
`node --test test/game-settings-audit.mjs` to print the inventory from
the checked-out sources. The test runs the pinned filter twice and
compares every result with the staged directory. Run
`npm run test:emulatorjs-build` after building the player and
`DOLPHIN_TEST_REGIONS=1 node --test test/direct-build.mjs` after
`npm run build:direct-regions` to check the embedded files.

Changing even one setting changes the output directory name and the
link command. Review the complete set of names and values before
updating the [expected digest](../test/linked-settings.mjs). The digest
covers sorted filenames and contents with a NUL after each field.
When the upstream filter adopts CPU culling, remove the local addition
and recheck the linked profiles. Keep old and new performance runs on
the same saves, with presentation counters collected separately from
ordinary audio timing.
