// Same raw state budget as the linked frontend. Read the declared expansion
// before the pinned LZ4 validator allocates its output.
export const capacity = 64 * 1024 * 1024 - 28;
// The compressed file and its expanded contents have different bounds.
// Both replay fixtures expand to about 89 MiB including emulated devices.
const expandedLimit = 128n * 1024n * 1024n;

export function checkBudget(bytes) {
  if (bytes.length < 48 || bytes.length > capacity) throw Error('Invalid state length');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const base = 32 + view.getUint32(28, true);
  if (base + 16 > bytes.length) throw Error('Incomplete state header');
  if (view.getUint16(base + 2, true) === 1 && view.getBigUint64(base + 8, true) > expandedLimit)
    throw Error('State payload exceeds the GameCube memory budget');
}

// A failed write must not prevent teardown. On an acknowledged stop, copy
// any final GCI files without asking the retired core to flush cards again.
export async function stopAndPersist(flush, stop, finish) {
  const failures = [];
  try { await flush(); } catch (error) { failures.push(error); }
  try {
    await stop();
    await finish();
  } catch (error) { failures.push(error); }
  if (failures.length) throw Error(failures.map(e => e.message).join(', '));
}
