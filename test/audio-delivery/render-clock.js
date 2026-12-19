// SPDX-License-Identifier: GPL-2.0-or-later

// In Chromium the worklet global can retain its previous currentFrame
// when the graph lock is busy. An a-rate ramp is evaluated on the render
// timeline. It encodes one absolute sample index per sample independently
// of the global. Never count callbacks to synthesize a missing timestamp.
export const clockParameter = {name:'renderFrame', defaultValue:-1, automationRate:'a-rate'};

export function armClock(clock, nodes) {
  const rate = clock.sampleRate;
  const first = (Math.ceil(clock.currentTime * rate / 128) + 8) * 128;
  const last = first + rate * 64;
  if (rate !== 48000 || last >= 2 ** 24) throw Error('Invalid render clock range');
  for (const node of nodes) {
    const param = node.parameters.get(clockParameter.name);
    param.setValueAtTime(first, first / rate);
    param.linearRampToValueAtTime(last, last / rate);
  }
}

// Before the scheduled ramp the caller leaves its outputs silent.
// Validate every rendered sample, including the fractional tolerance
// for evaluating automation in float32. A missing sample invalidates
// the quantum even when its two endpoints are correct.
export function renderedFrame({renderFrame:values}, length) {
  if (values[0] === -1) return -1;
  const frame = Math.round(values[0]);
  if (values.length !== length || !Number.isSafeInteger(frame) || frame < 0)
    throw Error('Invalid sample clock');
  for (let i = 1; i < length; ++i)
    if (Math.round(values[i]) !== frame + i) throw Error('Discontinuous sample clock');
  return frame;
}
