import { audioCoverage, summarizeAudio } from './audio-schedule.mjs';
import { frameCoverage, summarizePresentation } from './presentation.mjs';

export function segmentCount(value, profile, seconds) {
  if (value === undefined) return 1;
  const count = Number(value);
  if (profile !== 'stability' || !Number.isInteger(count) || count < 1 || count > 10 || count * seconds > 600)
    throw Error('BENCH_SEGMENTS requires stability, 1–10 segments and at most 600 measured seconds');
  return count;
}

// Each segment starts from the same save in one browser. The GPU epoch
// proves that the previous timeline did not leak through a rejected reload.
// Keep the single-run output stable and retain every repeated segment.
export async function measureSegments(count, measure) {
  if (count === 1) return measure();
  const segments = [];
  for (let i = 0; i < count; ++i) {
    const sample = await measure();
    const epoch = sample.gpu.epoch;
    if (!Number.isSafeInteger(epoch) || epoch <= (segments.at(-1)?.gpu.epoch ?? 0))
      throw Error('Missing presentation reset between segments');
    segments.push(sample);
  }
  const sum = fn => segments.reduce((total, s) => total + fn(s), 0);
  const seconds = sum(s => s.seconds);
  const round = n => Math.round(n * 100) / 100;
  return {
    seconds:round(seconds),
    speedPercent:round(sum(s => s.speedPercent * s.seconds) / seconds),
    changedHz:round(sum(s => s.changedHz * s.seconds) / seconds),
    newHz:round(sum(s => s.presentation.new) / seconds),
    longestChangeGapMs:Math.max(...segments.map(s => s.longestChangeGapMs)),
    uncoveredMs:round(sum(s => s.audio.uncoveredMs)),
    rejected:sum(s => s.audio.driver.rejected),
    restarts:sum(s => s.audio.driver.restarts),
    segments
  };
}

// Split the two traces offline. Polling the guest at each boundary would
// drain in-flight work and can itself cause an audio gap. Each clock keeps
// its own endpoints, including any final wait for the guest to stop.
export function summarizeStability(audio, presentation, seconds) {
  const result = {audio:summarizeAudio(audio), presentation:summarizePresentation(presentation)};
  const count = Math.floor(seconds / 30);
  if (count < 2) return result;
  const boundary = (trace, i) => i === count ? trace.to : trace.from + (trace.to - trace.from) * i / count;
  result.windows = Array.from({length:count}, (_, i) => {
    const from = boundary(audio, i), to = boundary(audio, i + 1);
    const intervals = audio.intervals.filter(b => b.at < to && b.end > from);
    const sound = audioCoverage({from, to, intervals});
    const start = boundary(presentation, i), end = boundary(presentation, i + 1);
    // Assign a swap on a shared boundary to the later window exactly once.
    const inside = at => at >= start && (at < end || (i === count - 1 && at === end));
    const frames = presentation.frames.filter(f => inside(f.at));
    const changes = presentation.changeTimes?.filter(inside).length;
    const video = frameCoverage({from:start, to:end, frames});
    return {
      seconds:sound.seconds, uncoveredMs:sound.uncoveredMs, leadP50Ms:sound.leadP50Ms,
      nonSilent:sound.nonSilent, new:video.new, newHz:video.newHz,
      ...(changes !== undefined && {changedHz:Math.round(changes * 100000 / (end - start)) / 100}),
      p95Ms:video.p95Ms, p99Ms:video.p99Ms, longestMs:video.longestMs
    };
  });
  return result;
}
