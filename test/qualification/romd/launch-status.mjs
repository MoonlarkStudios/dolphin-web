// SPDX-License-Identifier: GPL-2.0-or-later
// Passed directly to frame.evaluate. A stalled player may no longer be
// able to service a fence. Read only passive status and published counters.
export function launchStatus(expected) {
  const count = n => Number.isSafeInteger(n) && n >= 0 ? n : null;
  const flag = b => typeof b === 'boolean' ? b : null;
  const counts = (row,keys) => Object.fromEntries(keys.map(k => [k,count(row[k])]));
  function read(get,project) {
    try {
      const row = get(window.EJS_emulator?.Module);
      return {value:row == null ? null : project(row),failed:false};
    } catch {
      return {value:null,failed:true};
    }
  }
  function state(value,allowed) {
    return allowed.includes(value) ? value : 'unknown';
  }
  const display = read(c => c?.presentation?.stats,s => ({
    frames:count(s.frames),active:flag(s.active),direct:flag(s.direct)
  }));
  const regions = read(c => c?.dolphinRegions?.(),s => ({
    state:state(s.state,['preparing','ready','fallback','failed','closed']),
    chained:count(s.chained),
    totals:counts(s,['modules','entries','total','compiled','refused','deferred','declined','invalid','stale'])
  }));
  // Check a returned receipt without reading the hooks a second time.
  // A hook that threw is diagnostic evidence independent of the mount.
  const direct = read(c => c?.dolphinDirect?.(),s => ({
    verified:!!expected && s.sha256 === expected.sha256 && s.apply === expected.apply &&
      (s.abi ?? 'paired_v1') === expected.abi && s.mark === false,
    ...counts(s,['captured','packets','candidates','matched','changed'])
  }));
  const compiler = read(c => c?.dolphinQualification?.(),s => ({
    state:state(s.state,['loading','ready','unsupported','failed']),
    totals:counts(s,['fragments','changed','refused','compiled'])
  }));
  return {
    frames:display.value?.frames ?? null,active:display.value?.active ?? null,
    directPresentation:display.value?.direct ?? null,presentationReadFailed:display.failed,
    regionState:regions.value?.state ?? (regions.failed ? 'read-error' : 'missing'),
    chained:regions.value?.chained ?? null,regions:regions.value?.totals ?? null,
    direct:direct.value,directReadFailed:direct.failed,
    compilerState:compiler.value?.state ?? (compiler.failed ? 'read-error' : 'missing'),
    compiler:compiler.value?.totals ?? null
  };
}

// Treat the browser reply as untrusted. Validate the complete shape and
// build a fresh object before logging anything, even on a failed launch.
export function verifyStatus(value) {
  const count = n => n === null || (Number.isSafeInteger(n) && n >= 0);
  const flag = b => typeof b === 'boolean';
  const maybeFlag = b => b === null || flag(b);
  const empty = state => state === 'read-error' || state === 'missing';
  const states = allowed => s => empty(s) || s === 'unknown' || allowed.includes(s);
  function check(ok) {
    if (!ok) throw Error('Invalid launch status');
  }
  function project(input,fields) {
    check(input && Object.getPrototypeOf(input) === Object.prototype &&
      Reflect.ownKeys(input).length === Object.keys(fields).length);
    return Object.fromEntries(Object.entries(fields).map(([key,accept]) => {
      const field = Object.getOwnPropertyDescriptor(input,key);
      check(field?.enumerable && Object.hasOwn(field,'value') && accept(field.value));
      return [key,field.value];
    }));
  }
  function totals(row,keys) {
    return row === null ? null : project(row,Object.fromEntries(keys.map(k => [k,count])));
  }
  const record = row => row === null || typeof row === 'object';
  const result = project(value,{
    frames:count,active:maybeFlag,directPresentation:maybeFlag,presentationReadFailed:flag,
    regionState:states(['preparing','ready','fallback','failed','closed']),chained:count,
    regions:record,direct:record,directReadFailed:flag,
    compilerState:states(['loading','ready','unsupported','failed']),compiler:record
  });
  result.regions = totals(result.regions,
    ['modules','entries','total','compiled','refused','deferred','declined','invalid','stale']);
  if (result.direct !== null) result.direct = project(result.direct,{
    verified:value => value === true,captured:count,packets:count,candidates:count,matched:count,changed:count
  });
  result.compiler = totals(result.compiler,['fragments','changed','refused','compiled']);
  check(empty(result.regionState) === (result.regions === null) &&
    (result.regions || result.chained === null) &&
    empty(result.compilerState) === (result.compiler === null) &&
    (!result.directReadFailed || result.direct === null) &&
    (!result.presentationReadFailed ||
      [result.frames,result.active,result.directPresentation].every(v => v === null)));
  return result;
}
