// Small reference frontend. All game operations go through Libretro v1.
import createCore from './dolphin_libretro.js';

const buttons = ['KeyZ', 'KeyA', '', 'Enter', 'KeyT', 'KeyG', 'KeyF', 'KeyH',
  'KeyX', 'KeyS', '', 'KeyE', 'KeyQ', 'KeyW'];
const sticks = [['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'], ['KeyJ', 'KeyL', 'KeyI', 'KeyK']];
let keys = new Set();
let sound = false, paused = false, stopping = false, shutdown = false, reset = false;

function input(port, device, index, id) {
  if (port !== 0) return 0;
  if (device === 1) return Number(keys.has(buttons[id]));
  if (device !== 5 || !sticks[index]) return 0;
  const stick = sticks[index];
  return 32767 * (Number(keys.has(stick[2*id + 1])) - Number(keys.has(stick[2*id])));
}

async function play(file, canvas) {
  const ext = file.name.split('.').pop().toLowerCase();
  if (!['iso', 'gcm', 'rvz'].includes(ext)) throw Error('Unsupported file');
  const core = await createCore();
  const { FS, WORKERFS, HEAPU8, addFunction } = core;
  if (core._retro_api_version() !== 1) throw Error('Unexpected ABI');
  const view = new DataView(HEAPU8.buffer);
  const context = canvas.getContext('2d', {alpha:false});
  let image, rgba;
  core._retro_set_environment(addFunction((command, data) => {
    if (command === 7) shutdown = true;
    return Number(command === 10 && view.getUint32(data, true) === 1);
  }, 'iii'));
  core._retro_set_video_refresh(addFunction((ptr, width, height, pitch) => {
    if (!image || width !== canvas.width || height !== canvas.height) {
      canvas.width = width;
      canvas.height = height;
      image = context.createImageData(width, height);
      rgba = new Uint32Array(image.data.buffer);
    }
    const pixels = new Uint32Array(HEAPU8.buffer, ptr, height * pitch / 4);
    for (let y = 0; y < height; ++y) {
      for (let x = 0; x < width; ++x) {
        const c = pixels[y * pitch / 4 + x];
        rgba[y * width + x] = 0xff000000 | ((c & 255) << 16) | (c & 0xff00) | (c >>> 16);
      }
    }
    context.putImageData(image, 0, 0);
  }, 'viiii'));
  core._retro_set_audio_sample_batch(addFunction((ptr, count) => {
    if (sound) {
      const samples = new Int16Array(HEAPU8.buffer, ptr, count * 2).slice();
      postMessage({samples}, [samples.buffer]);
    }
    return count;
  }, 'iii'));
  core._retro_set_input_poll(addFunction(() => {}, 'v'));
  core._retro_set_input_state(addFunction(input, 'iiiii'));
  core._retro_init();
  const name = 'disc.' + ext;
  FS.mkdir('/disc');
  FS.mount(WORKERFS, {blobs:[{name, data:file}]}, '/disc');

  // wasm32 retro_game_info (16 bytes), path and retro_system_av_info share scratch space.
  const info = core._malloc(64);
  if (!info) throw Error('Out of memory');
  HEAPU8.fill(0, info, info + 64);
  HEAPU8.set(new TextEncoder().encode('/disc/' + name), info + 16);
  view.setUint32(info, info + 16, true);
  if (!await core._retro_load_game(info)) throw Error('Disc boot failed');
  core._retro_get_system_av_info(info);
  const interval = 1000 / view.getFloat64(info + 24, true);
  core._free(info);
  if (!stopping) postMessage({paused});
  let next = performance.now();
  while (!stopping && !shutdown) {
    if (reset) { core._retro_reset(); reset = false; }
    if (!paused) core._retro_run();
    const now = performance.now();
    next = paused ? now + 20 : Math.max(now, next + interval);
    await new Promise(resolve => setTimeout(resolve, next - now));
  }
  await core._retro_unload_game();
  await core._retro_deinit();
  FS.unmount('/disc');
  if (shutdown) throw Error('Core requested shutdown');
  postMessage({stopped:true});
}

self.onmessage = ({data}) => {
  if (data.file) play(data.file, data.surface).catch(() => postMessage({error:'Dolphin could not run this disc.'}));
  if (data.keys) keys = new Set(data.keys);
  if (data.pause) { paused = !paused; postMessage({paused}); }
  if (data.reset) reset = true;
  if (data.sound !== undefined) sound = data.sound;
  if (data.stop) stopping = true;
};
