// SPDX-License-Identifier: GPL-2.0-or-later
// Shared checks for retranslation against retained compiler output.
import {isDeepStrictEqual as same} from 'node:util';

function check(ok,phase) {
  if (!ok) throw Error('Source replay failed at '+phase);
}

// Match every occurrence, even a suffix shared by several entries.
export function verifyPacket(packet,{entries,lengths,ops}) {
  check(packet && packet[7] === entries.length && lengths.length === entries.length,'packet');
  let cursor = 8, start = 0;
  for (const [i,pc] of entries.entries()) {
    const length = lengths[i];
    check(packet[cursor] === pc && packet[cursor+4] === length,'blocks');
    cursor += 5;
    for (let j=0;j<length;++j,cursor+=12) {
      const [at,word] = ops[start++];
      check(at === pc+4*j && packet[cursor] === at && packet[cursor+1] === word,'source');
    }
  }
  check(cursor === packet.length && start === ops.length,'occurrences');
}

// Repeated analyzer suffixes must supply identical words. Never fill in
// a gap or assume increasing discovery order.
export function contiguousSource({ops,entry}) {
  check(Number.isInteger(entry) && !(entry%4) && entry >= 0x80000000 && entry < 0x81800000 &&
    ops.length > 0 && ops.length <= 256,'source');
  const words = [];
  for (const [pc,word] of ops) {
    const i = (pc-entry)/4;
    check(Number.isInteger(i) && i >= 0 && i < 256 && pc < 0x81800000 &&
      Number.isInteger(word) && (word>>>0) === word &&
      (words[i] === undefined || words[i] === word),'overlap');
    words[i] = word;
  }
  check(!Array.from(words).includes(undefined),'gap');
  return words;
}

// Resolve calls to their actual module members or the original exit stub.
// Leave imports, dispatch and hints for the common linked-body check.
export function localCalls(module,roster,target,fragment) {
  const labels = new Map(), indices = new Map([...module.names].map(([i,n]) => [n,i]));
  const members = roster.filter(b => b.name.startsWith(target.name.slice(0,10)));
  check(members.length === module.bodies.size-3,'members');
  for (const b of members) {
    const index = indices.get(b.name);
    check(index > module.inner+1 && module.bodies.get(index)?.code.length === b.bytes,'member');
    for (const pc of b.entries) {
      check(!labels.has(pc),'entry');
      labels.set(pc,index);
    }
  }
  check(same([...labels.keys()].sort((a,b) => a-b),[...module.entries]),'labels');
  const code = fragment.code.slice();
  const relocs = fragment.relocs.filter(({kind,offset,targetPc}) => {
    if (kind !== 'call' && kind !== 'jump') return true;
    const index = labels.get(targetPc) ?? module.inner+1;
    check(Number.isSafeInteger(index) && index >= 0 && index < 16384 && code[offset-1] === (kind === 'call' ? 16 : 18) &&
      [128,128,128,128,0].every((v,i) => code[offset+i] === v),'local call');
    code[offset] |= index & 127;
    code[offset+1] |= index >>> 7;
    return false;
  });
  return {...fragment,code,relocs};
}
