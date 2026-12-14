// This adapter runs on the same browser thread as RetroArch. GPU commands
// travel directly from Dolphin's pthreads to a separate replay worker via
// the shared WASM heap. Only the completed video frames come back here.
const frameBytes = 640 * 480 * 4;

export function startDolphinGPU(runtime, onFailure, WorkerClass = Worker) {
  const pool = new Set([...runtime.PThread.runningWorkers, ...runtime.PThread.unusedWorkers]);
  const worker = new WorkerClass(new URL('./replay.js', import.meta.url), {type:'module'});
  const stats = runtime.dolphinGPU = {frames:0, draws:0, presents:0, epoch:0, active:false};
  let address, serial = 0, closed = false;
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
        case 'ready':
          address = runtime._DolphinWeb_EnableWebGPU(data.features) >>> 0;
          if (!address || address + frameBytes > runtime.HEAPU8.length) return fail('Core rejected renderer');
          clearTimeout(timer);
          for (const thread of pool) thread.addEventListener('message', relay);
          stats.active = true;
          resolve();
          break;
        case 'frame':
          if (!stats.active || !(data.pixels instanceof ArrayBuffer) || data.pixels.byteLength !== frameBytes)
            return fail('Invalid frame buffer');
          if (data.epoch === stats.epoch && data.serial > serial) {
            runtime.HEAPU8.set(new Uint8Array(data.pixels), address);
            serial = data.serial;
            ++stats.frames;
            stats.draws = data.draws;
            stats.presents = data.presents;
            stats.missPipe = data.missPipe;
            stats.missBg = data.missBg;
            stats.skipDraw = data.skipDraw;
          }
          worker.postMessage({type:'recycle', slot:data.slot, pixels:data.pixels}, [data.pixels]);
          break;
      }
    }
    worker.onmessage = ({data}) => {
      try { receive(data); } catch (error) { fail(error.message); }
    };
    try {
      worker.postMessage({type:'init', memory:runtime.HEAPU8.buffer});
    } catch (error) {
      fail(error.message);
    }
  });
}
