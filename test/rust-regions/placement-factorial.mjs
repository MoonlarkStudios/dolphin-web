// SPDX-License-Identifier: GPL-2.0-or-later
// A original, B grouped, C original + batch, D grouped + batch, N native.
// CPU is emulation-thread ms per guest second. Negative changes favor
// the first arm of each contrast. Never include private receipt fields.
const browsers = ['A','B','C','D'];
const ids = [...browsers,'N'];
const contrasts = ['DA','DB','DC','BA','CA'];
const common = ['cpu','guestSeconds','wallMs','speed','fresh','p99','slow'];
const costs = ['modules','entries','code','bytes','prep','installMs','runtimeCompiles',
  'runtimeCompileMs','maxMs','drops','uncovered','warmupAudioMs','gameplayAudioMs',
  'rendererCpuSeconds','rendererRssMiB','startupBackingMiB'];
const map = (keys,fn) => Object.fromEntries(keys.map(k => [k,fn(k)]));

function check(ok) {
  if (!ok) throw Error('Incomplete or inconsistent placement factorial');
}

function measurement(row,browserCosts) {
  const native = row.id === 'N';
  const result = map(native ? common : [...common,...browserCosts],key => {
    const value = row[key];
    check(Number.isFinite(value) && value >= 0);
    return value;
  });
  check(row.cpu > 0 && row.guestSeconds > 0 && row.wallMs > 0 && row.speed > 0 &&
    row.p99 > 0 && row.fresh > 0 && [row.fresh,row.slow].every(Number.isSafeInteger));
  if (!native) check(row.maxMs >= row.p99 && row.rendererRssMiB > 0 &&
    [row.modules,row.entries,row.code,row.bytes,row.runtimeCompiles,row.drops].every(Number.isSafeInteger));
  return result;
}

function scoreOrder(group,pass,browserCosts) {
  const order = group.map(r => r.id).join('');
  const arms = Object.fromEntries(group.map(row => [row.id,measurement(row,browserCosts)]));
  const delta = map(contrasts,([x,y]) => arms[x].cpu-arms[y].cpu);
  const ratio = ([x,y]) => arms[x].cpu/arms[y].cpu;
  const cpuChangePercent = map(contrasts,pair => 100*(ratio(pair)-1));
  const nativeMultiples = map(browsers,id => arms[id].cpu/arms.N.cpu);
  // Difference of differences in CPU units and ratio of ratios in %.
  // Percentage-point differences have distinct reference denominators.
  const interaction = {
    delta:delta.DC-delta.BA,
    percent:100*(ratio('DC')/ratio('BA')-1),
    groupingPoints:cpuChangePercent.DC-cpuChangePercent.BA,
    batchPoints:cpuChangePercent.DB-cpuChangePercent.CA
  };
  return {pass,order,arms,delta,cpuChangePercent,nativeMultiples,interaction};
}

function median(values) {
  check(values.length && values.every(Number.isFinite));
  const sorted = values.toSorted((a,b) => a-b);
  const i = Math.floor(sorted.length/2);
  return sorted.length%2 ? sorted[i] : sorted[i-1]/2+sorted[i]/2;
}

// The median of two orders is their arithmetic mean. Compute all cost
// differences within an order, before taking the median across scenes.
function summarize(records,metrics) {
  const field = (key,keys) => map(keys,k => median(records.map(r => r[key][k])));
  return {
    cpu:field('cpu',ids),nativeMultiples:field('nativeMultiples',browsers),
    delta:field('delta',contrasts),cpuChangePercent:field('cpuChangePercent',contrasts),
    interaction:field('interaction',['delta','percent','groupingPoints','batchPoints']),
    changes:map(contrasts,pair => map(metrics,key =>
      median(records.map(r => r.changes[pair][key]))))
  };
}

function scoreScene(scene,groups,browserCosts,metrics) {
  const [first,second] = groups;
  check(first.length === ids.length && second.length === ids.length &&
    new Set(first.map(r => r.id)).size === ids.length &&
    first.every((r,i) => r.id === second.at(-i-1).id));
  const orders = groups.map((group,i) => scoreOrder(group,i+1,browserCosts));
  const mean = summarize(orders.map(({arms,...values}) => ({
    ...values,cpu:map(ids,id => arms[id].cpu),
    changes:map(contrasts,([x,y]) => map(metrics,key => arms[x][key]-arms[y][key]))
  })),metrics);
  const sameFreshPictures = orders.every(({arms}) => browsers.every(id => arms[id].fresh === arms.A.fresh));
  return {scene,orders,mean,sameFreshPictures};
}

export function scoreFactorial(rows,trials,setupMetric) {
  check(setupMetric === undefined || ['pairSetupMs','registerSetupMs','returnSetupMs','loadSetupMs'].includes(setupMetric));
  check(Array.isArray(rows) && Array.isArray(trials) && rows.length === trials.length &&
    rows.length > 0 && rows.length <= 50 && rows.length%10 === 0);
  const groups = new Map();
  for (const [i,trial] of trials.entries()) {
    const {scene,id,pass} = trial ?? {}, row = rows[i];
    check(typeof scene === 'string' && /^[A-E]$/.test(scene) && ids.includes(id) &&
      (pass === 1 || pass === 2) && row?.scene === scene && row.id === id && row.pass === pass);
    if (!groups.has(scene)) groups.set(scene,[[],[]]);
    const pair = groups.get(scene);
    check(pass === 1 ? !pair[1].length : pair[0].length === ids.length);
    pair[pass-1].push(row);
  }
  const browserCosts = setupMetric ? [...costs,setupMetric] : costs;
  const metrics = [...common.slice(1),...browserCosts];
  const scenes = Array.from(groups,([scene,pair]) => scoreScene(scene,pair,browserCosts,metrics));
  return {scenes,aggregate:{sceneCount:scenes.length,median:summarize(scenes.map(s => s.mean),metrics),
    sameFreshPictures:scenes.every(s => s.sameFreshPictures)}};
}

// Only combine two separately verified factorial reports. Use each
// native clock in its own order. The two observations in each campaign
// have equal weight, as do the two campaigns. Never average medians.
export function repeatedFactorial(first,second) {
  const names = report => report.scenes.map(r => r.scene).sort().join('');
  check([first,second].every(r => names(r) === 'ABCDE'));
  const scenes = first.scenes.map(left => {
    const right = second.scenes.find(r => r.scene === left.scene);
    const orders = [...left.orders,...right.orders];
    check(orders.length === 4 && new Set(orders.map(o => o.order)).size === 4);
    const average = fn => orders.reduce((sum,o) => sum+fn(o),0)/orders.length;
    const field = (key,keys) => map(keys,k => average(o => o[key][k]));
    const cpuSpreadPercent = map(ids,id => {
      const cpu = orders.map(o => o.arms[id].cpu);
      return 100*(Math.max(...cpu)-Math.min(...cpu))/average(o => o.arms[id].cpu);
    });
    return {scene:left.scene,cpuSpreadPercent,
      cpu:map(ids,id => average(o => o.arms[id].cpu)),
      nativeMultiples:field('nativeMultiples',browsers),
      delta:field('delta',contrasts),cpuChangePercent:field('cpuChangePercent',contrasts),
      lower:map(contrasts,k => orders.filter(o => o.cpuChangePercent[k] < 0).length),
      interactionPercent:average(o => o.interaction.percent)};
  });
  const field = (key,keys) => map(keys,k => median(scenes.map(s => s[key][k])));
  return {scenes,aggregate:{orders:4*scenes.length,
    sameFreshPictures:first.aggregate.sameFreshPictures && second.aggregate.sameFreshPictures,
    lower:map(contrasts,k => scenes.reduce((n,s) => n+s.lower[k],0)),
    median:{cpu:field('cpu',ids),nativeMultiples:field('nativeMultiples',browsers),
      delta:field('delta',contrasts),cpuChangePercent:field('cpuChangePercent',contrasts),
      interactionPercent:median(scenes.map(s => s.interactionPercent))}}};
}
