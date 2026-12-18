// SPDX-License-Identifier: GPL-2.0-or-later
import {summarizePresentation} from './presentation.mjs';
import {queueSummary} from './display-queue.mjs';

// Match the worker's epoch timestamps to the emulation thread's Chromium
// trace clock. Use one page mark at either end to check for clock drift.
export function fieldWindow(marks, start, finish, scope = 'display') {
  function stamp(...names) {
    const matched = marks.filter(mark => names.includes(mark.name));
    if (matched.length !== 1 || !Number.isSafeInteger(matched[0].ts))
      throw Error('Missing or duplicate ' + scope + ' clock mark');
    return matched[0].ts / 1000;
  }
  const a = stamp('dolphin.' + scope + '.start'), b = stamp('dolphin.' + scope + '.finish');
  const first = stamp('dolphin.break.0', 'dolphin.field.0');
  const last = stamp('dolphin.break.1440', 'dolphin.field.1440');
  const offset = start - a, driftMs = Math.abs(finish - b - offset);
  if (!Number.isFinite(driftMs) || driftMs > 1 || !(a < first && first < last && last < b))
    throw Error('Guest and ' + scope + ' clocks disagree');
  return {from:first + offset, to:last + offset, driftMs};
}

export async function traceDisplay(page, finishTrace) {
  const anchor = name => page.evaluate(name =>
    performance.timeOrigin + performance.mark('dolphin.display.' + name).startTime, name);
  const start = await anchor('start');
  let window;
  return {
    async finish() {
      const end = await anchor('finish');
      const marks = await finishTrace();
      window = fieldWindow(marks, start, end);
      return marks.filter(mark => !mark.name.startsWith('dolphin.display.'));
    },
    summarize(frames, initial, queue) {
      return displaySummary(window, frames, initial, queue);
    }
  };
}

export function displaySummary({from, to, driftMs}, frames, initial, queue) {
  for (let i = 0; i < frames.length; ++i) {
    if (!Number.isFinite(frames[i].at) || (i && frames[i - 1].at > frames[i].at))
      throw Error('Invalid presentation clock');
  }
  const offset = frames.findLastIndex(f => f.at <= from);
  const last = frames.findLastIndex(f => f.at <= to);
  if (offset < 0 || last <= offset || last === frames.length - 1 ||
      !Number.isSafeInteger(initial) || initial < 0)
    throw Error('Presentation samples do not bracket the guest window');
  let previous = initial;
  for (let i = offset; i <= last; ++i) {
    const {dropped} = frames[i];
    if (!Number.isSafeInteger(dropped) || dropped < previous)
      throw Error('Invalid presentation drop counter');
    previous = dropped;
  }
  // Attribute a change at the first canvas submission that reported it.
  const before = frames[offset].dropped;
  return {...summarizePresentation({from, to, frames:frames.slice(offset + 1, last + 1)}),
    ...(queue && {queue:{mode:queue, ...queueSummary(frames.slice(offset, last + 1))}}),
    dropped:previous - before, priorDrops:before - initial, driftMs};
}
