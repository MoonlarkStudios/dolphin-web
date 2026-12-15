import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dolphin-build-'));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  return dir;
}
