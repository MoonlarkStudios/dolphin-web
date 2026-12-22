import {guestWorkerScript} from './guest-cpu.mjs';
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
      return (await Promise.all([send, request.promise]))[1];
    } finally {
      pending.delete(id);
    }
  };
}

export async function beginGuestCpu(browser, pageSession, symbols, target, playerOrigin) {
  if (!supportsGuestCpu(target)) throw Error('Unsupported guest CPU target');
  const {targetInfo:page} = await pageSession.send('Target.getTargetInfo');
  // A local ROMD player can share the portal's renderer. In that case
  // CDP identifies the portal, but the pthread blobs belong to the frame.
  const origin = new URL(page.url).origin;
  if (playerOrigin !== undefined) {
    const local = s => /^http:\/\/localhost:\d+$/.test(s) && new URL(s).origin === s &&
      Number(new URL(s).port) >= 1024;
    if (target !== 'emulatorjs-worker' || !local(origin) || !local(playerOrigin) ||
        typeof page.browserContextId !== 'string' || !page.browserContextId)
      throw Error('Unverified guest player context');
  }
  const cdp = await browser.newBrowserCDPSession();
  const send = workerCommands(cdp);
  try {
    const {targetInfos} = await cdp.send('Target.getTargets');
    // Only the RetroArch loader creates blob URLs. A direct probe must not
    // select a standalone pthread from the same browser context or vice versa.
    const blobPrefix = 'blob:' + (playerOrigin ?? origin) + '/';
    const entry = workerEntries.has(target) && new URL(workerEntries.get(target), page.url).href;
    const workers = targetInfos.filter(t => t.type === 'worker' && t.title === 'em-pthread' &&
      t.browserContextId === page.browserContextId && (entry ? t.url === entry : t.url.startsWith(blobPrefix)));
    // All pthreads have the same name. Identify the guest from a short
    // pre-restore profile, then release all other workers before warmup.
    const matches = await Promise.all(workers.map(async ({targetId}) => {
      const {sessionId} = await cdp.send('Target.attachToTarget', {targetId});
      await send(sessionId, 'Profiler.enable');
      await send(sessionId, 'Profiler.setSamplingInterval', {interval:1000});
      await send(sessionId, 'Profiler.start');
      await new Promise(resolve => setTimeout(resolve, 400));
      const {profile} = await send(sessionId, 'Profiler.stop');
      const scriptId = guestWorkerScript(profile, symbols);
      if (scriptId) return {sessionId, scriptId};
      await cdp.send('Target.detachFromTarget', {sessionId});
    }));
    const selected = matches.filter(Boolean);
    if (selected.length !== 1) throw Error('Expected one active guest CPU worker');
    const [{sessionId, scriptId}] = selected;
    await send(sessionId, 'Profiler.start');
    return async () => {
      try {
        const {profile} = await send(sessionId, 'Profiler.stop');
        await cdp.send('Target.detachFromTarget', {sessionId});
        return {symbols, profile, scriptId};
      } finally {
        await cdp.detach();
      }
    };
  } catch (error) {
    await cdp.detach();
    throw error;
  }
}
