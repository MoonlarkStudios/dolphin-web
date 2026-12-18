import {readFileSync} from 'node:fs';

// The desktop reference and the browser port share the underlying Dolphin pin.
export const {upstream, revision, dolphinRevision, digests} =
  JSON.parse(readFileSync(new URL('./runtime.json', import.meta.url), 'utf8'));
