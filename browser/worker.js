import {boot} from './runtime.js';
import {commandQueue, fieldClock} from './control.js';

let engine, clock, timer, closed = false, reportAt = 0;
const renderer = Promise.withResolvers();

function fatal(error) {
  if (closed) return;
  closed = true;
  clearTimeout(timer);
  postMessage({fatal:error.message || 'Browser engine failed'});
}
self.onunhandledrejection = event => fatal(event.reason);

function field() {
  if (closed || queue.busy || engine.paused) return;
  try {
    const start = performance.now();
    const deadline = start + clock.advance(start);
    engine.field();
    const now = performance.now();
    if (now >= reportAt) {
      postMessage({metrics:engine.metrics()});
      reportAt = now + 100;
    }
    timer = setTimeout(field, Math.max(0, deadline - performance.now()));
  } catch (error) { fatal(error); }
}

const queue = commandQueue(async ({command, args}) => {
  if (closed) throw Error('Browser engine closed');
  if (command === 'boot') {
    engine = await boot(args, renderer.promise, fatal, () => queue.busy || closed);
    clock = fieldClock(engine.period);
    postMessage({metrics:engine.metrics()});
    return;
  }
  if (command === 'stop') closed = true;
  const result = await engine.command(command, args);
  if (!closed && command !== 'audio') postMessage({metrics:engine.metrics()});
  return result;
});

self.onmessage = async ({data}) => {
  if (data.features !== undefined) return renderer.resolve(data.features);
  clearTimeout(timer);
  try {
    const value = await queue.submit(data);
    postMessage({id:data.id, value}, value instanceof ArrayBuffer ? [value] : []);
  } catch (error) {
    postMessage({id:data.id, error:error.message || 'Browser command failed'});
  } finally {
    if (engine && !closed && !queue.busy && !engine.paused) {
      clock.reset();
      timer = setTimeout(field, 0);
    }
  }
};
