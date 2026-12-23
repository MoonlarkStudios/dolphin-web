// SPDX-License-Identifier: GPL-2.0-or-later
// The low nibbles follow audio-guest.h and audio-worker.h. A change to
// the guest serial means a timing slice or transition, even when a chain
// returns to the same label. Neither stamp measures CPU time or proves
// that a thread stalled.
const guestStages = ['outside', 'timing', 'dispatch', 'region', 'block',
  'compile', 'install', 'idle', 'gpuWait', 'throttle'];

const word = value => value === (value >>> 0);
export function validExecution({guest, worker, ticks, dma, stream}) {
  return word(guest) && (guest & 15) < guestStages.length &&
    (worker === null || (word(worker) && (worker & 15) <= 5)) &&
    Number.isInteger(ticks) && ticks >= -3 && ticks <= 2 &&
    word(dma.withheld) && word(dma.allowed) && word(stream.withheld) && word(stream.allowed);
}

export function executionTally() {
  return {
    waitSlot:Object.fromEntries([...guestStages, 'progress'].map(name => [name, 0])),
    outside:{admissionEmpty:0, admissionPosted:0, sleepEmpty:0, sleepPosted:0,
      loopRun:0, loopBacklog:0, returning:0, unknown:0}
  };
}

// A browser post can change the queue without advancing the worker stamp.
// A running iteration itself occupies one tick. On return the worker can
// release that tick, so the queue then cannot identify a pending request.
function workerBetween(a, b) {
  if (a.worker === null || a.worker !== b.worker || a.ticks !== b.ticks || a.ticks < 0)
    return 'unknown';
  switch (a.worker & 15) {
    case 1: return a.ticks ? 'admissionPosted' : 'admissionEmpty';
    case 2: return a.ticks ? 'sleepPosted' : 'sleepEmpty';
    case 3: return a.ticks === 2 ? 'loopBacklog' : a.ticks === 1 ? 'loopRun' : 'unknown';
    case 4: return 'returning';
    default: return 'unknown';
  }
}

export function countExecution(tally, stage, a, b, frames) {
  if (stage === 'waitSlot') {
    const name = a.guest === b.guest ? guestStages[a.guest & 15] : 'progress';
    tally.waitSlot[name] += frames;
  } else if (stage === 'outside') {
    tally.outside[workerBetween(a, b)] += frames;
  }
}
