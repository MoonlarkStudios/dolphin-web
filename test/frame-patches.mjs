// SPDX-License-Identifier: GPL-2.0-or-later
import {createHash} from 'node:crypto';

function requireShape(ok) {
  if (!ok) throw Error('Review the pinned Dolphin frame patch format or scope');
}

// Audit the pinned subset only. Dolphin appends raw lines across profiles,
// then applies exact names from _Enabled followed by _Disabled (CheatCodes.h).
function readProfile(text) {
  const definitions = new Map(), enabled = new Set(), disabled = new Set();
  const sections = new Set();
  let section, rows;
  for (const raw of text.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    if (raw.startsWith('[')) {
      section = raw.match(/^\[([^\]]+)\]/)?.[1];
      if (!/^OnFrame/i.test(section)) continue;
      requireShape(/^OnFrame(_Enabled|_Disabled)?$/.test(section) && !sections.has(section));
      sections.add(section);
      continue;
    }
    if (!sections.has(section)) continue;
    // IniFile can parse key=value before stripping a trailing comment.
    // A write that looks valid after trimming may never reach PatchEngine.
    requireShape(!raw.includes('=') || raw.startsWith('$') || raw.trimStart().startsWith('#'));
    // Only definition lines have inline comments stripped by IniFile::GetLines.
    const line = (section === 'OnFrame' ? raw.split('#')[0] : raw).trim();
    if (!line || line.startsWith('#')) continue;
    if (section !== 'OnFrame') {
      const names = section === 'OnFrame_Enabled' ? enabled : disabled;
      requireShape(line.startsWith('$') && !names.has(line));
      names.add(line);
    } else if (line.startsWith('$')) {
      requireShape(line.length > 1 && !definitions.has(line));
      rows = [];
      definitions.set(line, rows);
    } else {
      requireShape(rows && /^0x[\da-fA-F]{8}:(byte|word|dword):0x[\da-fA-F]{8}(:0x[\da-fA-F]{8})?$/.test(line));
      rows.push(line);
    }
  }
  for (const name of [...enabled, ...disabled]) requireShape(definitions.has(name));
  for (const entries of definitions.values()) requireShape(entries.length);
  return {definitions, disabled, active:[...enabled].filter(name => !disabled.has(name))};
}

export function framePatchInventory(profiles, singleCoreFamilies = new Set()) {
  const families = new Set(), scopes = new Set(), labels = new Set();
  const hash = createHash('sha256');
  const counts = {definitions:0, disabled:0, enabled:0, singleCore:0, mixed:0, shared:0, disc:0, revision:0,
    writes:0, byte:0, word:0, dword:0, conditional:0, conditionalFiles:0};
  for (const file of [...profiles.keys()].sort()) {
    const {definitions, disabled, active} = readProfile(profiles.get(file));
    if (!definitions.size) continue;
    const id = file.slice(0, -4);
    requireShape(/^[A-Za-z0-9]{3}([A-Za-z0-9]{3}(r\d+)?)?\.ini$/.test(file));
    // No layered definitions in this pin. Any overlap needs a merge review.
    requireShape(!scopes.has(id.slice(0, 3)) && !scopes.has(id.slice(0, 6)));
    scopes.add(id);
    counts.definitions += definitions.size;
    counts.disabled += disabled.size;
    if (!active.length) continue;
    requireShape(active.length === 1);
    families.add(id.slice(0, 3));
    ++counts.enabled;
    if (singleCoreFamilies.has(id.slice(0, 3))) ++counts.singleCore;
    if (definitions.size > 1) ++counts.mixed;
    if (id.length === 3) ++counts.shared;
    else if (id.length === 6) ++counts.disc;
    else ++counts.revision;
    const [name] = active;
    labels.add(name);
    const prior = counts.conditional;
    hash.update(file + '\0[OnFrame]\n' + name + '\n');
    for (const row of definitions.get(name)) {
      const [address, width, value, compare] = row.split(':');
      const size = {byte:1, word:2, dword:4}[width];
      requireShape(+address >= 0x80000000 && +address < 0x81800000 && +address % size === 0);
      requireShape(+value < 256 ** size && (compare === undefined || +compare < 256 ** size));
      ++counts.writes;
      ++counts[width];
      if (compare !== undefined) ++counts.conditional;
      hash.update(row + '\n');
    }
    if (counts.conditional !== prior) ++counts.conditionalFiles;
    hash.update('[OnFrame_Enabled]\n' + name + '\n\0');
  }
  return {...counts, files:scopes.size, families:families.size, labels:labels.size, digest:hash.digest('hex')};
}
