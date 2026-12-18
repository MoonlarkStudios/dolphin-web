const el = id => document.getElementById(id);
const file = document.querySelector('input');
const status = text => { document.querySelector('output').textContent = text; };
let worker, audio, nextAudio, timeout;
const keys = new Set();

function finish(text) {
  clearTimeout(timeout);
  worker?.terminate();
  worker = undefined;
  void audio?.close();
  audio = undefined;
  keys.clear();
  file.value = '';
  el('view').replaceChildren();
  el('open').disabled = false;
  for (const id of ['pause', 'audio', 'reset', 'stop']) el(id).disabled = true;
  el('pause').textContent = 'Pause';
  el('audio').textContent = 'Enable sound';
  status(text);
}

function play(samples) {
  if (!audio || audio.state !== 'running') return;
  const buffer = audio.createBuffer(2, samples.length / 2, 48000);
  for (let channel = 0; channel < 2; ++channel) {
    const out = buffer.getChannelData(channel);
    for (let i = 0; i < out.length; ++i) out[i] = samples[2 * i + channel] / 32768;
  }
  const source = audio.createBufferSource();
  source.buffer = buffer;
  source.connect(audio.destination);
  if (nextAudio < audio.currentTime || nextAudio === undefined) nextAudio = audio.currentTime + 0.06;
  source.start(nextAudio);
  nextAudio += buffer.duration;
}

el('open').onclick = () => file.click();
file.onchange = () => {
  if (!file.files[0]) return;
  if (!crossOriginIsolated || !WebAssembly.Suspending || !HTMLCanvasElement.prototype.transferControlToOffscreen)
    return finish('Use an isolated Chromium window with WebAssembly JSPI and OffscreenCanvas.');
  const canvas = document.createElement('canvas');
  el('view').append(canvas);
  const surface = canvas.transferControlToOffscreen();
  worker = new Worker('/worker.js', {type:'module'});
  el('open').disabled = true;
  el('stop').disabled = false;
  status('Starting Dolphin…');
  worker.onerror = () => finish('Worker failed. Verify the Libretro build.');
  worker.onmessage = ({data}) => {
    if (data.error) return finish(data.error);
    if (data.stopped) return finish('Stopped');
    if (el('stop').disabled) return;
    if (data.samples) return play(data.samples);
    for (const id of ['pause', 'audio', 'reset']) el(id).disabled = false;
    el('pause').textContent = data.paused ? 'Resume' : 'Pause';
    status(data.paused ? 'Paused' : 'Running');
  };
  worker.postMessage({file:file.files[0], surface}, [surface]);
};
el('pause').onclick = () => worker.postMessage({pause:true});
el('reset').onclick = () => worker.postMessage({reset:true});
el('audio').onclick = async () => {
  if (audio) {
    void audio.close();
    audio = undefined;
  } else {
    nextAudio = undefined;
    const context = new AudioContext();
    audio = context;
    await context.resume();
    if (context !== audio) return;
  }
  el('audio').textContent = audio ? 'Mute' : 'Enable sound';
  worker?.postMessage({sound:!!audio});
};
el('stop').onclick = () => {
  status('Stopping…');
  for (const button of document.querySelectorAll('button')) button.disabled = true;
  worker.postMessage({stop:true});
  timeout = setTimeout(() => finish('Worker terminated after timeout'), 20000);
};
for (const event of ['keydown', 'keyup']) {
  window.addEventListener(event, e => {
    if (!worker || e.repeat || e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.code.startsWith('Arrow') || e.code === 'Enter') e.preventDefault();
    if (event === 'keydown') keys.add(e.code);
    else keys.delete(e.code);
    worker.postMessage({keys:[...keys]});
  });
}
window.onblur = () => { keys.clear(); worker?.postMessage({keys:[]}); };
