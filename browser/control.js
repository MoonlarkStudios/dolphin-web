// The WASM policy computes a target at turn entry. Subtract the work done
// before arming the timer. A missed target cannot schedule a wake in the past.
export function fieldTimer(deadline) {
  let scheduled = -1, requested = 0;
  return {
    reset() { scheduled = -1; requested = 0; },
    begin(now) { return deadline(now, scheduled, requested); },
    arm(target, now) {
      scheduled = Math.max(now, target);
      requested = scheduled - now;
      return requested;
    }
  };
}

// JSPI can yield while Dolphin still owns a command. Pause admission and
// serialize even audio configuration jobs from the worklet watchdog.
export function commandQueue(execute) {
  let tail = Promise.resolve();
  let pending = 0;
  return {
    get busy() { return pending !== 0; },
    submit(message) {
      ++pending;
      const result = tail.then(() => execute(message)).finally(() => { --pending; });
      tail = result.catch(() => {});
      return result;
    }
  };
}

// The direct worker can write a new picture to the shared ring before the
// window relays the reset to replay. Keep the queue busy and audio muted
// until replay acknowledges over a one-use port outside the command queue.
export function requestReplayReset(host) {
  return new Promise(resolve => {
    const {port1, port2} = new MessageChannel();
    port1.onmessage = () => { port1.close(); resolve(); };
    host.postMessage({restored:port2}, [port2]);
  });
}

export function resetReplay(replay, reply) {
  const {stats, resetEvents} = replay;
  replay.reset();
  function check() {
    if (stats.active && stats.appliedEpoch !== stats.epoch) return;
    resetEvents.removeEventListener('change', check);
    // Shutdown terminates the engine worker and rejects pending commands.
    if (stats.active) reply.postMessage(null);
    reply.close();
  }
  resetEvents.addEventListener('change', check);
  check();
}

export function connect(worker, observe, fail) {
  let serial = 0, failure;
  const pending = new Map();
  function shutdown(error) {
    if (failure) return;
    failure = error;
    worker.terminate();
    for (const job of pending.values()) job.reject(error);
    pending.clear();
  }
  function fatal(error) {
    if (failure) return;
    shutdown(error);
    fail(error.message);
  }
  worker.onerror = event => fatal(Error(event.message || 'Browser worker failed'));
  worker.onmessageerror = () => fatal(Error('Unreadable browser worker reply'));
  worker.onmessage = ({data}) => {
    if (failure) return;
    if (data.fatal) return fatal(Error(data.fatal));
    if (data.metrics) return observe(data.metrics);
    const job = pending.get(data.id);
    if (!job) return;
    pending.delete(data.id);
    if (data.error) job.reject(Error(data.error));
    else job.resolve(data.value);
  };
  return {
    fatal,
    send(command, args = {}, transfer = []) {
      if (failure) return Promise.reject(failure);
      const id = ++serial;
      return new Promise((resolve, reject) => {
        worker.postMessage({id, command, args}, transfer);
        pending.set(id, {resolve, reject});
      });
    },
    shutdown:() => shutdown(Error('Browser worker closed'))
  };
}
