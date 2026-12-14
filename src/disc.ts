/** Read only the embedded disc header. Dolphin performs the full format validation. */
export async function identifyDisc(file: File): Promise<string> {
  const extension = file.name.split('.').pop()?.toLowerCase();
  if (!/\.(iso|gcm|rvz)$/i.test(file.name)) throw new Error('Choose a GameCube ISO, GCM or RVZ.');
  const header = new DataView(await file.slice(0, 120).arrayBuffer());
  const offset = extension === 'rvz' ? 88 : 0;
  if (header.byteLength < offset + 32 || (offset && header.getUint32(0) !== 0x52565a01)) {
    throw new Error('Invalid or truncated disc header.');
  }
  if (header.getUint32(offset + 24) === 0x5d1c9ea3) throw new Error('Wii discs are unsupported.');
  if (header.getUint32(offset + 28) !== 0xc2339f3d) throw new Error('Expected a GameCube disc.');
  return new TextDecoder().decode(new Uint8Array(header.buffer, offset, 6));
}
