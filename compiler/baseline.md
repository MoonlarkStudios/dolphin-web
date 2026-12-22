# CPU baseline for the PowerPC-to-Wasm compiler

**The median worker cost was 4.31× native.** Reaching 3× at that ratio
requires cutting about 30% of the browser's emulation-thread CPU time.
Reaching 2× requires about 54%. The largest measured category was running
the generated region bodies, at 60–75% of the sampled CPU time. Our
[backend plan](backend-plan.md) starts by measuring which work inside
those bodies could be removed.

## Native comparison

CPU columns are milliseconds per emulated second. For each measured
ratio `R` the required reduction for target `T` is `1 − T/R`. Speed
and p99 field time are from the unsampled browser launch.

| Scene | Native | Browser | Ratio | Cut for 3× | Cut for 2× | Paced speed | p99 ms |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| D1 | 192.2 | 839.1 | 4.37× | 31.3% | 54.2% | 99.97% | 19.3 |
| A | 147.0 | 518.3 | 3.53× | 14.9% | 43.3% | 100.05% | 19.7 |
| B | 115.0 | 501.1 | 4.36× | 31.1% | 54.1% | 91.64% | 40.8 |
| E | 120.2 | 609.6 | 5.07× | 40.9% | 60.6% | 100.00% | 27.3 |
| C | 95.0 | 308.7 | 3.25× | 7.7% | 38.4% | 99.96% | 28.0 |
| D2 | 198.6 | 846.1 | 4.26× | 29.6% | 53.0% | 99.96% | 19.5 |

The median gives each scene one vote, averaging D's two unrounded ratios
first. The worker cost in D changed by 0.8% between orders, while the
native cost changed by 3.3%. The other scenes have one timing pair each.
These results size the problem on one machine. A small improvement needs
repeated controls in both orders before it can be attributed to a change.

Every player submitted the expected fresh pictures. **B missed real time**
and had 43 fields longer than twice the target interval. Its first two
periods took 4.79 and 5.41 wall seconds for about four guest seconds each.
All six periods delivered 240 fresh pictures. Keep this run in the baseline
and repeat B before diagnosing its slowdown.

## Preparation and gameplay compilation

The [preparation clock](../browser/region-session.js) includes discovery,
planning, translation, assembly and queueing. Installation can overlap
it. Install time sums elapsed time spent attempting to compile or obtain
a region module on the CPU thread. It stayed unchanged throughout every
unsampled gameplay window. The [block JIT counter](../test/guest-profile.h)
covers the elapsed time inside ordinary block compilation during those
windows, including analysis, emission and submission when applicable.
These clocks have different scopes. Do not sum them or treat them as
thread CPU measurements.

| Scene | Prep ms | Modules | Warmed | Code MiB | Install ms | JIT calls | JIT ms |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| D1 | 6576 | 173 | 159 / 154 | 180.8 | 318.4 | 458 | 29.8 |
| A | 5013 | 143 | 139 / 139 | 136.7 | 260.4 | 310 | 27.5 |
| B | 5660 | 207 | 203 / 203 | 151.2 | 311.5 | 37541 | 446.3 |
| E | 4945 | 148 | 140 / 141 | 134.5 | 250.5 | 1446 | 62.0 |
| C | 3098 | 113 | 110 / 109 | 80.5 | 155.4 | 130 | 11.1 |
| D2 | 6435 | 173 | 155 / 159 | 180.8 | 346.5 | 468 | 32.3 |

The table uses the unsampled worker except for the second warmed count.
The two counts show [optional warmup](../browser/region-warmup.js)
completions in the unsampled and sampled launches respectively. All
compiled modules were installed in both launches. Code size counts Wasm
bytes and excludes metadata, browser allocations and compiled machine
code.

B had 37,541 JIT calls but only 2,872 successful ordinary block emissions.
Its 446 ms of elapsed JIT time cannot by itself explain the 2.19 s gap
between guest and wall time. Investigate repeated compilation, scheduling
and waits together. Keep preparation latency as a separate optimization
goal, particularly for the larger module sets.

## Where the thread spent time

Selected categories below are percentages of the **whole sampled CPU
thread**. Region control covers named dispatch, inner and exit functions.
Chaining counts selected core transfer helpers. Memory and floating
point (FP) count recognized helpers. The remaining time includes anonymous
Wasm, core dispatch, timing, other core code and time before reentry.

| Scene | Bodies | Region control | Chaining | Memory | FP | Block JIT | Unknown |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| D1 | 67.9% | 6.4% | 9.1% | 6.1% | 3.8% | 0.04% | 1.5% |
| A | 74.6% | 5.3% | 4.9% | 4.2% | 0.6% | 0.05% | 5.2% |
| B | 62.3% | 4.2% | 4.6% | 8.8% | 1.0% | 1.24% | 5.5% |
| E | 60.1% | 9.4% | 9.5% | 4.1% | 0.4% | 0.18% | 2.5% |
| C | 68.0% | 2.9% | 4.8% | 12.6% | 0.4% | 0.06% | 6.3% |
| D2 | 67.6% | 6.2% | 9.1% | 6.4% | 4.0% | 0.07% | 1.4% |

The six captures retained 90,576 samples. All 320 fields with no active
sample occurred in C. The profiler charged their active CPU to unknown.
The block JIT bucket is the core's JIT scope during gameplay. It excludes
preparation and browser compilation work on other threads.

## How much can a selective backend reach?

The top 1, 10 and 100 columns overlap and refer to named bodies only. The last
two columns model halving the cost of a group with sampled share `s`
while leaving every other cost unchanged. They give `R × (1 − s/2)`.
This is a sensitivity calculation with no added overhead. It assumes
the sampled shares apply to the unsampled timing run.

| Scene | Samples | Bodies seen | Top 1 | Top 10 | Top 100 | 2× faster top 100 | 2× faster all bodies |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| D1 | 20431 | 1765 | 5.7% | 18.9% | 36.6% | 3.57× | 2.88× |
| A | 20013 | 1765 | 3.4% | 13.3% | 33.9% | 2.93× | 2.21× |
| B | 10073 | 1089 | 3.6% | 15.3% | 36.1% | 3.57× | 3.00× |
| E | 13983 | 1564 | 2.8% | 14.5% | 32.8% | 4.24× | 3.55× |
| C | 7013 | 1034 | 3.3% | 16.6% | 38.2% | 2.63× | 2.14× |
| D2 | 19063 | 1660 | 5.8% | 20.6% | 38.3% | 3.44× | 2.82× |

Halving the cost of the hottest 100 bodies in each launch would give a
modeled median of **3.51×**. Halving the cost of **all** named bodies
would give **2.85×**, with E still at **3.55×**. Neither is a measured
speedup. To reach 3× in E through body changes alone would require
removing about 68% of the time spent inside them.

Prioritize a transformation that could apply across many fragments.
Measure register traffic on hot edges in A and D, and track the cost
of guarded memory accesses in C. In E, region control and chaining
together took about 19%. Measure which transfers can safely
stay inside one region. A faster translation phase alone would leave
most gameplay cost untouched.

## What the comparison measures

The [profiling runner](../test/desktop/README.md#profile-the-current-region-compiler)
uses three fresh launches per checkpoint. Native Dolphin runs its x86-64
JIT with Vulkan. The instrumented EmulatorJS WebGPU worker executes Wasm
produced by the C++ region translator and JavaScript module assembler.
A separate browser launch samples the emulation thread. Only the two
launches without stack sampling determine the CPU ratio.

The runtime is Dolphin Web `f4edf1b` with the profiling changes here,
using the [pinned port and native revisions](../scripts/runtime.json).
The test machine ran Linux and Chromium 145.0.7632.6 on a Ryzen 9 9900X
and GeForce RTX 5080. Both players used four physical cores, mask `8-11`.
The [earlier comparison](../BENCHMARK.md#phase-5q-native-comparison)
used a different core assignment and build. Compare each worker with
its paired native launch.

The unit is **emulation-thread CPU milliseconds per emulated second**.
For example, 500 ms means half a core at real time. The ratio divides
the browser cost by the native cost for the same checkpoint. It excludes
other threads, GPU time, preparation and the first 300 video fields after
restore. It measures the cost of executing the compiler's output during
paced gameplay. It cannot predict maximum frame rate or total CPU usage.

Both players synchronize on idle. Native uses the 1× throttle. The worker
uses mode 30, normal audio refill and RetroArch pacing. Each window covers
1,440 fields in six periods, about 24.024 emulated seconds. The runner
checks input replay, clock, affinity, picture cadence and installation.
It alternates the launch order and repeats stress scene D at the end in
reverse order. A and B target one fresh picture per field. C and E target
one per two fields.

An earlier attempt overlapped a separate browser benchmark and stopped
with status 143 during the first native launch of B. The cause of the
termination is unknown. We retained its six completed captures separately
and excluded the entire attempt. We reserved the GPU with the other team
for the new run.

## How to read the samples

The [sampler](../test/guest-cpu.mjs) requests one V8 stack per millisecond
on the guest CPU thread. It divides each field's measured CPU time after
interpreter entry among the samples in that field. It accounts separately
for time before entry. Unresolved stacks and fields without samples count
as unknown. Inlining can hide helpers, and wall-clock sampling can give
blocked work too much weight.

Named fragments are Wasm functions emitted for PowerPC regions. A fragment
can contain several guest blocks. The profiler groups a function across
call stacks within one Wasm script. It ranks these functions afresh for
each launch. A high share in one function tells us where to investigate.
It does not tell us how much of the function a compiler could remove.

The separate sampled launch can behave differently from its paired
timing run. **Sampled thread CPU was 54.6% higher in A and 9.8% lower
in B.** In A the sampled worker took 30.89 wall seconds and the
unsampled worker took 24.01. The named body share remained
between 73% and 76% across the six sampled periods, rounded to the
nearest percentage point. The difference between launches includes
scheduling and run-to-run variation. A single pair cannot isolate the
overhead of the sampler.
