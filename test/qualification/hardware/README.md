# Browser CPU qualification

These Linux profiles simulate contention on one machine. The target is
the percentage of uncontended throughput for one serial Wasm worker on
the same CPU mask. They do not specify processor generations or clock
rates. The launcher must have access to procfs and a unified cgroup v2
hierarchy.

| Profile | Physical cores | Target | Example CPU mask |
| --- | ---: | ---: | --- |
| reference | 4 | 100% | 8-11 |
| midrange | 4 | 80% | 8-11 |
| older | 4 | 65% | 8-11 |
| budget | 4 | 50% | 8-11 |
| constrained | 2 | 65% | 8-9 |
| stress | 2 | 50% | 8-9 |

## Observing background CPU load

For an engineering study launched by a local Node coordinator,
sample the coordinator's descendants and Linux CPU counters from
a spare physical core. Pass the mask actually used by the browser
and native runs. Use the coordinator's PID directly. For example,
with `study` and the `args` shell array from the
[register transfer study](../../../compiler/register-run.md#reproduction-and-decision-rule),
after a successful probe pair, run the following in Bash.

```sh
umask 077
node "$study" registerRun run "${args[@]}" "$INPUTS" >"$out-summary.json" &
runner=$!
taskset -c 0 node test/qualification/hardware/workload.mjs "$runner" 8-11 >"$out-load.json" &
observer=$!
result=0
wait "$runner" || result=$?
wait "$observer" || result=1
test "$result" -eq 0
```

The [observer](workload.mjs) takes snapshots about every 750 ms.
Active intervals have a pinned descendant surviving both snapshots.
They can include preparation and exit. Idle intervals have no
descendant at either endpoint. Remaining intervals are transitions.
The last incomplete interval is omitted. A missing active interval
or invalid accounting fails the observation. The summary contains
no process IDs, command lines or file paths.

For each group, compare CPU occupancy weighted by total ticks,
peak occupancy and the highest minimum over three consecutive
intervals. Residual occupancy subtracts the study processes seen
at both endpoints with every observed thread confined to the mask.
Sampling skew can make that subtraction negative. Count these
overruns and clamp the residual at zero. This estimate uses affinity
at the endpoints and process ticks over the full interval. A short-lived
child, a mask change or skew between scans can bias it in either direction.
Review churn, maximum interval length and scan time. Check activity
on SMT siblings and other cores separately. The observer cannot
measure shared GPU use, memory bandwidth or thermal interference.
Low residual CPU alone cannot prove isolation. There is no automatic
pass threshold. Exclude known overlap
and repeat complete affected orders. Never stop unrelated workloads.

## Running

Choose unused physical cores from one group and one logical CPU per
core. Use a nested pair for the two-core profiles. Keep unrelated work
off the selected cores and their SMT siblings. Start the Node runner
under `taskset` so every subprocess inherits its mask. The optional
pilot launches only sandboxed Chromium, a local synthetic worker and the
owned contention processes. It reports a third, held-out worker result.

```sh
taskset -c 8-11 node test/qualification/hardware/pilot.mjs midrange 8-11
taskset -c 8-9 node test/qualification/hardware/pilot.mjs stress 8-9
node --test test/qualification-hardware.test.mjs
```

Use a fresh, locally launched Playwright Chromium with its sandbox
enabled. Under the same mask, the Node integration takes this form.

```js
import {withHardware} from './hardware/index.mjs';

const {result,hardware} = await withHardware(browser, 'midrange', '8-11', async () => {
  const context = await browser.newContext();
  try {
    return await playAndMeasure(context);
  } finally {
    await context.close();
  }
});
```

Start the player inside the callback. Stop it before returning. Leave
the browser open until the API finishes. The controller samples browser
workers every 750 ms and requires at least two observations with measured
worker CPU activity. Keep contender-backed callbacks below the 30-minute
safety limit. Longer endurance sessions use the unloaded reference profile.

## Controls and evidence

* **CPU selection.** Linux `thread_siblings_list` verifies that the
  selected logical CPUs belong to different physical cores. Check the
  launcher, browser root, CDP process list, additional browser
  descendants, all visible tasks and each contender against their
  exact affinity masks. Sample active renderer `DedicatedWorker` tasks
  via `schedstat`. This covers the renderer's worker population at
  sampling instants. Identifying a particular emulation thread still
  requires its trace identity.
* **Contenders.** Reference launches none. Other profiles start one
  owned child pinned to each selected CPU. Each spends a fraction of
  every 10 ms period on integer work, corrects for preemption and
  discards excess debt after 200 ms. Up to five short trials adjust
  duty before playback. Once readings bracket the target, the controller
  halves the interval to reduce oscillation. The two-core 65% profile
  uses a median of three trial readings because one short sample proved
  unstable. Pre/post evidence uses fresh readings. The half-speed target starts with
  one continuously runnable peer per CPU. The setting then stays fixed.
  Children stop on IPC loss, timeout or callback completion. The
  controller waits for each child's exit before reporting success.
  It never changes other processes, clock governors, system quotas,
  Chromium throttling or the host's affinity configuration.
* **Throughput.** Warm up a dedicated browser worker and measure a
  dependency chain of integer multiplies, XORs and rotations. Use
  the median iterations/s of three 750 ms samples per condition.
  Before playback measure baseline then loaded. After playback reverse
  their order in a new worker. `hardware.before.percent` and
  `hardware.after.percent` are each relative to their own baseline.
  Reference repeats identical no-load conditions. `onTarget` requires
  both readings within five percentage points of target. `repeatable`
  requires at most five points between them and at most 5% change in
  the uncontended rate. Keep missed targets and report actual values.
* **Isolation limits.** No exclusive reservation is made. Observations
  include any finite `cpu.max` ceilings in visible cgroup ancestors in
  aggregate core units. A two-core quota can still allow a single
  worker to run at full speed. `noQuota` means no such ceiling was
  observed. The run's per-core `contenderPercent` is scheduled contender
  time divided by wall time. Realized shares can fall with more active
  browser threads. `unaccountedPercent` estimates the selected CPUs'
  busy share left after observed processes' CPU ticks. It can include
  short-lived owned tasks and interrupt time. `smtBusyPercent` is
  average activity on the unselected siblings. The two low-activity
  flags require at most 5% in each observation window.

Report calibration misses, CPU restrictions and other activity alongside
playback metrics. A synthetic worker's calibrated slowdown cannot predict
the precise slowdown for every guest, renderer or memory workload.
