# Diagnose sound after a save restore

Use the [continuous test setup](endurance.md) and the same private
checkpoint for each restore. For a controlled comparison, choose the same
CPU affinity, browser and package as the regular run. Capture a baseline
without diagnostics, then collect the timing trace.

```sh
export ENDURANCE_SECONDS=90 ENDURANCE_SEGMENT_SECONDS=30
node test/endurance.mjs > /private/baseline.jsonl
ENDURANCE_AUDIO_TRACE=1 node test/endurance.mjs > /private/audio.jsonl
```

Each invocation uses one worker for three restores. Compare the first
restore with both later ones inside each process. Verify all three
segments passed. Repeat in fresh browsers to check variability. Leave
display diagnostics off when measuring the audio schedule.

The timing run uses the unchanged regular package. It observes the
existing browser callbacks without changing the refill policy or asking
the core to advance. The first 30-second window of each segment includes
`audio.restore`. Its clocks have two distinct origins.

- `startup` starts at the presentation reset immediately after the driver
  clears the old audio. It ends at the playback baseline after the core
  and presenter acknowledgments. `startupGapMs` covers this interval
  only. `firstMs` and `firstSignalMs` are measured from the same reset
  to the start of the first scheduled buffer and the first buffer with
  detectable signal. These can extend into playback.
- `gameplay` covers the first normal window, which the trace must
  reproduce. `firstSecondGapMs`, `nextFourSecondsGapMs` and `remainingGapMs`
  partition the window's uncovered time at one and five seconds.
  Differences up to 0.02 ms can result from rounding.

In both summaries, `first` describes the first hole lasting at least
50 ms, with its offset relative to that summary's origin. Repeated
timely scheduler ticks with empty queues and no intervening producer
calls contribute to `emptyNoPollMs`. This means OpenAL received no new
work over the measured span. It cannot identify which part of the
emulator stalled. `emptyWithPollMs` counts empty ticks with intervening
polls or submissions. `pendingMs` counts unscheduled backlog. Time in
excess of two 25 ms scheduler periods contributes to `lateTimerMs`.
`otherMs` holds ambiguous edges. The five bins sum to uncovered time.
`fences` overlaps those bins and measures time inside existing synchronous
waits, including the generation check. Never add it to the total.

Only aggregate counts and timings are written. The timing trace observes
the first window and sends event timestamps to the local runner at the
window boundary. That overhead can affect subsequent windows. Use the
ordinary run for sustained speed. This test measures the audio schedule
and cannot establish listener gain, speaker output or perceived quality.
