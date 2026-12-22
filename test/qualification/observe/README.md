# Observe a real Dolphin Web client

Use an authorized, locally served ROMD portal or player. The observer cannot
sign in, select a game or launch the player. Review the local source before
using it. No remote script, browser extension or browser security change
is required.

Run `node test/qualification/observe/devtools.mjs` in the Dolphin Web
checkout. Save stdout as a temporary browser DevTools snippet. Run it
once in the desired frame. It defines `dolphinClient` and waits.

## Check capabilities before launch

Run `dolphinClient.probe()` in the portal or player console. No emulator
or game is required. To save just the flags in a console with the DevTools
`copy` helper, use the following command.

```js
copy(JSON.stringify(dolphinClient.probe()))
```

The result applies to the selected frame. Portal and player isolation
policies can differ. A false flag means the API was absent, inaccessible
or failed Wasm validation. WebGL2 and WebGPU flags indicate API exposure.
The probe never requests a GPU device or tests gameplay. It installs no
observation hooks and exports no page or device identifiers.

Save one result per file. Run `node test/qualification/report.mjs --client FILE.json`
for either capabilities or playback results.

## Observe gameplay

1. Select the running Dolphin player frame and load the snippet there
   if needed. In that frame's console, opt into the measurements you want. All
   switches default to false.

   ```js
   dolphinClient.start({overlay:true, motion:true, sync:true})
   ```

2. Let gameplay settle for several seconds so audio buffers scheduled
   before installation can drain. Call `dolphinClient.reset()` immediately
   before the chosen window. Keep the player visible and unpaused. A
   window with at least 1,000 gaps helps distinguish p99.9 from the
   maximum. `dolphinClient.sample()` reads current aggregates.
3. To stop and remove the hooks, call `dolphinClient.stop()` once. To
   capture its result as JSON instead, use the following single command
   in a console with the DevTools `copy` helper. Save only that JSON as a
   local file. The snippet itself never writes files or transmits data.

   ```js
   copy(JSON.stringify(dolphinClient.stop()))
   ```

For another run in the same frame, call `start` again. On a client without
`copy`, save the output of `JSON.stringify(dolphinClient.stop())` without
the console's surrounding quotes. Do not share logs or screenshots.

## Interpreting the report

- `raf` counts page callbacks. `worker.fresh` requires worker diagnostics
  enabled at launch and times new guest frame submissions. One-second
  `motion` samples count visible canvas changes, which may be stationary
  during normal gameplay. None of these can establish physical presentation.
- `motion.belowThreshold` counts additional pairs that differ in RGB
  but miss the coarse motion threshold. Compare consecutive 80 × 60
  samples at pixels visible in the later image. A detected change needs
  eight pixels with summed absolute RGB differences greater than six.
  Zero in both counters cannot rule out changes lost to downsampling or
  movement between samples.
- `worker.render` uses the worker statistics already delivered to the
  page. It reports increases in draws, presents, pipeline and bind group
  misses, and skipped draws. The observer omits this group if counters
  are incomplete, decrease across the boundaries or span a reset.
  Counts can include a message sent before reset but delivered after it.
  Presents count replay commands even when they queue no backbuffer.
  Draws may run ahead of swaps. These counters cannot establish GPU
  completion or a change in image content. Earlier files omit them.
- The longest complete callback and fresh-picture gaps have an end time
  relative to reset. Supported browsers also report aggregate long tasks
  and the longest completed task on the page thread. Its work may include
  other frames sharing the same thread. Canvas sampling has its own
  maximum cost. No task identities or screenshots are exported.
- `sync` drains guest work at each boundary, which can stall playback.
  `guest` measures GameCube clock progress between fences. If sync, tick
  or frame exports are missing, `capabilities.fence` is false and the
  observer skips both fences. Optional unavailable fields are omitted.
  Check `hidden`, `paused`, `resets`, `fenceFailures` and audio validity
  before comparing observations.
- Percentiles cover up to the most recent 4,096 complete intervals.
  Counts and maxima cover the observation window. The overlay, DevTools,
  readback and instrumentation can all affect timing.
- Audio measures scheduled coverage on the audio context clock. Complete
  interior gaps of at least one microsecond count toward `interiorGaps`.
  The `near435` subset spans 4.30 to under 4.40 ms. Both exclude clipped
  leading and trailing gaps, which still contribute to uncovered time.
  The worst gap ends at an offset on the audio context clock. Offset
  comparisons with the page are approximate even if both advanced for
  the same length of time. Discard alignments on clock changes or pauses.
  Input counters show event activity and sampled controller changes. Neither
  audible playback nor end-to-end input latency can be inferred.
  Wasm memory is backing capacity. SIMD, tail-call and threads probes validate
  modules without launching workers. Availability of shared memory and
  cross-origin isolation are reported separately.

Import one completed aggregate report per file, up to 16 KiB each.
`readClient(path)` accepts a file and `validateClient(parsed)` accepts
already parsed JSON. Both return a fresh, checked object with fixed fields
and numeric or boolean values only. Both are synchronous exports from
`./devtools.mjs`. This evidence is operator-reported. It cannot verify a
particular build, device identity, workload or CPU cost.
