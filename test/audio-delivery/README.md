# Trace audio production and delivery

Use the [endurance setup](../endurance.md) with an existing regular player
built from the same checkout. Build the extra worker after the regular one.
The new target uses the regular region compiler and adds passive counters
and one packet tap. It has a separate frontend response file and archive.

```sh
npm run build:audio-production
export ENDURANCE_SECONDS=30 ENDURANCE_SEGMENT_SECONDS=30
export ENDURANCE_AUDIO_TRACE=early
node test/endurance.mjs > /private/regular.jsonl
ENDURANCE_AUDIO_DELIVERY=control node test/endurance.mjs > /private/control.jsonl
ENDURANCE_AUDIO_DELIVERY=worklet node test/endurance.mjs > /private/delivery.jsonl
```

Repeat with `ENDURANCE_AUDIO_TRACE=passive` to restore after compiler
preparation. Use fresh launches, the same checkpoint and CPU mask, and
reverse order on repeat passes. Do not combine this with translation
pacing, generated function trials or repeated restores. Keep raw traces,
disc images and checkpoints private.

## Regular and worklet observations

1. The regular run leaves the frontend rate alone. RetroArch can submit
   44.1 kHz buffers to a 48 kHz Web Audio context.
2. The control keeps the regular binary and requests 48 kHz from RetroArch
   in the ephemeral config. Both delivery arms verify a 48 kHz driver and
   device context. This removes rate conversion at the packet boundary.
3. The worklet arm substitutes the digest-checked diagnostic archive on
   loopback. Verify `start.probeArchiveSha256` separately from the regular
   manifest. The probe meters OpenAL after listener gain and feeds two
   dedicated, muted AudioWorklet processors on the same audio clock. One
   begins immediately. The other waits for a 38 ms initial reserve. Neither
   re-primes after a shortage. Capacity equals the live OpenAL buffer pool.
   The worklets receive each complete 256-frame stereo S16 packet before
   OpenAL queues it. Only the original path reaches the speakers.

Compare delivery paths **within the same diagnostic run**. A shadow
inherits the existing mixer demand, resampler, page scheduling, OpenAL
feedback and packetization. It cannot establish the effect of replacing
the driver, producing PCM from a different thread or raising queue depth.
Compare control and probe timings to check the cost of observation. Extra
module loading, log storage and processor setup can affect the compiler,
restore timing and memory. `restored.deliverySetupMs` and
`restored.deliveryDetachMs` record page work around the sample. The
processors stop before gameplay and aggregate analysis runs afterwards.

## Interpreting a delivery record

The driver clears prior output before the presentation reset. A ring
generation change discards old samples and allows new writes while the
consumer acknowledges the change. The fixed windows begin at the display
reset acknowledgement. Check the first five seconds in both modes and
the full first fifteen seconds in early mode. The runner rejects missing
quanta, epoch changes, suspended output, driver errors, rejected driver
frames or a mismatch between submitted frames, complete packets and the
staged tail.

The three processors each read a sample index from an audio-rate
parameter ramp. The browser can hold the worklet global clock during
audio graph changes. Chromium updates [the worklet global](https://github.com/chromium/chromium/blob/main/third_party/blink/renderer/modules/webaudio/base_audio_context.cc#L939-L953)
only after acquiring the graph lock, while [parameter automation](https://github.com/chromium/chromium/blob/main/third_party/blink/renderer/modules/webaudio/audio_param_handler.cc#L1249)
reads the destination sample frame. The diagnostic compares both clocks
without inferring a timestamp from the number of callbacks.

A repeated or skipped ramp timestamp invalidates the launch. Each
interval must have complete, consecutive samples on all three ramps.
`globalClockContinuous` fails on any hold. `heldGlobals` and `longestHold`
report total and peak affected quanta. A sample-clock observation can
survive a global hold only when all three processors independently
observe the same repeated value, both neighbors agree with the ramp,
and the global catches up. A changing lag or any other disagreement
fails the trace. Report held-clock observations separately and retain
failed launch counts. Each interval must stand on its own. A hold
that continues beyond the available confirmation at the five-second
cut invalidates that capture even if the longer trace recovers.
Never interpolate across a missing quantum.

- `production` contains changes in Libretro stereo frames requested, mixed,
  padded, handed off and accepted. Acceptance by RetroArch does not imply
  device submission. The DMA and streaming FIFO counters describe separate
  overlapping input windows with a 128-frame hop. Fresh reads exclude the
  first two windows. Never add the FIFO counts or equate them to output
  frames. Atomic snapshots can straddle one mixer call.
- `scheduleGapMs` measures uncovered OpenAL scheduling time. `live` is
  signal observed on the listener graph. A signal quantum has at least one
  channel sample above 0.00001 in absolute value. Silent or repeated inputs
  can have continuous scheduled coverage. Signal duration counts whole
  quanta and cannot establish freshness or speaker output.
- `immediate` and `buffered` report missing frames as milliseconds, split
  between generation flush, initial prefill and shortage. Compare
  `shadowOnlyMs` with `liveOnlyMs`. A gain on one side can simply be a
  shifted packet. Check first signal, longest quiet span and pre-pull depth.
  `queues` counts accepted and rejected stereo frames from reset through
  detach, including any timer overshoot. Rejection means that consumer
  lost data. `clockChanges` counts packet taps spanning an audio clock tick.
- `bins.dry` counts whole 100 ms intervals with no packet arrival, no
  listener signal and zero delivered frames from either worklet. Only
  `bracketed` dry intervals have counter observations on both sides.
  `noPull` counts those without a completed demand check and `noHandoff`
  those with no frames sent to Libretro. `noFresh` means neither FIFO
  consumed a new input window. `noDma`, `noStream` and `noInput` require
  unchanged publication and overflow counts in the named FIFO or both.
  These overlapping counts describe correlated inactivity. A clock
  boundary crossing can exclude a bin from an absence count.

Investigate guest progress when both output paths run dry with no new
input. Investigate field scheduling when new windows arrive but no frames
reach Libretro. Investigate transport when ready packets reach a worklet
through gaps in the live signal. Confirm any result with a repeat pass
and a production-rate control before changing the player.

## Where the worker waits

The production probe also samples the Libretro worker stage. Each
transition advances a serial, even on return from a synchronous browser
callback. Two reads surround the mixer counters and the engine's field
credits. The observer only reads shared memory. It never calls the engine.

`framesByStage` reports render frames at 48 kHz. Divide by 48 for
milliseconds. `all` covers the window. `shortage` covers the missing
suffix of each immediate-consumer quantum after reset. Three further
groups partition fully bracketed dry bins without a completed demand
check. `noPullWithInput` requires a publication or overflow between
samples inside the bin. `noPullWithoutInput` requires no change even
across the surrounding samples. `noPullBoundary` retains activity seen
only across a bin edge. Activity alone cannot establish that a full
packet of fresh audio was available.

| Label | Observation |
| --- | --- |
| `outside` | Between instrumented runs, including host scheduling |
| `waitSlot` | In field admission with both field credits outstanding |
| `slotOpen` | Still in admission with at least one credit free |
| `padsProxy`, `outputProxy` | Browser dispatch and return around input or output |
| `pads`, `sync` | Input callback or engine continuation and drain |
| `present` | Libretro video callback, including the direct renderer's placeholder |
| `demand`, `mix`, `handoff` | Demand check, mixer execution or audio callback |
| `resume` | Starting a stopped guest |
| `unknown` | Transition, slot release or missing closing observation |

Charge a quantum only when its two observations agree on the full
stamp. In admission the worker cannot grant another credit, so a change
from full to available makes that quantum uncertain. Split a quantum
at a bin boundary without counting any frame twice. These durations
estimate where progress stopped on the render clock. A descheduled
thread stays in its previous stage. A full slot cannot by itself
distinguish compilation, CPU execution and GPU backpressure.

## Separate guest and worker activity

Each group in `execution` partitions the corresponding `waitSlot` and `outside`
frame counts above. The trace requires activity from both writers between
arming and detach. A single interval can have no visible progress.

- A full slot brackets one guest CPU stamp at each endpoint. `progress`
  means the guest crossed a timing slice or changed phase. Otherwise the
  label identifies the phase seen at both ends. `timing` includes slice
  setup. Dispatch, region and Wasm block labels describe entry into a
  chain that can include other code. Compilation includes retry work.
  Installation includes revalidation. GPU waits cover selected CPU-side
  synchronization calls. Any phase can include a descheduled thread.
- Outside the core, stable worker stamps and tick counts distinguish an
  empty queue from a posted tick during sleep or admission. One tick in
  the RetroArch main loop includes the running iteration. Two include a
  queued iteration. During return the tick count can fall as work finishes.
  Transitions and ambiguous observations remain unknown.

## Test a guarded mixer rewind

Pair `worklet` with `guarded` using the same probe binary. Neither requests
a sliced field wait or extra audio service.

```sh
ENDURANCE_AUDIO_DELIVERY=guarded node test/endurance.mjs > /private/guarded.jsonl
```

Only the first successful restore enables the requested guard. Each FIFO
checks the last acquired window and the target's publication tag. When
the rewind would include either startup window, unseeded history or a
replaced target, it consumes the last window once and drains to the
acquired head. A tag check cannot reserve a slot against later writes.
With enough history the original repeat and fade still run.

Compare `sinceRestore` for each FIFO through the last trusted sample,
including reads before display acknowledgement. `withheld` and `allowed`
count rewind decisions. A suppressed rewind can trade old sound for
silence. Check fresh, replayed, stale, skipped and dropped windows
alongside first signal, longest quiet span and transport shortages.

## Test a refill during field admission

Use paired fresh launches with the same package, diagnostic archive,
checkpoint and CPU allocation. Keep all the worklet checks above.
Reverse the order on the next pass.

```sh
ENDURANCE_AUDIO_DELIVERY=observe node test/endurance.mjs > /private/observe.jsonl
ENDURANCE_AUDIO_DELIVERY=advance node test/endurance.mjs > /private/advance.jsonl
```

Both arms slice the existing field wait at roughly 8 ms for the first
300 fields after restore. The worker keeps its original admission
deadline. Between slices the engine command has returned. The worker
can ask the browser to mix audio synchronously without granting another
field, moving input or changing the owner of either callback.

- `observe` counts opportunities. `advance` also checks for low output
  once per wait, after each input has published at least two windows
  during that wait. `serviceProxy` covers this extra dispatch and return.
- The driver can request enough source frames to complete one packet.
  At 48 kHz the limit is 256 stereo frames. The next ordinary demand
  pays back the advance before requesting more audio. Any outstanding
  balance blocks another advance. A failed handoff ends the trial.
- A new publication can sit behind a rewind. This diagnostic deliberately
  records any stale or replayed reads during the advance. The separate
  [freshness trial](../desktop/README.md#diagnose-worker-audio-during-admission-waits)
  retains its stricter admission rule.

Read `delivery.service` after gameplay. `eligible` counts admissions
meeting the publication rule. `checks` counts actual driver inquiries,
`pulls` counts successful handoffs and `frames` must equal `debited`.
`packets` counts complete OpenAL packets assembled during those handoffs
using the change in driver writes and the staged tail. A handoff can
finish with zero packets (`withoutPacket`). Packets can include data
staged by an earlier call. Compare the `dma` and `stream` reads during
advances with `allDma` and `allStream` across the same 300 fields in
each arm. Check skipped windows and overflow as well as replay.

These field totals do not share the fixed render windows. On a slow
restore the service can outlast the worklets and extend into the
playback check. The extra demand checks can lower `noPull` even when
they deliver nothing. Evaluate listener signal, longest quiet stretch,
missing frames, fresh input and visible gameplay together. Keep the
regular player and the unsliced worklet arm as separate controls.
