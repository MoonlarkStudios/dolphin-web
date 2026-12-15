import createCore from './dolphin_libretro.js';

function check(value, message) {
  if (!value) throw Error(message);
}
const yieldToBrowser = () => new Promise(resolve => setTimeout(resolve, 0));

async function run({file, frames, pacing}) {
  const extension = file?.name.split('.').pop().toLowerCase() ?? 'iso';
  check(['iso','gcm','rvz'].includes(extension), 'Invalid file type');
  const core = await createCore({
    dolphinSyncOnSkipIdle:pacing === 'sync-idle',
    print() {},
    printErr: msg => { if (msg.startsWith("Dolphin Libretro:")) console.warn(msg); }
  });
  const { FS, WORKERFS, HEAPU8: heap, addFunction } = core;
  const view = new DataView(heap.buffer);
  const read = p => view.getUint32(p, true);
  const stats = {pacing, frames:0, polls:0, video:0, inputs:0, samples:0, nonSilent:0};
  const images = new Set();
  let shutdown = false;
  let acceptVideo = false;
  let extraPad = false;
  let fallback = false;
  const info = core._malloc(128);
  check(info && core._retro_api_version() === 1, 'Expected Libretro v1');
  core._retro_set_environment(addFunction((cmd, data) => {
    if (cmd === 7) shutdown = true;
    return Number(cmd === 10 && read(data) === 1 && acceptVideo);
  }, 'iii'));
  core._retro_get_system_info(info);
  check(view.getUint8(info + 12) && core.UTF8ToString(read(info+8)).split('|').includes(extension), 'Full path not supported');
  core._retro_set_video_refresh(addFunction((data, width, height, pitch) => {
    check(data && width && height && width <= stats.maxWidth && height <= stats.maxHeight &&
          pitch === width * 4 && data + height * pitch <= heap.length, 'Invalid XRGB8888 surface');
    ++stats.video;
    let hash = 0;
    for (let i = 0; i < width * height; i += 211) {
      const pixel = read(data + i * 4);
      check(pixel < 0x1000000, 'Unexpected XRGB8888 padding');
      hash = Math.imul(hash ^ pixel, 16777619);
    }
    if (hash) images.add(hash);
  }, 'viiii'));
  core._retro_set_audio_sample(addFunction(() => {
    check(fallback, 'Expected batch');
    ++stats.samples;
  }, 'vii'));
  core._retro_set_audio_sample_batch(addFunction((data, count) => {
    check(count >= 800 && count <= 960, 'Invalid stereo batch');
    const audio = new Int16Array(heap.buffer, data, 2 * count);
    stats.samples += count;
    if (audio.some(v => v !== 0)) ++stats.nonSilent;
    return count;
  }, 'iii'));
  core._retro_set_input_poll(addFunction(() => ++stats.polls, 'v'));
  core._retro_set_input_state(addFunction((port, device, index, id) => {
    check(port === 0 || (extraPad && port === 3), 'Inactive controller read');
    ++stats.inputs;
    if (device === 5 && index === 0 && id === 1) return -32767;
    return Number(device === 1 && id === 3 && stats.frames % 120 < 8);
  }, 'iiiii'));
  core._retro_init();
  check(core._GetCachedInterpreterDisableMask() === 0x8270000, 'Unexpected cached interpreter policy');
  check(!await core._retro_load_game(0), 'Accepted a null game');
  core._retro_set_controller_port_device(0, 1);
  check(core._retro_serialize_size() === 0, 'State enabled before loading');
  function game(path) {
    heap.fill(0, info, info + 128);
    heap.set(new TextEncoder().encode(path), info + 64);
    view.setUint32(info, info + 64, true);
    return info;
  }
  FS.writeFile('/invalid.iso', new Uint8Array(128));
  acceptVideo = true;
  check(!await core._retro_load_game(game('/invalid.iso')), 'Accepted an invalid image');
  FS.unlink('/invalid.iso');
  if (!file) {
    await core._retro_deinit();
    check(!shutdown, 'Unexpected shutdown during invalid disc test');
    core._free(info);
    return { abi: 1, invalidDiscRejected: true };
  }
  FS.mkdir('/discs');
  const name = 'disc.' + extension;
  FS.mount(WORKERFS, {blobs:[{name, data:file}]}, '/discs');
  const path = '/discs/' + name;
  acceptVideo = false;
  check(!await core._retro_load_game(game(path)), 'Ignored frontend pixel format refusal');
  acceptVideo = true;
  check(await core._retro_load_game(game(path)), 'GameCube boot rejected');
  check(!await core._retro_load_game(game(path)), 'Accepted a second concurrent load');
  core._retro_get_system_av_info(info);
  stats.maxWidth = read(info + 8);
  stats.maxHeight = read(info + 12);
  stats.fps = view.getFloat64(info + 24, true);
  check(view.getFloat64(info + 32,true) === 48000 && stats.fps ===
        (core._retro_get_region() === 1 ? 50 : 60000/1001), 'Invalid timing');
  // Diagnostics only. All emulation and control still go through the Libretro ABI.
  const ticks = () => (core._GetCoreTicksHigh() >>> 0) * 2**32 + (core._GetCoreTicksLow() >>> 0);
  extraPad = true;
  core._retro_set_controller_port_device(3, 5);
  const start = performance.now();
  let next = start;
  for (let i = 0; i < frames; ++i) {
    core._retro_run();
    if (i === 0) {
      check(core._GetPadConnectedMask() === 9, 'Fourth port did not connect');
      core._retro_set_controller_port_device(3, 0);
      extraPad = false;
    }
    if (i === 1) check(core._GetPadConnectedMask() === 1, 'Fourth port did not disconnect');
    check(!shutdown, 'Unexpected core shutdown');
    stats.frames++;
    if (pacing === 'demo') {
      // Match worker.js. The default uncapped stress run can leave the
      // software renderer well behind the emulated video interrupts.
      const now = performance.now();
      next = Math.max(now, next + 1000 / stats.fps);
      await new Promise(resolve => setTimeout(resolve, next - now));
    } else if (i % 10 === 0) await yieldToBrowser();
  }
  stats.seconds = (performance.now() - start) / 1000;
  stats.unique = images.size;
  const paused = ticks();
  await new Promise(resolve => setTimeout(resolve, 100));
  check(ticks() === paused, 'Guest advanced while frontend paused');
  const size = core._retro_serialize_size();
  const state = core._malloc(size);
  check(size && state, 'No state buffer');
  check(!await core._retro_unserialize(state, 0), 'Empty load buffer accepted');
  check(!await core._retro_serialize(state, size - 1), 'Short save buffer accepted');
  check(await core._retro_serialize(state, size), 'Save failed');
  heap[state] ^= 1;
  check(!await core._retro_unserialize(state, size), 'Invalid header accepted');
  heap[state] ^= 1;
  heap[state + 16] ^= 1; // First game ID byte in StateHeader.
  check(!await core._retro_unserialize(state, size), 'Mismatched game ID accepted');
  heap[state + 16] ^= 1;
  check(!await core._retro_unserialize(state, 28), 'Truncated state accepted');
  for (let i = 0; i < 8; ++i) {
    core._retro_run();
    ++stats.frames;
  }
  check(ticks() > paused, 'Pause did not resume');

  check(await core._retro_unserialize(state, size), 'Load failed');
  check(ticks() === paused, 'Load did not rewind the guest');
  core._free(state);
  core._retro_reset();
  core._retro_run();
  ++stats.frames;
  check(ticks() > paused, 'Could not run after reset');
  check(!FS.analyzePath('/tmp/retro-dolphin.sav').exists, 'Left a temporary state');
  await core._retro_unload_game();
  check(core._retro_serialize_size() === 0, 'State enabled after unload');
  check(await core._retro_load_game(game(path)), 'Reload failed');
  fallback = true;
  core._retro_set_audio_sample_batch(0);
  const before = stats.samples;
  core._retro_run();
  check(stats.samples - before === Math.floor(48000 / stats.fps), 'Per-sample callback failed');
  stats.reloadedSamples = stats.samples - before;
  ++stats.frames;
  await core._retro_unload_game();
  await core._retro_deinit();
  check(!shutdown, 'Unclean stop');
  FS.unmount('/discs');
  core._free(info);
  return stats;
}
self.onmessage = ({data}) => run(data).then(stats => postMessage(stats),
  error => postMessage({error:error.message + ' ' + error.stack?.slice(0,400)}));
