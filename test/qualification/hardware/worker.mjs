// SPDX-License-Identifier: GPL-2.0-or-later
// Serialized by Playwright into a dedicated worker. The Wasm loop is one
// dependency chain. Keep calibration in a page separate from the player.
export function installKernel() {
  const body = [
    0, 3,0x40, // no locals, loop
    0x20,0, 0x41,33, 0x6c, 0x20,1, 0x73, 0x41,7, 0x77, 0x21,0,
    0x20,1, 0x41,1, 0x6b, 0x22,1, 0x0d,0, // --count, br_if
    0x0b, 0x20,0, 0x0b
  ];
  const code = Uint8Array.from([
    0,97,115,109, 1,0,0,0,
    1,7, 1,0x60,2,0x7f,0x7f,1,0x7f,
    3,2, 1,0,
    7,7, 1,3,114,117,110,0,0,
    10,body.length+2,1,body.length,...body
  ]);
  const {run} = new WebAssembly.Instance(new WebAssembly.Module(code)).exports;
  const count = 65536;
  let check = 1;
  for (let n = count; n; --n) {
    check = Math.imul(check,33) ^ n;
    check = (check << 7) | (check >>> 25);
  }
  if (run(1,count) !== check) throw Error('Unexpected calibration result');
  return run;
}

export async function withWorker(browser, action) {
  const context = await browser.newContext({serviceWorkers:'block'});
  try {
    const page = await context.newPage();
    const [worker] = await Promise.all([page.waitForEvent('worker'), page.evaluate(() => {
      const source = new Blob(['self.onmessage = () => {};'], {type:'text/javascript'});
      const url = URL.createObjectURL(source);
      globalThis.calibrationWorker = new Worker(url);
      URL.revokeObjectURL(url);
    })]);
    const kernel = await worker.evaluateHandle(installKernel);
    const sample = ms => kernel.evaluate((run,duration) => {
      let value = 1, iterations = 0;
      const start = performance.now();
      let elapsed;
      do {
        value = run(value,65536);
        iterations += 65536;
        elapsed = performance.now() - start;
      } while (elapsed < duration);
      return {iterations,ms:elapsed,value};
    }, ms);
    await sample(350); // warm up each new worker before recording
    const triplet = async () => [await sample(750),await sample(750),await sample(750)];
    return await action({sample,triplet});
  } finally {
    await context.close();
  }
}
