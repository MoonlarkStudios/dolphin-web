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

The largest distinct compatibility question is `CPUThread = False`.
It changes how the guest CPU and GPU synchronize. Restricting a browser
to two physical cores still leaves the current threaded engine running.
Verify single-threaded boot, field scheduling, restores and shutdown
before enabling those profiles. Treat memory card sizes as a storage
compatibility change. Test arbitrary mipmap detection with upscaling or
anisotropy where its [sampling correction](https://github.com/dolphin-emu/dolphin/blob/e22551eae1c84a7e4d0b6a5c519ef4ed4ef69df1/Source/Core/VideoCommon/TextureCacheBase.cpp#L1082-L1094)
can affect the result.

Separately, 74 default-enabled frame patch entries are absent. Some
address audio and save compatibility. Dolphin [loads those patches](https://github.com/dolphin-emu/dolphin/blob/e22551eae1c84a7e4d0b6a5c519ef4ed4ef69df1/Source/Core/Core/PatchEngine.cpp)
through a separate mechanism. Any future support needs to preserve
exact region and revision matching, named enabled entries, and their
conditional writes. The build leaves patches and cheat lists out.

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
