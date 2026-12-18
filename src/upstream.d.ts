// Only the surface used at the revision pinned in scripts/runtime.json.
declare module '*/core-host.js' {
  interface StorageResult { persistent?: boolean; error?: string; reason?: string }
  interface TransferResult { saved?: boolean; loaded?: boolean; bytes?: ArrayBuffer; error?: string; persisted?: StorageResult }
  interface Frame {
    gameSpeed: number;
    xfbCopiesPerSec: number | null;
    newFramesPerSec: number | null;
    presentationFps: number;
    coreTicks: number;
  }
  export class EmulatorHost {
    constructor(options: {
      canvas: HTMLCanvasElement;
      onStatus(text: string): void;
      onFrame(frame: Frame): void;
      onGpuDeviceLost(event: { reason: string }): void;
    });
    mode: string;
    videoBackend: string;
    videoFallback?: { reason: string };
    audioBufferMs: number;
    adapter: {
      loaded: boolean;
      userData?: { mode: string; reason?: string };
      worker: Worker;
      lifecycle(command: 'pause' | 'resume'): Promise<{persisted?: StorageResult}>;
      stop(): Promise<{persistError?: string}>;
      flushUserData(): Promise<StorageResult>;
      request(type: 'saveState' | 'loadState', payload: {slot: number}): Promise<TransferResult>;
      saveStateFile(): Promise<TransferResult>;
      loadStateFile(bytes: ArrayBuffer): Promise<TransferResult>;
    };
    mountFile(file: File): Promise<{coreBoot?: {accepted: boolean}; fullCore?: boolean}>;
    start(): void;
    mixAudio(frames: number): unknown;
    configureAudioWorklet(config: unknown): Promise<unknown>;
    setAudioMuted(muted: boolean): void;
    connectPad(port: number, connected: boolean): boolean;
    setPad(port: number, state: unknown): boolean;
  }
}
declare module '*/audio.js' {
  export class AudioController {
    context?: AudioContext;
    muted: boolean;
    mixerBufferMs: number;
    setSource(fn: (frames: number) => unknown): void;
    setTransportBridge(fn: (config: unknown) => Promise<unknown>): void;
    setMuted(value: boolean): Promise<boolean>;
    causalTelemetry(): {underrunCount: number};
    stopPump(): void;
    stopWorkletWatchdog(): void;
  }
}
declare module '*/input.js' {
  export const BUTTONS: Record<string, number>;
  export function inputStateFromPressed(pressed: Set<string>, state?: unknown): unknown;
  export function readGamepadInput(pad: Gamepad): {state: unknown};
}
