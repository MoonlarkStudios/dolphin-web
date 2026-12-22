// SPDX-License-Identifier: GPL-2.0-or-later
// Private compilation experiment. The Rust scanner validates the original
// frame. Apply its payload only after relocation and exit verification.
import {transfer} from './expressions.js';
import {relocateTransfers} from './transfer-probe.js';

function check(ok) {
  if (!ok) throw Error('Invalid depth-cap rewrite');
}

function ranges(buffer,ptr,pairs) {
  check(pairs <= 64*8 && !(pairs%8) && !(ptr%4));
  return new Uint32Array(buffer,ptr,pairs*2).slice();
}

function payloads(buffer,ptr,pairs) {
  check(pairs <= 64*18 && !(pairs%18) && !(ptr%4));
  const rows = [];
  for (let at=0;at<pairs;at+=18) {
    const row = new DataView(buffer,ptr+at*8,144);
    const [pc,cap,invoke,depth] = [0,4,8,12].map(i => row.getUint32(i,true));
    check(depth === 0x148a0 && invoke === cap+90 && cap > 25);
    const bytes = new Uint8Array(buffer,row.byteOffset+16,128);
    check(bytes.subarray(121).every(n => !n));
    rows.push({pc,cap,invoke,bytes:bytes.slice(0,121)});
  }
  return rows;
}

const matches = (bytes,at,values) => values.every((v,i) => bytes[at+i] === v);

// The cap increment and tail call occupy 25 bytes. The ordinary
// increment, optional statistics and call occupy 89. Moving the
// boundary from 64 to 63 saves one signed LEB byte for the else.
function apply(code,relocs,site,edit,normal) {
  const {pc,target,cap,invoke} = site;
  const start = cap-25, end = invoke+6;
  const {bytes} = edit;
  check(edit.pc === pc && edit.invoke-edit.cap === invoke-cap &&
    matches(code,start,[0x41,0xc0,0,0x4f,4,0x40]) && code[cap+6] === 11 &&
    matches(bytes,0,[0x41,63,normal ? 0x4d : 0x4b,4,0x7f]) && bytes[120] === 11);
  const jumpDelta = normal ? 89 : -1, callDelta = normal ? -27 : -1;
  check(matches(bytes,6+jumpDelta,code.subarray(start+6,cap+6)) &&
    matches(bytes,32+callDelta,code.subarray(cap+7,end)) && bytes[normal ? 94 : 30] === 5);
  const expected = new Map([
    [cap-21,['hint',-1]], [cap+31,['hint',callDelta]],
    [cap+1,['jump',jumpDelta]], [invoke+1,['call',callDelta]]
  ]);
  for (const r of relocs) {
    if (r.offset >= end || r.offset+(r.kind === 'hint' ? 1 : 5) <= start) continue;
    const item = expected.get(r.offset);
    check(item && item[0] === r.kind);
    if (r.kind === 'hint') {
      check(r.likely === false && code[r.offset] === 4);
      if (r.offset === cap-21) r.likely = normal;
    } else check(r.targetPc === target);
    expected.delete(r.offset);
    r.offset += item[1];
  }
  check(!expected.size);
  code.set(bytes,start);
}

// No mutation on refusal, including a late inconsistency. Leave the
// relocation list in the original logical order. The assembler sorts
// hints by their final positions and links jumps and calls by kind.
export function normalFirst(census,mode = 'normal') {
  check(mode === 'normal' || mode === 'cap');
  const normal = mode === 'normal';
  const scan = transfer(census,'census','sites','transfer_ranges_v1',1,ranges);
  const emit = transfer(census,'census','sites','call_order_v1',2,payloads);
  return (original,final,selected) => {
    const source = original.code;
    const direct = original.relocs.filter(r => r.kind === 'call');
    if (!direct.length || source.length > 262144) return null;
    const input = scan(source,source.length);
    if (!input) return null;
    const sites = relocateTransfers(original,final,input,new Set()).filter(s => s.kind === 'direct');
    const edits = emit(source,source.length,Number(normal));
    if (!edits) return null;
    check(edits.length === direct.length && sites.length === direct.length);
    const code = Uint8Array.from(final.code), relocs = final.relocs.map(r => ({...r}));
    let changed = 0, previous = 0;
    for (const [i,site] of sites.entries()) {
      const edit = edits[i];
      check(site.cap-25 >= previous && source[edit.cap] === 0x12 && source[edit.invoke] === 0x10 &&
        matches(code,site.cap-25,source.subarray(edit.cap-25,edit.invoke+6)));
      previous = site.invoke+6;
      if (selected !== undefined && selected !== site.pc) continue;
      apply(code,relocs,site,edit,normal);
      ++changed;
    }
    if (selected !== undefined && changed !== 1) return null;
    return {...final,code,relocs};
  };
}
