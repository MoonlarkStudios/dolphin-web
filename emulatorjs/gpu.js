// This adapter runs on the same browser thread as RetroArch. GPU commands
// travel directly from Dolphin's pthreads to a separate replay worker via
// the shared WASM heap. Direct presentation sends only counters back here.
const frameBytes = 640 * 480 * 4;

// In direct mode RetroArch sees only a placeholder. Read the visible canvas
// on demand, including when the emulation is paused.
export async function capturePNG(canvas) {
  const png = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
  if (!png) throw Error('Dolphin canvas capture failed');
  return new Uint8Array(await png.arrayBuffer());
}

export function startDolphinGPU(runtime, onFailure, {display = null, WorkerClass = Worker} = {}) {
  const pool = new Set([...runtime.PThread.runningWorkers, ...runtime.PThread.unusedWorkers]);
  const direct = display !== null;
  const canvas = direct ? display.transferControlToOffscreen() : null;
  const worker = new WorkerClass(new URL('./replay.js', import.meta.url), {type:'module'});
  const stats = runtime.dolphinGPU = {direct, frames:0, readbacks:0, draws:0, presents:0, epoch:0, active:false};
  let address, serial = 0, closed = false;
  let barrier, barrierId = 0;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => fail('WebGPU initialization timed out'), 15000);
    function relay({data}) {
      if (data?.type === 'webgpu-cmd-ring') worker.postMessage(data);
    }
    function stop() {
      if (closed) return;
      closed = true;
      clearTimeout(timer);
      stats.active = false;
      barrier?.reject(Error('Dolphin replay stopped'));
      for (const thread of pool) thread.removeEventListener('message', relay);
      worker.terminate();
    }
    function fail(detail) {
      if (closed) return;
      const running = stats.active;
      stop();
      const error = new Error('Dolphin WebGPU: ' + detail);
      if (running) onFailure(error);
      else reject(error);
    }
    runtime.stopDolphinGPU = stop;
    // Only the timing probe waits for this acknowledgment. The last
    // synchronous guest drain can delay delivery of earlier submissions.
    if (direct) runtime.flushDolphinPresent = async () => {
      if (!stats.active || barrier) throw Error('Presentation barrier unavailable');
      barrier = Promise.withResolvers();
      const timeout = setTimeout(() => barrier.reject(Error('Presentation barrier timed out')), 2000);
      try {
        worker.postMessage({type:'presentation-barrier', id:++barrierId});
        await barrier.promise;
      } finally {
        clearTimeout(timeout);
        barrier = undefined;
      }
    };
    runtime.resetDolphinGPU = () => {
      if (stats.active) worker.postMessage({type:'restore', epoch:++stats.epoch});
    };
    worker.onerror = e => fail(e.message || 'Worker error');
    worker.onmessageerror = () => fail('Invalid worker message');
    function receive(data) {
      if (closed) return;
      switch (data.type) {
        case 'failed':
        case 'wgpu-device-lost':
          return fail(data.detail || data.reason);
        case 'presentation-barrier':
          if (data.id === barrierId) barrier?.resolve();
          break;
        case 'ready':
          if (data.direct !== direct) return fail('Presentation mode mismatch');
          address = runtime._DolphinWeb_EnableWebGPU(data.features, Number(direct)) >>> 0;
          if (!address || address + frameBytes > runtime.HEAPU8.length) return fail('Core rejected renderer');
          clearTimeout(timer);
          for (const thread of pool) thread.addEventListener('message', relay);
          stats.active = true;
          resolve();
          break;
        case 'presented':
        case 'frame':
          if (!stats.active || direct !== (data.type === 'presented')) return fail('Unexpected presentation mode');
          if (!direct) {
            if (!(data.pixels instanceof ArrayBuffer) || data.pixels.byteLength !== frameBytes)
              return fail('Invalid frame buffer');
            ++stats.readbacks;
          }
          if (data.epoch === stats.epoch && data.serial > serial) {
            if (!direct) runtime.HEAPU8.set(new Uint8Array(data.pixels), address);
            serial = data.serial;
            ++stats.frames;
            stats.draws = data.draws;
            stats.presents = data.presents;
            stats.missPipe = data.missPipe;
            stats.missBg = data.missBg;
            stats.skipDraw = data.skipDraw;
            if (direct) {
              for (const key of ['dropped', 'byTimer', 'byLate', 'byNoBeginFrame']) stats[key] = data[key];
              runtime.onDolphinPresent?.(data.kind, data.at);
            }
          }
          if (!direct) worker.postMessage({type:'recycle', slot:data.slot, pixels:data.pixels}, [data.pixels]);
          break;
      }
    }
    worker.onmessage = ({data}) => {
      try { receive(data); } catch (error) { fail(error.message); }
    };
    try {
      worker.postMessage({type:'init', memory:runtime.HEAPU8.buffer, canvas}, direct ? [canvas] : []);
    } catch (error) {
      fail(error.message);
    }
  });
}
