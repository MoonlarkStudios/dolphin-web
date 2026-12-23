import {guestWorkerScript} from './guest-cpu.mjs';
import {cdpDeadline} from './guest-cdp.mjs';
import {standaloneEntry} from './guest.mjs';

export const directEntry = '/player/engine.js';
const workerEntries = new Map([['direct', directEntry], ['webgpu', standaloneEntry]]);
export const supportsGuestCpu = target => target === 'emulatorjs-worker' || workerEntries.has(target);

// Playwright exposes a CDP session for the page but not for its pthreads.
// Route profiler commands on a dedicated browser session. Only attach to
// the player's local pthreads in this fresh benchmark context.
function workerCommands(cdp) {
  const pending = new Map();
  let sequence = 0;
  cdp.on('Target.detachedFromTarget', ({sessionId}) => {
    for (const request of pending.values()) {
      if (request.sessionId === sessionId) request.reject(Error('Guest CPU worker detached'));
    }
  });
  cdp.on('Target.receivedMessageFromTarget', ({sessionId, message}) => {
    const {id, result, error} = JSON.parse(message);
    const request = pending.get(id);
    if (!request || request.sessionId !== sessionId) return;
    pending.delete(id);
    if (error) request.reject(Error(error.message));
    else request.resolve(result);
  });
  return async (sessionId, method, params = {}) => {
    const id = ++sequence;
    const request = Promise.withResolvers();
    pending.set(id, {sessionId, ...request});
    const message = JSON.stringify({id, method, params});
    const send = cdp.send('Target.sendMessageToTarget', {sessionId, message});
    try {
      return (await cdpDeadline(Promise.all([send, request.promise])))[1];
    } finally {
      pending.delete(id);
    }
  };
}

export async function beginGuestCpu(browser, pageSession, symbols, target, playerOrigin) {
  if (!supportsGuestCpu(target)) throw Error('Unsupported guest CPU target');
  const {targetInfo:page} = await cdpDeadline(pageSession.send('Target.getTargetInfo'));
  // ROMD isolates its player from the consumer page on another loopback
  // port. Keep the same browser context and a single exact blob origin.
  const local = value => /^http:\/\/localhost:\d+$/.test(value) &&
    new URL(value).origin === value && +new URL(value).port >= 1024;
  const origin = new URL(page.url).origin;
  if (playerOrigin !== undefined && (target !== 'emulatorjs-worker' || !page.browserContextId ||
      !local(origin) || !local(playerOrigin) || playerOrigin === origin))
    throw Error('Unexpected isolated player origin');
  const cdp = await browser.newBrowserCDPSession();
  const send = workerCommands(cdp);
  try {
    const {targetInfos} = await cdpDeadline(cdp.send('Target.getTargets'));
    // Only the RetroArch loader creates blob URLs. A direct probe must not
    // select a standalone pthread from the same browser context or vice versa.
    const blobPrefix = 'blob:' + (playerOrigin ?? origin) + '/';
    const entry = workerEntries.has(target) && new URL(workerEntries.get(target), page.url).href;
    const workers = targetInfos.filter(t => t.type === 'worker' && t.title === 'em-pthread' &&
      t.browserContextId === page.browserContextId && (entry ? t.url === entry : t.url.startsWith(blobPrefix)));
    // All pthreads have the same name. Identify the guest from a short
    // pre-restore profile, then release all other workers before warmup.
    const matches = await Promise.all(workers.map(async ({targetId}) => {
      const {sessionId} = await cdpDeadline(cdp.send('Target.attachToTarget', {targetId}));
      await send(sessionId, 'Profiler.enable');
      await send(sessionId, 'Profiler.setSamplingInterval', {interval:1000});
      await send(sessionId, 'Profiler.start');
      await new Promise(resolve => setTimeout(resolve, 400));
      const {profile} = await send(sessionId, 'Profiler.stop');
      const scriptId = guestWorkerScript(profile, symbols);
      if (scriptId) return {sessionId, scriptId, targetId};
      await cdpDeadline(cdp.send('Target.detachFromTarget', {sessionId}));
    }));
    const selected = matches.filter(Boolean);
    if (selected.length !== 1) throw Error('Expected one active guest CPU worker');
    const [{sessionId, scriptId, targetId}] = selected;
    await send(sessionId, 'Profiler.start');
    const finish = async () => {
      try {
        const {profile} = await send(sessionId, 'Profiler.stop');
        await cdpDeadline(cdp.send('Target.detachFromTarget', {sessionId}));
        return {symbols, profile, scriptId};
      } finally {
        await cdpDeadline(cdp.detach());
      }
    };
    return Object.assign(finish,{targetId});
  } catch (error) {
    await cdpDeadline(cdp.detach());
    throw error;
  }
}
