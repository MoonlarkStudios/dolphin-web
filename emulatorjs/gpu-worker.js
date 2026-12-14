// Appended to the pinned Dolphin replay module at staging. Only the command
// consumer runs here. RetroArch owns the CPU, input, audio and display clock.
const frameBytes = 640 * 480 * 4;
const slots = [];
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
        // Consume each completed texture here instead of starting another rAF.
        wgpuPresentVsync = true;
        renderCanvas = new OffscreenCanvas(640, 480);
        renderGpu = await createWebGpuPresenter(renderCanvas);
        renderBackend = 'webgpu';
        const {device} = renderGpu;
        device.addEventListener('uncapturederror', event => gpuError(event.error));
        for (let i = 0; i < 2; ++i) {
          slots.push({
            buffer:device.createBuffer({size:frameBytes, usage:GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ}),
            pixels:new ArrayBuffer(frameBytes)
          });
        }
        self.postMessage({type:'ready', features:device.features.has('dual-source-blending') ? 3 : 1});
        break;
      }
      case 'webgpu-cmd-ring':
        handleWebGpuCmdRing({data});
        if (!webGpuCmdRing) throw Error('Dolphin WebGPU command ring did not attach');
        break;
      case 'recycle':
        slots[data.slot].pixels = data.pixels;
        break;
      case 'restore':
        epoch = data.epoch;
        wgpuNewFrames.reset();
        break;
    }
  } catch (error) {
    gpuError(error);
  }
};

// A slot stays busy until the browser thread returns its transferable buffer.
// Dropping a display update when both slots are busy must never block replay.
function presentLibretro(tag, tagEpoch) {
  if (!wgpuVsync.queueFrame({tag, tagEpoch})) return false;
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
    const {drawIdx, draw, present, missPipe, missBg, skipDraw} = webGpuExecStats;
    const message = {type:'frame', slot, pixels, epoch, serial:++serial,
      draws:drawIdx + draw, presents:present + 1, missPipe, missBg, skipDraw};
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
