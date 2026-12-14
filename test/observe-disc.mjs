// Register before loading the player. The pinned frontend announces its FS
// before downloading the disc, so we can observe the real write without
// changing the bytes, the options, or the Emscripten implementation.
export function observeDiscWrite() {
  window.EJS_ready = () => {
    const emulator = window.EJS_emulator;
    emulator.on('saveDatabaseLoaded', fs => {
      const write = fs.writeFile;
      fs.writeFile = function(path, data) {
        if (path !== emulator.getBaseFileName(true)) return write.apply(this, arguments);
        const start = performance.now();
        const result = write.apply(this, arguments);
        const stored = fs.lookupPath(path).node.contents;
        window.discWrite = {
          bytes: stored.byteLength,
          shared: stored.buffer === data.buffer && stored.byteOffset === data.byteOffset &&
            stored.byteLength === data.byteLength,
          ms: performance.now() - start
        };
        fs.writeFile = write;
        return result;
      };
    });
  };
}
