// At most one field per turn. Keep fractional deadlines, but never borrow
// more than one period from a late field. Reset the clock across controls.
export function fieldClock(period) {
  let next;
  return {
    reset() { next = undefined; },
    advance(now) {
      next = Math.max(now, (next ?? now) + period);
      return next - now;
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
