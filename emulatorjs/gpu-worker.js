// Appended to the pinned Dolphin replay module at staging. Only the command
// consumer runs here. RetroArch owns the CPU, input, audio and display clock.
const frameBytes = 640 * 480 * 4;
const slots = [];
let direct = false;
let reportSwaps = false;
let epoch = 0;
let serial = 0;
let stopped = false;

function gpuError(error) {
  if (stopped) return;
  stopped = true;
  const detail = error?.message || String(error);
  markWgpuReplayFatal('libretro', detail);
  self.postMessage({type:'failed', detail});
}

self.addEventListener('unhandledrejection', event => gpuError(event.reason));
self.onmessage = async ({data}) => {
  if (stopped) return;
  try {
    switch (data.type) {
      case 'init': {
        moduleInstance = {HEAPU8:new Uint8Array(data.memory)};
        hardwareVideoBackend = true;
        wgpuGeometryPackEnabled = wgpuGeometryRangeEnabled = true;
        wgpuGeometryCacheMode = 1;
        wgpuUboPackEnabled = true;
        wgpuReplayPumpEnabled = true;
        // The vsync texture pool preserves render passes across command drains.
        wgpuPresentVsync = true;
        direct = data.canvas !== null;
        // The pinned presenter measures the refresh and picture periods.
        // It holds early frames only when the display outpaces the game.
        wgpuPresentGamePace = wgpuPresentPaceStats = direct;
        reportSwaps = direct && data.diagnostics === true;
        renderCanvas = data.canvas ?? new OffscreenCanvas(640, 480);
        renderGpu = await createWebGpuPresenter(renderCanvas);
        renderBackend = 'webgpu';
        const {device} = renderGpu;
        device.addEventListener('uncapturederror', event => gpuError(event.error));
        for (let i = 0; !direct && i < 2; ++i) {
          slots.push({
            buffer:device.createBuffer({size:frameBytes, usage:GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ}),
            pixels:new ArrayBuffer(frameBytes)
          });
        }
        self.postMessage({type:'ready', direct, features:device.features.has('dual-source-blending') ? 3 : 1});
        break;
      }
      case 'webgpu-cmd-ring':
        handleWebGpuCmdRing({data});
        if (!webGpuCmdRing) throw Error('Dolphin WebGPU command ring did not attach');
        break;
      case 'presentation-barrier':
        // Use the same FIFO as the presentation messages.
        self.postMessage({type:'presentation-barrier', id:data.id});
        break;
      case 'recycle':
        slots[data.slot].pixels = data.pixels;
        break;
      case 'restore':
        // Return any queued pre-load textures before the next worker rAF.
        // Leave an in-progress render pass owned by Dolphin's command decoder.
        if (direct && wgpuVsync.waiting) wgpuVsync.shown(wgpuVsync.takeNewest());
        if (direct) wgpuGamePacer.reset({arrival:true});
        epoch = data.epoch;
        wgpuNewFrames.reset();
        // A paused player may never produce a swap. Acknowledge the queue
        // reset itself without turning on per-frame presentation reports.
        self.postMessage({type:'restore-applied', epoch});
        break;
    }
  } catch (error) {
    gpuError(error);
  }
};

// The presenter copies the source texture ID when the group is bound.
// Once DESTROY retires the group, only those copies and historical texture
// counters are needed. Diagnostics may have stopped since its creation.
function retireBindGroupMetadata(id) {
  webGpuObjects.bindGroupSamplingMasks.delete(id);
  delete self._wgBgTex?.[id];
  delete self._wgBgAll?.[id];
  vpDiagBgTexByBinding?.delete(id);
  if (self._wgCurBg1 === id) self._wgCurBg1 = undefined;
}

// The renderer has already presented when this hook runs. Normal direct
// playback does not allocate, timestamp or send a message for every swap.
function reportPresentation(kind) {
  if (!reportSwaps) return;
  self.postMessage({type:'presented', ...frameStats(), kind, at:performance.timeOrigin + performance.now(),
    dropped:wgpuVsync.stats.dropped, ...wgpuPresentVsyncStats});
}

function frameStats(pending = 0) {
  const {drawIdx, draw, present, missPipe, missBg, skipDraw} = webGpuExecStats;
  return {epoch, serial:++serial, draws:drawIdx + draw, presents:present + pending, missPipe, missBg, skipDraw};
}

function presentLibretro(tag, tagEpoch) {
  // Use the pinned presenter's worker rAF, including its hidden-tab fallback.
  // It copies the pooled texture directly into the transferred canvas.
  if (direct) return queueWgpuVsyncFrame(0, 0, false, tag, tagEpoch);
  if (!wgpuVsync.queueFrame({tag, tagEpoch})) return false;
  return readbackFrame(tag, tagEpoch);
}

// A slot stays busy until the browser thread returns its transferable buffer.
// Dropping a display update when both slots are busy must never block replay.
function readbackFrame(tag, tagEpoch) {
  const frame = wgpuVsync.takeNewest();
  if (!frame) return false;
  try {
    const slot = slots.findIndex(entry => entry.pixels);
    if (slot === -1 || stopped) return false;
    // A repeated VI swap can point at the same guest XFB. Unknown tags
    // still need a copy. A missed slot can retry on the next swap.
    if (tag && !wgpuNewFrames.queued(tag, tagEpoch)) return false;
    const {device, format} = renderGpu;
    const {tex} = frame;
    if (tex.width !== 640 || tex.height !== 480 || !['rgba8unorm', 'bgra8unorm'].includes(format))
      throw Error('Unsupported Dolphin backbuffer');
    const {buffer, pixels} = slots[slot];
    slots[slot].pixels = null;
    const encoder = device.createCommandEncoder();
    encoder.copyTextureToBuffer({texture:tex}, {buffer, bytesPerRow:640 * 4}, [640, 480]);
    device.queue.submit([encoder.finish()]);
    const message = {type:'frame', slot, pixels, ...frameStats(1)};
    buffer.mapAsync(GPUMapMode.READ).then(() => {
      const src = new Uint32Array(buffer.getMappedRange());
      const dst = new Uint32Array(pixels);
      if (format === 'bgra8unorm') dst.set(src);
      else {
        for (let i = 0; i < src.length; ++i) {
          const c = src[i];
          dst[i] = ((c & 255) << 16) | (c & 0xff00) | ((c >> 16) & 255);
        }
      }
      buffer.unmap();
      self.postMessage(message, [pixels]);
    }).catch(gpuError);
    return true;
  } catch (error) {
    gpuError(error);
    return false;
  } finally {
    // WebGPU orders the copy ahead of any later render into this texture.
    wgpuVsync.shown(frame);
  }
}
