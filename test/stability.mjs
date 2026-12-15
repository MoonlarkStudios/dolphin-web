import { audioCoverage, summarizeAudio } from './audio-schedule.mjs';
import { frameCoverage, summarizePresentation } from './presentation.mjs';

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
