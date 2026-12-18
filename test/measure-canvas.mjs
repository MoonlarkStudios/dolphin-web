// Runs inside the browser. A core counter can advance even when the displayed
// image is unchanged. Sample the canvas the same way on both rendering paths.
export async function measureCanvas({seconds, clockHz, captureVideo = true}) {
  const {canvas, ticks, stick, audioRunning, startProfile} = window.scene;
  const stream = captureVideo ? canvas.captureStream(60) : null;
  const video = document.createElement('video');
  video.muted = true;
  video.srcObject = stream;
  const sample = new OffscreenCanvas(96, 72);
  const ctx = sample.getContext('2d', {willReadFrequently:true});
  let previous, firstFrame, lastFrame, lastChange, capture, unobserve;
  const gaps = [];
  let seen = 0, changes = 0;
  const observe = (_, frame) => {
    const now = performance.now();
    ctx.drawImage(video, 0, 0, sample.width, sample.height);
    const pixels = ctx.getImageData(0, 0, sample.width, sample.height).data;
    firstFrame ??= frame.presentedFrames;
    lastFrame = frame.presentedFrames;
    seen++;
    if (previous) {
      let changedPixels = 0;
      for (let i = 0; i < pixels.length; i += 4) {
        const delta = Math.abs(pixels[i] - previous[i]) + Math.abs(pixels[i + 1] - previous[i + 1])
          + Math.abs(pixels[i + 2] - previous[i + 2]);
        if (delta > 6 && ++changedPixels >= 8) {
          changes++;
          if (lastChange !== undefined) gaps.push(now - lastChange);
          lastChange = now;
          break;
        }
      }
    }
    previous = pixels;
    capture = video.requestVideoFrameCallback(observe);
  };
  try {
    if (stream) await video.play();
    if (!audioRunning()) throw Error('Audio is suspended');
    const startTicks = ticks();
    const probe = startProfile?.();
    const move = probe?.stick ?? stick;
    const finishAudio = window.beginAudioAudit?.();
    const frames = [];
    const runtime = window.EJS_emulator?.Module;
    if (finishAudio) unobserve = runtime.presentation.observe((kind, at) => frames.push({kind, at}));
    const start = performance.now();
    lastChange = start;
    const until = ms => new Promise(resolve => setTimeout(resolve, start + ms - performance.now()));
    if (stream) capture = video.requestVideoFrameCallback(observe);
    // Repeat the Phase 3A movement every four seconds.
    for (let at = 0; at < seconds * 1000; at += 4000) {
      for (const [offset, x] of [[300, 1], [950, -1], [2250, 1], [2900, 0]]) {
        await until(at + offset);
        move(x);
      }
    }
    await until(seconds * 1000);
    const elapsed = (ticks() - startTicks) / clockHz;
    const end = performance.now();
    const wall = (end - start) / 1000;
    const audio = finishAudio?.();
    const profile = probe?.stop();
    if (audio) {
      if (capture !== undefined) video.cancelVideoFrameCallback(capture);
      capture = undefined;
      await runtime.presentation.flush();
    }
    if (!(elapsed > 0) || (captureVideo && changes < 2) || !audioRunning())
      throw Error('No gameplay progress, audio or changing video');
    // Reconstruct the observed change times before sorting the gap sample.
    // The window report runs off this trace, with no extra reads in the loop.
    let changeTimes;
    if (audio && captureVideo) {
      let time = start;
      changeTimes = gaps.map(gap => performance.timeOrigin + (time += gap));
    }
    if (captureVideo) gaps.push(end - lastChange);
    gaps.sort((a, b) => a - b);
    const round = n => Math.round(n * 100) / 100;
    return {
      seconds:round(wall), speedPercent:round(100 * elapsed / wall),
      ...(audio && {audio, presentation:{from:performance.timeOrigin + start, to:performance.timeOrigin + end,
        frames, changeTimes}}),
      ...(profile && {profile:{captureVideo, ...profile}}),
      ...(captureVideo && {
        observedHz:round(seen / wall), changedHz:round(changes / wall),
        changeGapP95Ms:round(gaps[Math.ceil(gaps.length * 0.95) - 1]),
        changeGapP99Ms:round(gaps[Math.ceil(gaps.length * 0.99) - 1]),
        longestChangeGapMs:round(gaps.at(-1)),
        changesOver50Ms:gaps.filter(ms => ms > 50).length,
        missedCallbacks:lastFrame - firstFrame + 1 - seen
      })
    };
  } finally {
    unobserve?.();
    if (capture !== undefined) video.cancelVideoFrameCallback(capture);
    stream?.getTracks().forEach(track => track.stop());
    video.srcObject = null;
    stick(0);
  }
}
