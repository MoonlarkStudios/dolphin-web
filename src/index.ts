import { identifyDisc } from './disc.js';
import { session } from './session.js';
import type { Boot, Engine, GameCubeSession, Renderer, StorageMode } from './session.js';
export type { Button, GameCubeSession, Metrics, Pad, Port, Renderer, StorageMode } from './session.js';

export interface Options {
  /** Default webgpu. Software must be selected explicitly. */
  renderer?: Renderer;
  /** Default session. Browser storage is shared by the whole origin. */
  storage?: StorageMode;
  /** Cancels startup only. After startup, call session.close(). */
  signal?: AbortSignal;
  onError?: (error: Error) => void;
}

const owners = new WeakSet<HTMLElement>();

/** Load one GameCube in an isolated same-origin frame with its own workers and canvas. */
export async function openGameCube(container: HTMLElement, file: File, options: Options = {}): Promise<GameCubeSession> {
  const { renderer = 'webgpu', storage = 'session', signal } = options;
  signal?.throwIfAborted();
  if (!['webgpu', 'software'].includes(renderer) || !['session', 'browser'].includes(storage)) {
    throw new Error('Invalid renderer or storage mode.');
  }
  if (!window.isSecureContext || !window.crossOriginIsolated || typeof SharedArrayBuffer === 'undefined') {
    throw new Error('Dolphin requires HTTPS or localhost and cross-origin isolation (COOP/COEP).');
  }
  const url = new URL('./frame.html', import.meta.url);
  if (url.origin !== location.origin) throw new Error('Serve the Dolphin runtime from this origin.');
  const id = await identifyDisc(file);
  signal?.throwIfAborted();
  if (!container.isConnected || owners.has(container)) throw new Error('Use a connected, unused container.');
  const frame = document.createElement('iframe');
  frame.title = 'GameCube';
  frame.allow = 'autoplay; gamepad';
  frame.style.cssText = 'display:block;border:0;width:100%;height:100%';
  url.searchParams.set('video', renderer === 'webgpu' ? 'wgpu' : 'software');
  if (storage === 'session') url.searchParams.set('saves', 'off');
  frame.src = url.href;
  owners.add(container);
  const release = () => { frame.remove(); owners.delete(container); };
  const lifetime = new AbortController();
  let cancel: () => void = () => {};
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    const engine = await new Promise<Engine>((resolve, reject) => {
      cancel = () => reject(signal?.reason);
      signal?.addEventListener('abort', cancel, { once: true });
      timeout = setTimeout(() => reject(new Error('Dolphin startup timed out.')), 60_000);
      frame.onerror = () => reject(new Error('Could not load Dolphin runtime.'));
      frame.onload = () => {
        try {
          const boot = (frame.contentWindow as (Window & { bootDolphin?: Boot }) | null)?.bootDolphin;
          if (!boot) throw new Error('Missing Dolphin runtime. Serve the complete dist directory.');
          boot(file, renderer, storage, (message, terminal) => {
            const error = new Error(message);
            if (terminal) {
              lifetime.abort(error);
              reject(error);
            }
            options.onError?.(error);
          }).then(resolve, reject);
        } catch (error) { reject(error); }
      };
      container.append(frame);
    });
    lifetime.signal.throwIfAborted();
    return session(engine, release, id, renderer, storage, lifetime.signal);
  } catch (error) {
    release();
    throw error;
  } finally {
    clearTimeout(timeout);
    frame.onload = frame.onerror = null;
    signal?.removeEventListener('abort', cancel);
  }
}
