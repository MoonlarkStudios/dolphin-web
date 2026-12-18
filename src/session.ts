export type Renderer = 'webgpu' | 'software';
export type StorageMode = 'session' | 'browser';
export type Port = 0 | 1 | 2 | 3;
export type Button = 'A' | 'B' | 'X' | 'Y' | 'Z' | 'START' | 'L' | 'R'
  | `${'D' | 'STICK' | 'C_STICK'}_${'UP' | 'DOWN' | 'LEFT' | 'RIGHT'}`;

export interface Metrics {
  /** Direct region experiment only. Counts cover submissions to Dolphin. */
  regions?: {
    state: 'preparing' | 'fallback' | 'failed' | 'ready';
    modules?: number;
    entries?: number;
    bytes?: number;
    codeBytes?: number;
    declined?: number;
    invalid?: number;
    stale?: number;
    total?: number;
    compiled?: number;
    refused?: number;
    deferred?: number;
    ms?: number;
  };
  speedPercent: number;
  gameImagesPerSecond: number | null;
  newFramesPerSecond: number | null;
  presentationsPerSecond: number;
  audioUnderruns: number;
  audioRunning: boolean;
  ticks: number;
}

export interface Pad {
  buttons?: readonly Button[];
  /** A standard browser gamepad. Optional buttons are overlaid on its input. */
  gamepad?: Gamepad;
}

/** Private boundary. Only the iframe implementation knows about the fork's classes. */
export interface Engine {
  metrics(): Metrics;
  setPad(port: Port, pad: Pad | null): void;
  mute(muted: boolean): Promise<void>;
  pause(): Promise<void>;
  resume(): Promise<void>;
  save(slot: number): Promise<boolean>;
  load(slot: number): Promise<void>;
  exportState(): Promise<ArrayBuffer>;
  importState(bytes: ArrayBuffer): Promise<void>;
  flush(): Promise<boolean>;
  stop(): Promise<void>;
}

export type Boot = (file: File, renderer: Renderer, storage: StorageMode,
                    fail: (message: string, terminal?: boolean) => void) => Promise<Engine>;

export interface GameCubeSession {
  readonly gameId: string;
  readonly renderer: Renderer;
  readonly storage: StorageMode;
  readonly state: 'running' | 'paused' | 'closing' | 'closed';
  metrics(): Metrics;
  /** Pass null to unplug a port, {} for connected and neutral. */
  setPad(port: Port, pad: Pad | null): void;
  setMuted(muted: boolean): Promise<void>;
  pause(): Promise<void>;
  resume(): Promise<void>;
  /** Slots 1–9. Resolves true only if written to browser storage. */
  save(slot: number): Promise<boolean>;
  load(slot: number): Promise<void>;
  exportState(): Promise<ArrayBuffer>;
  /** Uses a copy. Raw Dolphin states must match the game and core build. */
  importState(bytes: ArrayBuffer): Promise<void>;
  flush(): Promise<boolean>;
  close(): Promise<void>;
}

function validateSlot(slot: number) {
  if (!Number.isInteger(slot) || slot < 1 || slot > 9) throw new RangeError('Expected slot 1–9.');
}

// Commands must not interleave with state transfer or teardown. Input is intentionally
// synchronous and does not create a backlog while waiting on an emulation frame.
export function session(engine: Engine, release: () => void, gameId: string,
                        renderer: Renderer, storage: StorageMode, lifetime?: AbortSignal): GameCubeSession {
  let paused = false;
  let closed = false;
  let closing: Promise<void> | undefined;
  let tail = Promise.resolve();
  // A hung worker must not hold a mount point or its OPFS lock indefinitely.
  // Release the entire frame on timeout so a late write cannot race a new job.
  const releaseOnce = () => {
    if (!closed) {
      closed = true;
      lifetime?.removeEventListener('abort', releaseOnce);
      release();
    }
  };
  lifetime?.addEventListener('abort', releaseOnce, {once:true});
  function bounded<T>(job: () => Promise<T>): Promise<T> {
    if (closed) return Promise.reject(new Error('Session is closed.'));
    let timer: ReturnType<typeof setTimeout>;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        releaseOnce();
        reject(new Error('Dolphin stopped responding. Session closed, saves may not have been written.'));
      }, 75000);
    });
    return Promise.race([Promise.resolve().then(job), deadline]).finally(() => clearTimeout(timer));
  }
  const check = () => {
    if (closing || closed) throw new Error('Session is closing or closed.');
  };
  function run<T>(job: () => Promise<T>): Promise<T> {
    if (closing || closed) return Promise.reject(new Error('Session is closing or closed.'));
    const result = tail.then(() => bounded(job));
    tail = result.then(() => {}, () => {});
    return result;
  }
  return {
    gameId, renderer, storage,
    get state() { return closed ? 'closed' : closing ? 'closing' : paused ? 'paused' : 'running'; },
    metrics() { check(); return { ...engine.metrics() }; },
    setPad(port, pad) {
      check();
      if (!Number.isInteger(port) || port < 0 || port > 3) throw new RangeError('Expected port 0–3.');
      engine.setPad(port, pad);
    },
    setMuted: muted => run(() => engine.mute(muted)),
    pause: () => run(async () => {
      if (!paused) { await engine.pause(); paused = true; }
    }),
    resume: () => run(async () => {
      if (paused) { await engine.resume(); paused = false; }
    }),
    save: slot => run(async () => { validateSlot(slot); return engine.save(slot); }),
    load: slot => run(async () => { validateSlot(slot); await engine.load(slot); }),
    exportState: () => run(() => engine.exportState()),
    importState: bytes => run(async () => {
      if (!bytes.byteLength) throw new Error('Empty state.');
      await engine.importState(bytes.slice(0));
    }),
    flush: () => run(() => engine.flush()),
    close() {
      closing ??= tail.then(() => closed ? undefined : bounded(() => engine.stop())).finally(releaseOnce);
      return closing;
    }
  };
}
