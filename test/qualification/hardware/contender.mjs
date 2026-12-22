// SPDX-License-Identifier: GPL-2.0-or-later
// Private subprocess. Only an IPC parent can start it. Losing that parent
// stops it even if the parent cannot run its finally block.
import {readFileSync} from 'node:fs';
import {performance} from 'node:perf_hooks';

const cpu = process.argv[2];
if (!process.send || !/^\d+$/.test(cpu) ||
    /^Cpus_allowed_list:\s*(\S+)$/m.exec(readFileSync('/proc/self/status','utf8'))?.[1] !== cpu)
  throw Error('Unpinned CPU contender');

function used() {
  const {user,system} = process.cpuUsage();
  return (user + system) / 1000;
}

// Work toward a CPU-time budget per 10 ms, accounting for preemption.
// Forget outstanding debt every 200 ms. Never catch up a long stall.
let timer, immediate;
function schedule(duty) {
  clearTimeout(timer);
  clearImmediate(immediate);
  if (duty === 0) return;
  let start = performance.now(), deadline = start, base = used();
  function cycle() {
    const now = performance.now();
    if (now - start >= 200) {
      start = deadline = now;
      base = used();
    }
    deadline = Math.max(deadline + 10, now + 1);
    const target = base + duty * (deadline - start);
    while (used() < target && performance.now() < deadline) {
      // Keep most activity in userspace and bound the check interval.
      const end = performance.now() + 0.1;
      while (performance.now() < end) {}
    }
    const wait = deadline - performance.now();
    if (wait > 0) timer = setTimeout(cycle,wait);
    else immediate = setImmediate(cycle);
  }
  cycle();
}

process.on('disconnect', () => process.exit(0));
setTimeout(() => process.exit(1),30 * 60 * 1000).unref();
process.on('message', duty => {
  if (!Number.isFinite(duty) || duty < 0 || duty > 1) throw Error('Invalid contender duty');
  schedule(duty);
  if (process.connected) process.send(duty);
});
process.send('ready');
