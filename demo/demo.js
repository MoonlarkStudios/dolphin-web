import { openGameCube } from './player/index.js';
const el = id => document.getElementById(id);
const keys = {
  Enter: 'START', KeyX: 'A', KeyZ: 'B', KeyV: 'X', KeyB: 'Y', KeyC: 'Z', KeyQ: 'L', KeyE: 'R',
  KeyW: 'STICK_UP', KeyS: 'STICK_DOWN', KeyA: 'STICK_LEFT', KeyD: 'STICK_RIGHT',
  KeyI: 'C_STICK_UP', KeyK: 'C_STICK_DOWN', KeyJ: 'C_STICK_LEFT', KeyL: 'C_STICK_RIGHT',
  ArrowUp: 'D_UP', ArrowDown: 'D_DOWN', ArrowLeft: 'D_LEFT', ArrowRight: 'D_RIGHT'
};
const pressed = new Set();
const status = text => { el('status').textContent = text; };
let game, busy = false, controller;
function update() {
  if (game?.state === 'closed') {
    game = undefined;
    pressed.clear();
    el('metrics').textContent = '';
  }
  for (const id of ['pause', 'save', 'load', 'audio', 'export']) el(id).disabled = busy || !game;
  for (const id of ['open', 'renderer', 'storage']) el(id).disabled = busy || !!game;
  el('stop').disabled = !controller && (busy || !game);
  el('pause').textContent = game?.state === 'paused' ? 'Resume' : 'Pause';
  el('audio').textContent = game?.metrics().audioRunning ? 'Mute' : 'Enable sound';
}
async function action(job) {
  busy = true;
  try { update(); await job(); }
  catch (e) { status(e.message || String(e)); }
  finally { busy = false; update(); }
}
el('open').onclick = () => el('file').click();
el('file').onchange = () => {
  const file = el('file').files[0];
  if (!file) return;
  el('file').value = '';
  controller = new AbortController();
  action(async () => {
    status('Starting Dolphin…');
    try {
      game = await openGameCube(el('view'), file, {
        renderer: el('renderer').value, storage: el('storage').value,
        signal: controller.signal, onError: e => status(e.message)
      });
      status('Running · ' + game.renderer);
    } finally { controller = undefined; }
  });
};
el('pause').onclick = () => action(async () => {
  if (game.state === 'paused') await game.resume();
  else await game.pause();
  status(game.state === 'paused' ? 'Paused' : 'Running');
});
el('audio').onclick = () => action(() => game.setMuted(game.metrics().audioRunning));
el('save').onclick = () => action(async () => status(await game.save(1) ? 'Saved in browser' : 'Saved for this session'));
el('load').onclick = () => action(async () => { await game.load(1); status('Loaded slot 1'); });
el('export').onclick = () => action(async () => {
  const bytes = await game.exportState();
  const url = URL.createObjectURL(new Blob([bytes], {type:'application/octet-stream'}));
  const link = document.createElement('a');
  link.href = url;
  link.download = 'dolphin.sav';
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  status('State download requested');
});
el('stop').onclick = () => {
  if (controller) return controller.abort();
  action(async () => {
    const current = game;
    game = undefined;
    pressed.clear();
    el('metrics').textContent = '';
    await current.close();
    status('Stopped');
  });
};
window.onkeydown = event => {
  if (!game || !keys[event.code] || event.altKey || event.metaKey || event.ctrlKey) return;
  if (event.code === 'Enter' && event.target.matches('button:focus-visible')) return;
  event.preventDefault();
  pressed.add(keys[event.code]);
};
window.onkeyup = event => pressed.delete(keys[event.code]);
window.onblur = () => {
  pressed.clear();
  game?.setPad(0, {});
};
function poll() {
  if (game?.state === 'running') {
    const gamepad = navigator.getGamepads?.().find(p => p?.mapping === 'standard');
    game.setPad(0, { buttons: [...pressed], gamepad });
  }
  requestAnimationFrame(poll);
}
poll();
setInterval(() => {
  if (!game || game.state === 'closed') return;
  const m = game.metrics();
  const rate = m.gameImagesPerSecond?.toFixed(1) ?? '–';
  el('metrics').textContent = game.state === 'paused' ? '' : m.speedPercent + '% speed · ' + rate + ' game images/s';
}, 500);
