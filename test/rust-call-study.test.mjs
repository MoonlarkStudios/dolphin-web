// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {test} from 'node:test';
import {callEvidence, checkHits, checkRecipe, readRecord, schedule, scoreCalls} from './rust-regions/call-study.mjs';

const cpus = '8-11', siblings = ['8','9','10','11'];
const recipe = 'a'.repeat(64);
const hits = () => ({rustHits:12, rustCall:{hot:10,second:6,continuation:10,fallback:2}});

test('only two probes precede the reversed five-way scene E timing orders', () => {
  const orders = [];
  for (const plan of ['pilot','repeat']) {
    const trials = schedule(cpus,plan);
    assert.equal(trials.length,12);
    assert.equal(new Set(trials.map(t => t.file)).size,12);
    assert.ok(trials.every(t => t.scene === 'E' && t.cadence === 'half' && t.cpus === cpus &&
      t.target === (t.id === 'N' ? 'desktop' : 'emulatorjs-worker')));
    const first = trials.filter(t => t.pass === 1).map(t => t.id);
    const last = trials.filter(t => t.pass === 2).map(t => t.id);
    assert.deepEqual(first.splice(0,2),['P','Q']);
    assert.deepEqual(first,last.toReversed());
    assert.equal(last.toSorted().join(''),'ABLMN');
    orders.push(first.join(''));
  }
  assert.notEqual(orders[0],orders[1]);
  assert.throws(() => schedule('8-9'));
  assert.throws(() => schedule(cpus,'other'));
});

test('lock raw recipe bytes, scene E inputs and actual core topology together', () => {
  const inputs = '1'.repeat(64);
  const bytes = Buffer.from(JSON.stringify({cpus,inputs,siblings}));
  const info = {cpus,inputs,siblings,recipe:createHash('sha256').update(bytes).digest('hex')};
  checkRecipe(bytes,info);
  assert.throws(() => checkRecipe(Buffer.concat([bytes,Buffer.of(10)]),info));
  for (const patch of [{cpus:'4-7'}, {siblings:['8,12','9','10','11']}, {inputs:'2'.repeat(64)}])
    assert.throws(() => checkRecipe(bytes,{...info,...patch}));
});

test('replay ledger binds each exact capture to its position, plan, recipe, build and input', () => {
  const [trial,other] = schedule(cpus);
  const identity = {plan:'pilot', inputs:'1'.repeat(64), build:'2'.repeat(64), recipe};
  const row = {...identity, file:trial.file, id:trial.id, result:hits()};
  const bytes = Buffer.from(JSON.stringify(row));
  const receipt = [trial.file,createHash('sha256').update(bytes).digest('hex')];
  const manifest = {...identity,reports:[receipt]};
  assert.deepEqual(readRecord(manifest,trial,0,bytes),row.result);
  assert.throws(() => readRecord(manifest,trial,1,bytes));
  assert.throws(() => readRecord(manifest,other,0,bytes));
  assert.throws(() => readRecord(manifest,trial,0,Buffer.concat([bytes,Buffer.of(10)])));
  for (const k of Object.keys(identity))
    assert.throws(() => readRecord({...manifest,[k]:'changed'},trial,0,bytes));
});

test('counter evidence accounts for each outcome and at most one in-flight continuation', () => {
  for (const n of [9,10,11]) {
    const row = hits();
    row.rustCall.continuation = n;
    assert.deepEqual(checkHits(row), row.rustCall);
  }
  for (const change of [
    row => row.rustHits++, row => row.rustCall.fallback = -1, row => row.rustCall.second = 11,
    row => row.rustCall.second = 0.5, row => row.rustCall.continuation = 12,
    row => row.rustCall.continuation = 8, row => row.rustCall.extra = 1,
    row => delete row.rustCall, row => row.rustCall.hot = 2**53
  ]) {
    const row = hits();
    change(row);
    assert.throws(() => checkHits(row));
  }
  assert.throws(() => checkHits({rustHits:1,rustCall:{hot:0,second:0,continuation:0,fallback:1}}));
});

function arm(id) {
  const grouped = id !== 'A', live = id === 'L' || id === 'Q', probe = id === 'P' || id === 'Q';
  const modules = grouped ? 1 : 2;
  const prepared = {call:{recipe,grouped,inventory:'b'.repeat(64)}, modules, compiled:modules,
    total:modules, entries:2, deferred:0, refused:0,
    planDigest:(grouped ? 'c' : 'd').repeat(64), bytes:800, codeBytes:probe ? 452 : 400,
    blockInputs:{groups:modules,fragments:2,captured:2,bytes:300,digest:(grouped ? 'e' : 'f').repeat(64)}};
  if (id !== 'A' && id !== 'B') prepared.rust = {
    inputBytes:300, fragments:2, changed:1, digest:(live ? '8' : '9').repeat(64),
    mode:probe ? 'hits' : 'timing', pass:live ? 'callLive' : 'callMaterialized', publicBytes:130
  };
  return [id,prepared,probe ? hits() : {}];
}

test('grouping may change the plan but cannot change the recipe or source inventory', () => {
  const verify = callEvidence(recipe);
  for (const id of 'PQABMLLMBA') verify(...arm(id));
  for (const change of [
    p => p.call.inventory = '0'.repeat(64), p => p.call.recipe = '0'.repeat(64),
    p => p.call.grouped = false, p => p.planDigest = '1'.repeat(64),
    p => p.blockInputs.digest = '1'.repeat(64), p => p.entries++,
    p => p.blockInputs.captured--, p => p.compiled++
  ]) {
    const check = callEvidence(recipe), b = arm('B');
    check(...arm('P'));
    change(b[1]);
    assert.throws(() => check(...b));
  }
  for (const prop of [p => p.planDigest = 'c'.repeat(64), p => p.blockInputs.digest = 'e'.repeat(64),
    p => p.entries++, p => p.blockInputs.bytes++, p => p.blockInputs.fragments++, p => p.deferred++]) {
    const check = callEvidence(recipe), a = arm('A');
    check(...arm('Q'));
    prop(a[1]);
    assert.throws(() => check(...a));
  }
});

test('each timed Rust body needs its own exact probe and four installed markers', () => {
  for (const [timed,probe] of [['M','P'],['L','Q']]) {
    for (const change of [
      p => p.rust.publicBytes++, p => p.rust.digest = '3'.repeat(64), p => p.codeBytes++,
      (_,r) => r.rustCall = hits().rustCall, (_,r) => r.rustHits = 1
    ]) {
      const check = callEvidence(recipe), sample = arm(timed);
      check(...arm(probe));
      change(sample[1],sample[2]);
      assert.throws(() => check(...sample));
    }
    const check = callEvidence(recipe);
    check(...arm(probe === 'P' ? 'Q' : 'P'));
    assert.throws(() => check(...arm(timed)));
  }
  const check = callEvidence(recipe), a = arm('A');
  check(...arm('A'));
  a[1].codeBytes++;
  assert.throws(() => check(...a));
});

test('within-order ratios, additive contrasts and order sensitivity exclude both probes', () => {
  const rows = schedule(cpus).map(({id,pass}) =>
    ['P','Q'].includes(id) ? {id,pass,counts:hits().rustCall} :
      {id,pass,fresh:720,cpu:({A:100,B:110,M:90,L:pass === 1 ? 80 : 70,N:10*pass})[id]});
  const report = scoreCalls(rows);
  assert.equal(report.meanRatio.A,7.5);
  assert.equal(report.meanRatio.L,5.75);
  assert.equal(report.meanCpu.L,75);
  assert.equal(report.meanDelta.LA,-25);
  assert.equal(report.orderInteraction.LM,-10);
  assert.equal(report.orders[0].percent.LM,-1000/90);
  const d = report.meanPointsOfA;
  assert.equal(d.BA+d.MB+d.LM,d.LA);
  assert.ok(report.sameFresh);
  for (const bad of [rows.slice(1), rows.with(3,rows[4]), rows.with(5,{...rows[5],cpu:0})])
    assert.throws(() => scoreCalls(bad));
});

test('placement compares three queue plans with a same-plan chained control and no probes', () => {
  const trials = schedule(cpus,'placement');
  assert.equal(trials.map(t => t.id).join(''),'ATNSBBSNTA');
  const rows = trials.map(({id,pass}) => ({id,pass,fresh:720,cpu:{A:120,S:110,B:100,T:108,N:10}[id]}));
  const report = scoreCalls(rows,'placement');
  assert.deepEqual(report.probes,{});
  assert.equal(report.meanDelta.BT,-8);
  assert.equal(report.meanDelta.SA,-10);
  assert.equal(report.meanRatio.B,10);

  function setup(id) {
    const [,p,row] = arm(id === 'S' ? 'A' : id === 'T' ? 'B' : id);
    if (id === 'S') {
      p.call.singletons = true;
      p.planDigest = '1'.repeat(64);
      p.blockInputs.digest = '2'.repeat(64);
    }
    if (id === 'T') p.call.redirects = 2;
    return [id,p,row];
  }
  const verify = callEvidence(recipe);
  for (const id of 'ATSBBSTA') verify(...setup(id));
  for (const [id,edit] of [
    ['T',p => p.call.redirects--],
    ['T',p => p.bytes++],
    ['T',p => p.planDigest = '1'.repeat(64)],
    ['S',p => delete p.call.singletons],
    ['S',p => p.modules = p.blockInputs.groups = 1],
    ['S',p => p.blockInputs.digest = 'e'.repeat(64)]
  ]) {
    const check = callEvidence(recipe), changed = setup(id);
    check(...setup('B'));
    edit(changed[1]);
    assert.throws(() => check(...changed));
  }
});

test('branch schedules select the recipe scene and reverse four fresh C++ and native launches', () => {
  const orders = [];
  for (const plan of ['branches','branchesRepeat']) {
    const trials = schedule(cpus,plan,'D');
    const first = trials.slice(0,4).map(t => t.id);
    assert.equal(trials.length,8);
    assert.deepEqual(first,trials.slice(4).map(t => t.id).reverse());
    assert.equal(first.toSorted().join(''),'ABNS');
    assert.equal(new Set(trials.map(t => t.file)).size,8);
    for (const t of trials) {
      assert.equal(t.scene,'D');
      assert.equal(t.cadence,'stress');
      assert.equal(t.file,['D',t.pass,t.id].join('-')+'.json');
      assert.equal(t.branchPass,({A:'branchOriginal',S:'branchSolo',B:'branchJoint'})[t.id]);
      assert.equal(t.target,t.id === 'N' ? 'desktop' : 'emulatorjs-worker');
    }
    const rows = trials.map(({id,pass}) => ({id,pass,fresh:900,cpu:{A:120,S:110,B:95,N:10}[id]}));
    const report = scoreCalls(rows,plan,'D');
    assert.equal(report.scene,'D');
    assert.deepEqual(report.probes,{});
    assert.deepEqual(report.meanDelta,{SA:-10,BS:-15,BA:-25});
    assert.deepEqual(report.meanRatio,{A:12,S:11,B:9.5});
    orders.push(report.orders[0].order);
    assert.equal(schedule(cpus,plan,'A')[0].cadence,'full');
    assert.equal(schedule(cpus,plan,'C')[0].cadence,'half');
    assert.throws(() => schedule(cpus,plan));
    assert.throws(() => schedule(cpus,plan,'F'));
    assert.throws(() => scoreCalls(rows.slice(1),plan,'D'));
  }
  assert.notEqual(orders[0],orders[1]);
  assert.throws(() => schedule(cpus,'pilot','D'));
});

test('the branch recipe, ledger and each report must agree on the selected scene', () => {
  const inputs = '2'.repeat(64), plan = 'branches', scene = 'B';
  const hash = bytes => createHash('sha256').update(bytes).digest('hex');
  const owners = [{entries:[4,8]},{entries:[12]},{entries:[16]}];
  const edges = [{block:0,target:1},{block:1,target:2}];
  const check = change => {
    const bytes = Buffer.from(JSON.stringify({inputs,cpus,siblings,scene,owners,edges,...change}));
    return checkRecipe(bytes,{inputs,cpus,siblings,plan,scene,recipe:hash(bytes)});
  };
  assert.deepEqual(check({}),{owners:3,edges:2,originalLocal:0});
  const original = value => check({edges:[{...edges[0],originalLocal:value},edges[1]]});
  assert.equal(original(true).originalLocal,1);
  assert.throws(() => original(false));
  assert.throws(() => original(1));
  for (const change of [{scene:'D'},{scene:undefined},{owners:[1]},{edges:[]},{edges:{length:2}}])
    assert.throws(() => check(change));
  const [trial] = schedule(cpus,plan,scene);
  const identity = {scene,plan,recipe,inputs,build:'3'.repeat(64)};
  const result = {ok:true};
  function read(saved, selected) {
    const bytes = Buffer.from(JSON.stringify({...identity,scene:saved,id:trial.id,file:trial.file,result}));
    const manifest = {...identity,scene:selected,reports:[[trial.file,hash(bytes)]]};
    return readRecord(manifest,trial,0,bytes);
  }
  assert.deepEqual(read(scene,scene),result);
  assert.throws(() => read('D',scene));
  assert.throws(() => read(scene,'D'));
  assert.throws(() => read(undefined,scene));
});

test('branch placement keeps owner coverage and localizes all selected edges only in the joint arm', () => {
  const check = (originalLocal = 0) => callEvidence(recipe,{owners:3,edges:2,originalLocal});
  function setup(id) {
    const [,p,row] = arm(id === 'S' ? 'A' : id);
    p.entries = 8;
    p.blockInputs.fragments = 6;
    p.blockInputs.captured = 4;
    p.call.edges = 2;
    p.call.local = id === 'B' ? 2 : 0;
    if (id === 'S') {
      p.call.singletons = true;
      p.modules = p.compiled = p.total = p.blockInputs.groups = 3;
      p.planDigest = '1'.repeat(64);
      p.blockInputs.digest = '2'.repeat(64);
    }
    return [id,p,row];
  }
  for (const order of ['ASBBSA','SBAABS','BSAASB']) {
    const verify = check();
    for (const id of order) verify(...setup(id));
  }
  for (const [id,edit] of [
    ['A',p => p.call.edges--], ['A',p => p.call.local++], ['A',p => p.call.inventory = '0'.repeat(64)],
    ['S',p => p.call.local++], ['S',p => p.modules = p.blockInputs.groups = 2],
    ['S',p => delete p.call.singletons], ['S',p => p.blockInputs.captured--],
    ['B',p => p.call.local--], ['B',p => delete p.call.edges], ['B',p => p.entries--],
    ['B',p => p.blockInputs.bytes++], ['B',p => p.blockInputs.fragments++],
    ['B',p => p.rust = {}], ['B',(_,row) => row.rustHits = 1]
  ]) {
    const verify = check(), changed = setup(id);
    verify(...setup(id === 'B' ? 'S' : 'B'));
    edit(changed[1],changed[2]);
    assert.throws(() => verify(...changed));
  }

  const mixed = check(1);
  assert.throws(() => check(1)(...setup('A')));
  for (const id of 'ASBBSA') {
    const [,p,row] = setup(id);
    if (id === 'A') p.call.local = 1;
    p.call.others = 3;
    p.call.otherLocal = id === 'S' ? 0 : 2;
    mixed(id,p,row);
  }
  for (const patch of [{others:3}, {otherLocal:2}, {others:3,otherLocal:4},
    {others:1.5,otherLocal:0}, {others:3,otherLocal:-1}]) {
    const [,p,row] = setup('B');
    assert.throws(() => check()('B',{...p,call:{...p.call,...patch}},row));
  }
  for (const patch of [{}, {others:4,otherLocal:2}, {others:3,otherLocal:1}]) {
    const [,p,row] = setup('B');
    assert.throws(() => mixed('B',{...p,call:{...p.call,...patch}},row));
  }
});

test('reuse compares live guard checks and their reuse to fresh grouped C++ and native arms', () => {
  const trials = schedule(cpus,'reuse');
  assert.equal(trials.map(t => t.id).join(''),'QUBLNRRNLB');
  assert.equal(new Set(trials.map(t => t.file)).size,10);
  assert.ok(trials.every(t => t.scene === 'E' && t.cadence === 'half' &&
    t.target === (t.id === 'N' ? 'desktop' : 'emulatorjs-worker')));
  assert.throws(() => schedule(cpus,'reuse','D'));
  const rows = trials.map(({id,pass}) => ['Q','U'].includes(id) ?
    {id,pass,counts:{...hits().rustCall,second:id === 'Q' ? 6 : 7}} :
    {id,pass,cpu:{B:100,L:90,R:pass === 1 ? 80 : 70,N:10*pass}[id],fresh:720});
  const report = scoreCalls(rows,'reuse');
  assert.deepEqual(report.orders.map(o => o.order),['BLNR','RNLB']);
  assert.equal(report.probes.Q.second,6);
  assert.equal(report.probes.U.second,7);
  assert.deepEqual(report.meanDelta,{LB:-10,RL:-15,RB:-25});
  assert.deepEqual(report.meanRatio,{B:7.5,L:6.75,R:5.75});
  assert.equal(report.meanPointsOfB.RL,-15);
  assert.equal(report.orders[0].percent.RL,-1000/90);
  assert.equal(report.orderInteraction.RL,-10);
  assert.ok(report.sameFresh);
  assert.throws(() => scoreCalls(rows.slice(1),'reuse'));
  assert.throws(() => scoreCalls(rows.with(4,rows[5]),'reuse'));
});

function reuseArm(id) {
  const probe = id === 'Q' || id === 'U', reuse = id === 'R' || id === 'U';
  const [,p,row] = arm(id === 'B' ? 'B' : probe ? 'Q' : 'L');
  const publicBytes = reuse ? 100 : 130;
  if (p.rust) Object.assign(p.rust,{pass:reuse ? 'callReuse' : 'callLive',
    digest:(reuse ? '6' : '8').repeat(64), publicBytes, outputBytes:300+publicBytes,
    privateBytes:200, replacedBytes:200, blocks:4, refused:1});
  p.codeBytes = 400 + (id === 'B' ? 0 : publicBytes) + (probe ? 60 : 0);
  p.bytes = 120 + p.codeBytes;
  return [id,p,row];
}

test('reuse requires the same placement, private code size, four probes and a shorter installed caller', () => {
  const check = () => callEvidence(recipe,undefined,true);
  const verify = check();
  for (const id of 'QUBLRRLB') verify(...reuseArm(id));
  for (const [id,change] of [
    ['B',p => p.call.inventory = '1'.repeat(64)], ['B',p => p.bytes++],
    ['B',p => p.chainStub = {}], ['B',p => p.rust = {}], ['B',p => p.planDigest = '1'.repeat(64)],
    ['Q',p => p.rust.pass = 'callReuse'], ['U',p => p.rust.pass = 'callLive'],
    ['U',p => p.blockInputs.digest = '9'.repeat(64)], ['U',p => p.modules++],
    ['U',p => p.rust.privateBytes++], ['U',p => p.rust.replacedBytes++],
    ['U',p => p.rust.digest = '8'.repeat(64)], ['U',p => p.rust.outputBytes++],
    ['U',p => { p.rust.publicBytes = 130; p.rust.outputBytes = 430; }],
    ['U',(_,r) => r.rustHits++], ['R',(_,r) => r.rustCall = hits().rustCall],
    ['R',p => p.rust.digest = '0'.repeat(64)], ['R',p => { p.bytes += 30; p.codeBytes += 30; }],
    ['R',p => { p.bytes -= 3; p.codeBytes -= 3; }]
  ]) {
    const verify = check();
    for (const key of 'QUBLR') {
      const item = reuseArm(key);
      if (id === key) {
        change(item[1],item[2]);
        assert.throws(() => verify(...item));
        break;
      }
      verify(...item);
    }
  }
  const tooSmall = check();
  for (const id of 'QUBLR') {
    const data = reuseArm(id);
    if (id === 'U') { data[1].codeBytes -= 9; data[1].bytes -= 9; }
    if (id === 'R') assert.throws(() => tooSmall(...data));
    else tooSmall(...data);
  }
  const noProbe = check();
  for (const id of 'QBL') noProbe(...reuseArm(id));
  assert.throws(() => noProbe(...reuseArm('R')));
});

test('compose keeps the native control interior and estimates the interaction within each order', () => {
  const trials = schedule(cpus,'compose');
  assert.equal(trials.map(t => t.id).join(''),'QXABHNLFFLNHBA');
  assert.equal(new Set(trials.map(t => t.file)).size,14);
  for (const {id,scene,cadence,target,chain} of trials) {
    assert.equal(scene,'E');
    assert.equal(cadence,'half');
    assert.equal(target,id === 'N' ? 'desktop' : 'emulatorjs-worker');
    assert.equal(chain,({Q:'control', X:'hits', A:'control', B:'control',
      H:'timing', L:'control', F:'timing'})[id]);
  }
  assert.throws(() => schedule(cpus,'compose','B'));
  for (const plan of ['pilot','repeat','reuse','placement','branches','branchesRepeat'])
    assert.ok(schedule(cpus,plan,'E').every(t => !('chain' in t)));
  const verify = callEvidence(recipe,undefined,'compose');
  const rows = trials.map(({id,pass}) => {
    const counts = id === 'N' ? undefined : verify(...composeArm(id));
    return counts ? {id,pass,counts} :
      {id,pass,fresh:720,cpu:{A:120,B:100,H:90,L:80,F:pass === 1 ? 65 : 73,N:10*pass}[id]};
  });
  const result = scoreCalls(rows,'compose');
  assert.deepEqual(result.orders.map(o => o.order),['ABHNLF','FLNHBA']);
  assert.deepEqual(result.orders.map(o => o.interaction),[-5,3]);
  assert.equal(result.meanInteraction,-1);
  assert.deepEqual(result.meanDelta,{HB:-10,FL:-11,FB:-31,FA:-51,FH:-21,LB:-20,BA:-20,LA:-40});
  assert.equal(result.meanRatio.F,(65/10+73/20)/2);
  assert.equal(result.meanPointsOfA.FA,-42.5);
  assert.equal(result.orderInteraction.FL,8);
  assert.ok(result.sameFresh);
  assert.deepEqual(result.probes.Q,hits().rustCall);
  assert.deepEqual(result.probes.X,{...hits().rustCall,
    chain:{hit:70,miss:20,refused:10,attempts:100,inlinePercent:70,successPercent:90}});
  assert.throws(() => scoreCalls(rows.slice(1),'compose'));
  assert.throws(() => scoreCalls(rows.with(4,rows[5]),'compose'));
});

function composeArm(id) {
  const [,p,row] = id === 'A' ? arm('A') : reuseArm(({X:'Q',H:'B',F:'L'})[id] ?? id);
  const mode = id === 'X' ? 'hits' : ['H','F'].includes(id) ? 'timing' : 'control';
  const stub = id === 'A' ? 'a' : {control:'b',timing:'c',hits:'d'}[mode];
  // F alone crosses the section length boundary.
  const added = ({X:400,H:370,F:371})[id] ?? 0;
  p.codeBytes += added;
  p.bytes += added;
  p.chainStub = {mode,added,core:'1'.repeat(64),helper:'2'.repeat(64),
    modules:p.modules,bytes:p.codeBytes,stub:stub.repeat(64)};
  if (id === 'X') row.rustChain = {hit:70,miss:20,refused:10};
  return [id,p,row];
}

function rejectCompose(id,edit) {
  const verify = callEvidence(recipe,undefined,'compose');
  for (const key of 'QXABHLF') {
    const item = composeArm(key);
    if (id === key) {
      edit(item[1],item[2]);
      assert.throws(() => verify(...item));
      return;
    }
    verify(...item);
  }
  assert.fail('Missing compose arm');
}

test('compose requires identical live edits, helper sets, module sizes before stub growth and source', () => {
  const grow = p => { ++p.bytes; ++p.codeBytes; ++p.chainStub.bytes; };
  for (const [id,change] of [
    ['Q',p => delete p.chainStub], ['Q',p => p.chainStub.extra = 1],
    ['X',p => p.chainStub.modules++], ['X',p => p.chainStub.mode = 'timing'],
    ['X',p => p.chainStub.stub = 'b'.repeat(64)], ['X',p => p.chainStub.added = 391],
    ['A',p => p.chainStub.core = 'f'.repeat(64)], ['A',p => p.chainStub.added = 1],
    ['A',p => p.chainStub.stub = 'd'.repeat(64)],
    ['B',p => p.chainStub.stub = 'a'.repeat(64)], ['B',p => p.call.grouped = false],
    ['H',p => p.chainStub.helper = '7'.repeat(64)], ['H',p => p.chainStub.stub = 'd'.repeat(64)],
    ['H',p => p.rust = {}], ['H',p => p.planDigest = '8'.repeat(64)],
    ['L',p => p.chainStub.stub = '5'.repeat(64)], ['L',p => p.bytes++],
    ['F',p => p.chainStub.stub = '7'.repeat(64)], ['F',p => p.chainStub.bytes++],
    ['F',p => p.blockInputs.digest = '1'.repeat(64)], ['F',p => p.rust.privateBytes++],
    ['F',p => p.call.inventory = '9'.repeat(64)], ['F',p => p.rust.pass = 'callReuse'],
    ['X',grow], ['H',grow], ['F',grow],
    ...['X','L','F'].map(id => [id,p => p.rust.digest = '7'.repeat(64)])
  ]) rejectCompose(id,change);
  assert.throws(() => callEvidence(recipe)(...composeArm('Q')));
});

test('the two probe types count independently and no chain markers can hide missing call markers', () => {
  for (const [id,edit] of [
    ['Q',r => r.rustChain = {hit:1,miss:0,refused:0}],
    ['X',r => delete r.rustChain], ['X',r => r.rustChain.hit = 0],
    ['X',r => r.rustChain.refused = -1], ['X',r => r.rustHits = r.rustChain.hit],
    ['X',r => delete r.rustCall], ['F',r => r.rustChain = {hit:1,miss:0,refused:0}],
    ['H',r => r.rustHits = 1], ['L',r => r.rustCall = hits().rustCall]
  ]) rejectCompose(id,(_,r) => edit(r));
  const verify = callEvidence(recipe,undefined,'compose');
  for (const id of 'QX') {
    const item = composeArm(id), p = item[1];
    p.bytes -= 9;
    p.codeBytes -= 9;
    p.chainStub.bytes -= 9;
    verify(...item);
  }
  for (const id of 'ABH') verify(...composeArm(id));
  assert.throws(() => verify(...composeArm('L')));
});
