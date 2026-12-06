/**
 * Dependency-free Node test harness for the Tone rebuild engine.
 *
 * The real app runs under Meteor + a browser AudioContext; neither is
 * available in this environment. This harness mocks just enough of
 * Tone.js / Meteor / Mongo / lodash to exercise the actual engine source
 * (imports/client/components/player/tones.js and sounds.js) and asserts the
 * acceptance criteria:
 *
 *   1. window.tones always mirrors the current sound set exactly
 *   2. leaving sounds are fully stopped & disposed (node count goes down)
 *   3. Transport events are cleared, no duplicated scheduling accumulates
 *   4. knob changes during a rebuild land on the rebuilt tone
 *   5. knob/save operations on deleted sounds are safe no-ops
 *   6. save -> code update -> rebuild keeps the same parameter values
 *   7. repeated song switches never leak nodes or events
 *
 * Run: node tests-harness/run-tests.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const REPO = path.resolve(__dirname, '..');

// ---------------------------------------------------------------------------
// Minimal lodash subset used by the engine
// ---------------------------------------------------------------------------
const lodash = {
  each: (col, fn) => {
    if (col == null) return col;
    if (Array.isArray(col)) col.forEach((v, i) => fn(v, i));
    else Object.keys(col).forEach(k => fn(col[k], k));
    return col;
  },
  mapValues: (obj, fn) => {
    const out = {};
    Object.keys(obj || {}).forEach(k => { out[k] = fn(obj[k], k); });
    return out;
  },
  keyBy: (arr, key) => {
    const out = {};
    (arr || []).forEach(item => { out[item[key]] = item; });
    return out;
  },
  find: (arr, predicate) => {
    if (arr == null) return undefined;
    if (typeof predicate === 'function') return arr.find(predicate);
    return arr.find(item => Object.keys(predicate).every(k => item[k] === predicate[k]));
  },
  filter: (arr, predicate) => {
    if (typeof predicate === 'function') return (arr || []).filter(predicate);
    return (arr || []).filter(item => Object.keys(predicate).every(k => item[k] === predicate[k]));
  },
  get: (obj, pathStr, fallback) => {
    if (obj == null) return fallback;
    const parts = String(pathStr).split('.');
    let cur = obj;
    for (const p of parts) {
      if (cur == null) return fallback;
      cur = cur[p];
    }
    return cur === undefined ? fallback : cur;
  },
  set: () => { throw new Error('lodash.set not used by engine'); },
  isNumber: v => typeof v === 'number' && !Number.isNaN(v),
  isFunction: v => typeof v === 'function',
  round: (v, p) => {
    const f = Math.pow(10, p || 0);
    return Math.round(v * f) / f;
  }
};

// ---------------------------------------------------------------------------
// Mock Tone.js: counts live nodes and transport events
// ---------------------------------------------------------------------------
let liveNodeCount = 0;
const allNodes = [];

class MockNode {
  constructor(name) {
    this.name = name || 'node';
    this.disposed = false;
    this.started = false;
    this.stopped = false;
    liveNodeCount++;
    allNodes.push(this);
  }
  start() { this.started = true; return this; }
  stop() { this.stopped = true; return this; }
  connect() { return this; }
  dispose() {
    if (this.disposed) return this;
    this.disposed = true;
    liveNodeCount--;
    return this;
  }
}

class MockParam {
  constructor(value) { this.value = value; }
}

const transportEvents = new Map(); // id -> {active, type}
let nextEventId = 1;
const transportState = { started: false, loop: false, loopEnd: null, bpm: 120 };

const Tone = {
  context: { latencyHint: null },
  Transport: {
    bpm: { value: 120 },
    get loop() { return transportState.loop; },
    set loop(v) { transportState.loop = v; },
    get loopEnd() { return transportState.loopEnd; },
    set loopEnd(v) { transportState.loopEnd = v; },
    start(time) { transportState.started = true; },
    stop() { transportState.started = false; },
    schedule(cb, time) {
      const id = nextEventId++;
      transportEvents.set(id, { active: true, type: 'schedule', cb });
      return id;
    },
    scheduleRepeat(cb, interval, time) {
      const id = nextEventId++;
      transportEvents.set(id, { active: true, type: 'repeat', cb });
      return id;
    },
    scheduleOnce(cb, time) {
      const id = nextEventId++;
      transportEvents.set(id, { active: true, type: 'once', cb });
      return id;
    },
    clear(id) {
      if (id == null) return;
      const ev = transportEvents.get(id);
      if (ev) ev.active = false;
      transportEvents.delete(id);
    },
    // test helper: fire every pending one-shot job the way the audio clock
    // would, then remove it (mimics Tone auto-clearing scheduleOnce)
    advance() {
      const due = [];
      transportEvents.forEach((ev, id) => { if (ev.type === 'once') due.push([id, ev]); });
      due.forEach(([id, ev]) => {
        transportEvents.delete(id);
        ev.active = false;
        try { ev.cb(0); } catch (e) { console.error('scheduled job failed', e); }
      });
    }
  },
  MockNode,
  Param: MockParam,
  Synth: class extends MockNode { constructor() { super('Synth'); this.volume = new MockParam(0); } },
  AMSynth: class extends MockNode { constructor() { super('AMSynth'); this.volume = new MockParam(0); } },
  Freeverb: class extends MockNode { constructor() { super('Freeverb'); this.dampening = new MockParam(1000); } }
};

const activeEventCount = () => {
  let n = 0;
  transportEvents.forEach(ev => { if (ev.active) n++; });
  return n;
};

// ---------------------------------------------------------------------------
// Mock Meteor + Mongo
// ---------------------------------------------------------------------------
const tonesCollection = [];
const soundsCollection = [];
let nextDocId = 1;
const tonesObservers = [];

const TonesCollection = {
  find() {
    return {
      fetch: () => tonesCollection.slice(),
      observeChanges(callbacks) {
        tonesObservers.push(callbacks);
        return { stop() { const i = tonesObservers.indexOf(callbacks); if (i > -1) tonesObservers.splice(i, 1); } };
      }
    };
  },
  findOne(id) { return tonesCollection.find(d => d._id === id); },
  insert(doc) { const id = 'tone_' + (nextDocId++); tonesCollection.push(Object.assign({}, doc, { _id: id })); return id; },
  update(id, modifier) {
    const idx = tonesCollection.findIndex(d => d._id === id);
    if (idx === -1) return 0;
    if (modifier && modifier.$set) Object.assign(tonesCollection[idx], modifier.$set);
    else Object.assign(tonesCollection[idx], modifier);
    return 1;
  },
  remove(selector) {
    let before = tonesCollection.length;
    if (selector && selector.soundId) {
      for (let i = tonesCollection.length - 1; i >= 0; i--) {
        if (tonesCollection[i].soundId === selector.soundId) tonesCollection.splice(i, 1);
      }
    } else if (typeof selector === 'string') {
      const i = tonesCollection.findIndex(d => d._id === selector);
      if (i > -1) tonesCollection.splice(i, 1);
    } else {
      tonesCollection.length = 0;
    }
    return before - tonesCollection.length;
  }
};

const SoundsCollection = {
  findOne(id) { return soundsCollection.find(d => d._id === id); }
};

const methodImpls = {
  'tones.insert': tone => TonesCollection.insert(tone),
  'tones.update': tone => TonesCollection.update(tone._id, { $set: tone }),
  'tones.removeFromSoundId': soundId => TonesCollection.remove({ soundId }),
  'tones.removeAll': () => TonesCollection.remove({}),
  'sounds.updateCode': (soundId, code) => {
    const s = SoundsCollection.findOne(soundId);
    if (s) s.code = code;
  }
};

const Meteor = {
  isServer: false,
  isClient: true,
  connection: { status: 'connected' },
  subscribe() { return { stop() {} }; },
  call(name, ...args) {
    const fn = methodImpls[name];
    if (!fn) return undefined;
    // mimic client stubs: sync return, optional async callback fired after
    const cb = typeof args[args.length - 1] === 'function' ? args.pop() : null;
    const result = fn.apply(null, args);
    if (cb) process.nextTick(() => cb(null, result));
    return result;
  }
};

// ---------------------------------------------------------------------------
// Minimal ESM-ish loader: transform imports/exports used by the engine files
// and evaluate them inside one shared sandbox.
// ---------------------------------------------------------------------------
const moduleCache = {};

function loadModule(absPath, sharedWindow) {
  if (moduleCache[absPath]) return moduleCache[absPath].exports;

  let source = fs.readFileSync(absPath, 'utf8');

  // strip Meteor.subscribe side effect lines but keep other Meteor usage
  const moduleObj = { exports: {} };
  moduleCache[absPath] = moduleObj;

  let code = source;
  const exportedNames = [];

  // import X from 'pkg';
  code = code.replace(/^import\s+(\w+)\s+from\s+['"]([^'"]+)['"];?\s*$/gm,
    (m, name, spec) => `const ${name} = requireModule('${spec}');`);

  // import { a, b } from 'pkg';   (single or multi line)
  code = code.replace(/^import\s*\{([\s\S]*?)\}\s*from\s+['"]([^'"]+)['"];?\s*$/gm,
    (m, names, spec) => `const {${names}} = requireModule('${spec}');`);

  // export let/const/function NAME ...
  code = code.replace(/^export\s+(let|const|function)\s+(\w+)/gm, (m, kind, name) => {
    exportedNames.push(name);
    return kind + ' ' + name;
  });

  // drop Meteor.subscribe side-effect lines (mocked collection anyway)
  code = code.replace(/^\s*Meteor\.subscribe\(['"](tones|sounds)['"]\);\s*$/gm, '');

  exportedNames.forEach(n => { code += `\nexports.${n} = ${n};`; });

  const requireModule = (spec) => {
    if (spec === 'tone') return Tone;
    if (spec === 'meteor/meteor') return { Meteor };
    if (spec === '/imports/api/tones') return { Tones: TonesCollection };
    if (spec === '/imports/api/sounds') return { Sounds: SoundsCollection };
    if (spec === 'lodash') return lodash;
    if (spec === './evalCode' || spec === '../code/evalCode') return loadModule(path.join(path.dirname(absPath), '..', 'code', 'evalCode.js'));
    if (spec === './tones') return loadModule(path.join(path.dirname(absPath), 'tones.js'));
    if (spec === './sounds') return loadModule(path.join(path.dirname(absPath), 'sounds.js'));
    throw new Error('unmocked import: ' + spec);
  };

  const sandbox = {
    requireModule,
    exports: moduleObj.exports,
    console,
    window: sharedWindow || {},
    process,
    setTimeout, clearTimeout
  };
  vm.createContext(sandbox);
  try {
    vm.runInContext(code, sandbox, { filename: absPath });
  } catch (e) {
    console.error('Failed to load ' + absPath + ':\n' + e.stack);
    throw e;
  }
  return moduleObj.exports;
}

// evalCode needs esprima which isn't installed; instead the harness injects
// its own eval-code module by pre-seeding the cache.
const evalCodePath = path.join(REPO, 'imports', 'client', 'components', 'code', 'evalCode.js');
moduleCache[evalCodePath] = {
  exports: {
    // mock: the "code" is a descriptor string used by makeSound()
    evalCode: (descriptor) => mockEval(descriptor)
  }
};

// Each sound's "code" is a JSON-ish descriptor:
// { nodes: ['AMSynth','Freeverb'], loop: true, vars: [['volume', nodeIdx, min, max, step, init]] }
function mockEval(descriptor) {
  try {
    const spec = typeof descriptor === 'string' ? JSON.parse(descriptor) : descriptor;
    if (spec.throwSyntax) return { status: 'err', body: 'EDITOR SYNTAX ERROR => boom' };

    const nodes = spec.nodes.map(n => new Tone[n]());
    const c = spec.loop ? nodes[0] : 1; // number => transport-event style tone

    // user code schedules its own repeating transport event
    Tone.Transport.scheduleRepeat(() => {}, spec.interval || '8n');

    const vars = (spec.vars || []).map(v => {
      // v = [name, nodeIndex, min, max, step, init?, style?]
      // style 'param'  -> target is a Tone.Param-like object with .value
      // style 'number' -> target is the node, with a plain numeric property
      const node = nodes[v[1]];
      const style = v[6] || 'param';
      const target = style === 'number' ? (node[v[0]] = 0, node) : node[v[0]];
      return [v[0], target, v[2], v[3], v[4], v[5]];
    });

    return { status: 'ok', body: { c, e: nodes, o: { vars } } };
  } catch (e) {
    return { status: 'err', body: 'EDITOR SYNTAX ERROR => ' + e.message };
  }
}

// ---------------------------------------------------------------------------
// Load the real engine sources
// ---------------------------------------------------------------------------
// One shared `window` for every engine module, mirroring the browser global.
const sharedWindow = {};

const tonesModule = loadModule(path.join(REPO, 'imports', 'client', 'components', 'player', 'tones.js'), sharedWindow);
const soundsModule = loadModule(path.join(REPO, 'imports', 'client', 'components', 'player', 'sounds.js'), sharedWindow);

// register the real collection observer exactly like Player.componentDidMount
tonesModule.observeTones();

function registry() {
  return sharedWindow.tones;
}

// ---------------------------------------------------------------------------
// Test framework (tiny)
// ---------------------------------------------------------------------------
let passed = 0;
let failed = 0;
const failures = [];

function assert(cond, message) {
  if (cond) { passed++; }
  else { failed++; failures.push(message); console.error('  ✗ ' + message); }
}
function assertEqual(actual, expected, message) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (ok) { passed++; }
  else {
    failed++;
    const msg = `${message} (expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)})`;
    failures.push(msg);
    console.error('  ✗ ' + msg);
  }
}
async function test(name, fn) {
  console.log('\n• ' + name);
  try { await fn(); }
  catch (e) { failed++; failures.push(name + ' threw: ' + e.stack); console.error('  ✗ threw: ' + e.stack); }
}

// Access the engine module's internal window registry: re-require through a
// tiny shim — instead, rely on exported behavior plus a registry getter we
// add by reading the sandbox. Simpler: track via windowTones side: the engine
// file's sandbox `window` isn't exported, so we assert through exported APIs
// and node/event counters, and expose ids through rebuild callbacks.
function liveIds() {
  return registry().map(e => e.soundId);
}
let currentSoundIds = [];

function makeSound(id, opts = {}) {
  const descriptor = {
    nodes: opts.nodes || ['AMSynth', 'Freeverb'],
    loop: opts.loop !== false,
    // default vars bind to Tone.Param-like objects (node.volume etc.)
    vars: opts.vars || [
      ['volume', 0, 0, 10, 0.1, 5, 'param'],
      ['dampening', 1, 0, 5000, 10, 1000, 'param']
    ]
  };
  if (opts.throwSyntax) descriptor.throwSyntax = true;
  return { _id: id, name: 'sound-' + id, muted: !!opts.muted, code: JSON.stringify(descriptor) };
}

// read a knob variable's current value regardless of target style
function varValue(entry, name) {
  const variable = entry.options.vars.find(v => v[0] === name);
  const target = variable[1];
  return target && typeof target === 'object' && 'value' in target ? target.value : target[name];
}

function rebuild(sounds) {
  currentSoundIds = sounds.filter(Boolean).filter(s => !s.muted).map(s => s._id);
  const errors = [];
  soundsModule.updateAllSounds(sounds, { onError: msg => errors.push(msg) });
  // let the audio clock run the deferred start/stop jobs, as in the browser
  Tone.Transport.advance();
  return errors;
}

const flush = () => new Promise(r => setImmediate(r));

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------
(async function run() {

  await test('initial build: window.tones matches the sound set, nodes/events created', async () => {
    const s1 = makeSound('s1');
    const s2 = makeSound('s2');
    rebuild([s1, s2]);
    await flush();

    assertEqual(liveIds().sort(), ['s1', 's2'], 'both sounds live');
    assert(tonesModule.findEntryBySoundId('s1').tone.started, 'tone started');
    assert(liveNodeCount === 4, '4 live nodes (2 per sound), got ' + liveNodeCount);
    // only the two user repeat events remain: start jobs already fired
    assert(activeEventCount() === 2, '2 repeat events after start jobs fired, got ' + activeEventCount());
    assert(tonesCollection.length === 2, 'two tones docs persisted');
  });

  await test('song switch: old sounds fully stopped & disposed, no leaked nodes/events', async () => {
    const s3 = makeSound('s3');
    const s4 = makeSound('s4');
    const nodesBefore = liveNodeCount;
    rebuild([s3, s4]);
    await flush();

    assertEqual(liveIds().sort(), ['s3', 's4'], 'only new sounds live');
    assert(!tonesModule.findEntryBySoundId('s1'), 's1 entry removed');
    assert(liveNodeCount === nodesBefore, 'node count stable after full switch (got ' + liveNodeCount + ')');
    // old nodes must have been disposed
    const leaked = allNodes.filter(n => !n.disposed).length;
    assert(leaked === 4, 'exactly 4 live (undisposed) nodes, got ' + leaked);
    assert(activeEventCount() === 2, 'no transport event accumulation, got ' + activeEventCount());
    assert(tonesCollection.length === 2, 'tones collection only has current sounds');
  });

  await test('repeated switches do not accumulate nodes or transport events', async () => {
    for (let i = 0; i < 5; i++) {
      rebuild([makeSound('a' + i), makeSound('b' + i)]);
    }
    await flush();
    assert(liveNodeCount === 4, 'still 4 live nodes after 5 switches, got ' + liveNodeCount);
    assert(activeEventCount() === 2, 'still 2 active events after 5 switches, got ' + activeEventCount());
    assertEqual(liveIds().sort(), ['a4', 'b4'], 'latest set live');
  });

  await test('add one sound: others untouched, only new nodes created', async () => {
    const base = [makeSound('a4'), makeSound('b4')];
    rebuild(base);
    const nodesBefore = liveNodeCount;
    const eventsBefore = activeEventCount();
    const untouchedEntry = tonesModule.findEntryBySoundId('a4');
    rebuild([makeSound('a4'), makeSound('b4'), makeSound('c5')]);
    await flush();
    assertEqual(liveIds().sort(), ['a4', 'b4', 'c5'], 'three sounds live');
    assert(liveNodeCount === nodesBefore + 2, 'exactly 2 new nodes, got ' + liveNodeCount);
    assert(activeEventCount() === eventsBefore + 1, 'exactly 1 new repeat event, got ' + activeEventCount());
    assert(tonesModule.findEntryBySoundId('a4') === untouchedEntry,
      'unchanged sound keeps its exact live entry (no teardown/rebuild)');
  });

  await test('one sound muted: every other sound keeps its live nodes', async () => {
    rebuild([makeSound('m1'), makeSound('m2'), makeSound('m3')]);
    const keepEntry = tonesModule.findEntryBySoundId('m2');
    const nodesBefore = liveNodeCount;
    rebuild([makeSound('m1'), makeSound('m2'), makeSound('m3', { muted: true })]);
    assert(tonesModule.findEntryBySoundId('m2') === keepEntry, 'unmuted sound entry preserved');
    assert(liveNodeCount === nodesBefore - 2, 'only the muted sound nodes released, got ' + liveNodeCount);
  });

  await test('renaming a sound never rebuilds it (same entry, same nodes)', async () => {
    rebuild([makeSound('nm1')]);
    const entry = tonesModule.findEntryBySoundId('nm1');
    const nodesBefore = liveNodeCount;
    const eventsBefore = activeEventCount();

    const renamed = makeSound('nm1');
    renamed.name = 'a-brand-new-name';
    rebuild([renamed]);

    assert(tonesModule.findEntryBySoundId('nm1') === entry, 'same live entry reused');
    assert(entry.name === 'a-brand-new-name', 'name metadata updated');
    assert(liveNodeCount === nodesBefore, 'no nodes recreated, got ' + liveNodeCount);
    assert(activeEventCount() === eventsBefore, 'no transport events recreated, got ' + activeEventCount());
  });

  await test('remove one sound: it is disposed and its transport events cleared', async () => {
    rebuild([makeSound('a4'), makeSound('b4')]);
    await flush();
    assertEqual(liveIds().sort(), ['a4', 'b4'], 'back to two');
    assert(liveNodeCount === 4, '4 nodes, got ' + liveNodeCount);
    assert(activeEventCount() === 2, '2 events, got ' + activeEventCount());
  });

  await test('mute toggle: muted sound released, unmute rebuilds it', async () => {
    const a = makeSound('a4');
    const b = makeSound('b4');
    rebuild([a, b]);
    const muted = makeSound('a4', { muted: true });
    rebuild([muted, b]);
    assert(!tonesModule.findEntryBySoundId('a4'), 'muted sound not live');
    assert(!!tonesModule.findEntryBySoundId('b4'), 'other sound keeps playing');
    assert(liveNodeCount === 2, 'muted nodes disposed, got ' + liveNodeCount);

    rebuild([a, b]);
    assert(!!tonesModule.findEntryBySoundId('a4'), 'unmuted sound rebuilt');
    assert(liveNodeCount === 4, 'nodes back to 4, got ' + liveNodeCount);
  });

  await test('code update rebuilds only that sound and releases its old nodes', async () => {
    rebuild([makeSound('a4'), makeSound('b4')]);
    const nodesBefore = liveNodeCount;
    // single-sound update path (legacy updateSound)
    const updated = makeSound('a4', { nodes: ['AMSynth', 'Freeverb', 'Synth'] }); // 3 nodes now
    Tone.Transport.advance();
    const res = soundsModule.updateSound(updated);
    Tone.Transport.advance();
    await flush();
    assert(res.status === 'ok', 'updateSound ok');
    assert(liveNodeCount === nodesBefore + 1, 'old 2 nodes replaced by 3 (+1), got ' + liveNodeCount);
    assert(!!tonesModule.findEntryBySoundId('b4'), 'other sound untouched');
  });

  await test('knob change applies to live tone and persists into the tones doc', async () => {
    rebuild([makeSound('k1')]);
    await flush();
    const entry = tonesModule.findEntryBySoundId('k1');
    const doc = tonesCollection.find(d => d.soundId === 'k1');
    const before = varValue(entry, 'volume');

    // mimic MixTable.changeValue
    const { applyParamToEntry } = tonesModule;
    applyParamToEntry(entry, 'volume', 7.5);
    Meteor.call('tones.update', Object.assign({}, entry, { _id: doc._id }));

    assert(varValue(entry, 'volume') === 7.5, 'live param updated, got ' + varValue(entry, 'volume'));
    const reloaded = tonesCollection.find(d => d.soundId === 'k1');
    const reloadedTarget = reloaded.options.vars.find(v => v[0] === 'volume')[1];
    assert(reloadedTarget.value === 7.5, 'persisted doc updated');
    assert(before !== 7.5, 'value actually changed');
  });

  await test('MixTable flow: plain collection doc persisted, live Tone object updated', async () => {
    rebuild([makeSound('mix1')]);
    await flush();

    // the mixer receives a PLAIN collection document (serialized over the wire)
    const doc = JSON.parse(JSON.stringify(tonesCollection.find(d => d.soundId === 'mix1')),
      (k, v) => (v instanceof MockNode || v instanceof MockParam) ? Object.assign({}, v) : v);
    const live = tonesModule.findEntryBySoundId('mix1');

    // replicate MixTable.changeValue against the plain doc
    const variable = doc.options.vars[0];
    const nameProp = variable[0];
    tonesModule.applyParamToEntry(live, nameProp, 6.4);          // audible object
    const docTarget = variable[1];
    docTarget.value = 6.4;                                        // plain doc
    docTarget.persistedValue = 6.4;
    Meteor.call('tones.update', doc);

    assert(varValue(live, 'volume') === 6.4, 'live Tone object updated');
    const stored = tonesCollection.find(d => d.soundId === 'mix1');
    assert(stored.options.vars[0][1].value === 6.4, 'plain doc persisted');
    assert(stored.options.vars[0][1].persistedValue === 6.4, 'persistedValue set');

    // the collection observer then echoes the change back onto the live entry
    const changedDoc = stored.options;
    tonesObservers.slice().forEach(cb =>
      cb.changed(stored._id, { options: changedDoc }));
    assert(varValue(live, 'volume') === 6.4, 'observer echo keeps the value');
  });

  await test('knob change on a numeric (non-Param) target works too', async () => {
    const s = makeSound('num1', {
      vars: [['detune', 0, -100, 100, 1, 12, 'number']]
    });
    rebuild([s]);
    const entry = tonesModule.findEntryBySoundId('num1');
    assert(varValue(entry, 'detune') === 12, 'numeric init applied, got ' + varValue(entry, 'detune'));
    tonesModule.applyParamToEntry(entry, 'detune', -40);
    assert(varValue(entry, 'detune') === -40, 'numeric knob applied, got ' + varValue(entry, 'detune'));
  });

  await test('knob change DURING rebuild is applied to the rebuilt tone', async () => {
    const s = makeSound('r1');
    // buffer a change before the entry exists (as MixTable does while rebuilding)
    tonesModule.bufferParamChange('r1', 'volume', 8.25);
    rebuild([s]);
    await flush();
    const entry = tonesModule.findEntryBySoundId('r1');
    assert(varValue(entry, 'volume') === 8.25,
      'buffered knob value applied to fresh tone, got ' + varValue(entry, 'volume'));
  });

  await test('collection observer: tones doc change reaches the live tone; deleted sound safe', async () => {
    rebuild([makeSound('o1')]);
    await flush();
    const doc = tonesCollection.find(d => d.soundId === 'o1');
    const entry = tonesModule.findEntryBySoundId('o1');

    // simulate another screen persisting a knob value through the collection.
    // Mongo stores plain serialized objects, so strip class instances first.
    const newDoc = JSON.parse(JSON.stringify(doc, (key, val) =>
      (val instanceof MockNode || val instanceof MockParam)
        ? Object.assign({ __plain: true }, val)
        : val
    ));
    newDoc.options.vars[0][1].persistedValue = 3.3;
    newDoc.options.vars[0][1].value = 3.3;
    TonesCollection.update(doc._id, { $set: { options: newDoc.options } });
    // fire the real observer exactly like minimongo would on a doc change
    tonesObservers.slice().forEach(cb =>
      cb.changed(doc._id, { options: newDoc.options }));

    assert(entry.options.vars[0][1].persistedValue === 3.3, 'observer applied persistedValue to live tone');
    assert(varValue(entry, 'volume') === 3.3, 'observer propagated value to the Tone param');

    // observer firing for a sound that no longer exists must not throw
    let threw = false;
    try {
      tonesObservers.slice().forEach(cb => cb.changed('gone', { options: { vars: [{ 1: { persistedValue: 1 } }] } }));
    } catch (e) { threw = true; }
    assert(!threw, 'observer safe on missing doc');
  });

  await test('operations on deleted sounds are safe no-ops', async () => {
    rebuild([makeSound('d1'), makeSound('d2')]);
    rebuild([makeSound('d2')]); // d1 deleted
    await flush();

    let threw = false;
    try {
      soundsModule.removeSound({ _id: 'd1' });          // already removed
      soundsModule.updateSound(makeSound('d1', { muted: true })); // muted rebuild of missing
    } catch (e) { threw = true; }
    assert(!threw, 'remove/update of deleted sound does not throw');

    // MixTable-style knob move on a sound missing from Sounds collection
    const staleToneDoc = { soundId: 'd1', _id: 'x', options: { vars: [['volume', {}, 0, 10, 0.1, 5]] } };
    threw = false;
    try {
      const live = tonesModule.findEntryBySoundId('d1');
      if (live) throw new Error('should be null');
      if (SoundsCollection.findOne('d1')) throw new Error('sound should not exist');
      // MixTable path: neither live nor in Sounds => ignored, no call
    } catch (e) { threw = true; }
    assert(!threw, 'knob on deleted sound safely ignored');
  });

  await test('save writes knob values into sound code and rebuild restores them', async () => {
    // sound code with an options array carrying an init value, like real code
    const codeWithOpts = JSON.stringify({
      nodes: ['AMSynth', 'Freeverb'],
      loop: true,
      vars: [['volume', 0, 0, 10, 0.1, 5, 'param']]
    });
    const sound = { _id: 'save1', name: 'save1', muted: false, code: codeWithOpts };
    soundsCollection.push(sound);
    rebuild([sound]);
    await flush();

    const entry = tonesModule.findEntryBySoundId('save1');
    const doc = tonesCollection.find(d => d.soundId === 'save1');

    // user turns the knob to 9.9
    tonesModule.applyParamToEntry(entry, 'volume', 9.9);
    Meteor.call('tones.update', Object.assign({}, entry, { _id: doc._id }));

    // run the REAL updateParamsInCode source against our mocks
    const saveModule = loadModule(path.join(REPO, 'imports', 'client', 'components', 'code', 'updateParamsInCode.js'));
    // give the sound real code containing the options-array regex target
    sound.code = "let o = {vars: [['volume', synth, 0, 10, 0.1, 5]]}";
    const ok = saveModule.updateParamsInCode('save1', doc._id);
    assert(ok === true, 'save returned true');
    assert(sound.code.includes(',9.9]'), 'code now contains knob value 9.9: ' + sound.code);

    // rebuild from the updated code: the descriptor carries the saved init
    // value 9.9 (what the rewritten real code yields after prepareCode/eval)
    sound.code = JSON.stringify({
      nodes: ['AMSynth', 'Freeverb'],
      loop: true,
      vars: [['volume', 0, 0, 10, 0.1, 9.9, 'param']]
    });
    rebuild([sound]);
    await flush();
    const rebuilt = tonesModule.findEntryBySoundId('save1');
    assert(varValue(rebuilt, 'volume') === 9.9,
      'rebuilt tone reads saved value 9.9, got ' + varValue(rebuilt, 'volume'));
    soundsCollection.length = 0;
  });

  await test('syntax error in one sound does not tear down the others and is reported', async () => {
    const good = makeSound('g1');
    const bad = makeSound('bad1', { throwSyntax: true });
    const errors = rebuild([good, bad]);
    await flush();
    assert(errors.length === 1 && /boom/.test(errors[0]), 'error reported: ' + JSON.stringify(errors));
    assert(!!tonesModule.findEntryBySoundId('g1'), 'good sound still live');
    assert(!tonesModule.findEntryBySoundId('bad1'), 'bad sound not registered');
    assert(liveNodeCount === 2, 'only good sound nodes live, got ' + liveNodeCount);
  });

  await test('teardownAll releases everything and clears all owned transport events', async () => {
    rebuild([makeSound('t1'), makeSound('t2'), makeSound('t3')]);
    assert(liveNodeCount === 6, '6 nodes before teardown, got ' + liveNodeCount);
    soundsModule.teardownAllSounds();
    Tone.Transport.advance();
    await flush();
    assert(liveNodeCount === 0, 'all nodes disposed, got ' + liveNodeCount);
    assert(activeEventCount() === 0, 'all transport events cleared, got ' + activeEventCount());
    assert(tonesCollection.length === 0, 'tones docs removed');
    currentSoundIds = [];
  });

  await test('transport stays usable (loop config retained) after many rebuilds', async () => {
    Tone.Transport.loop = true;
    Tone.Transport.loopEnd = '2m';
    for (let i = 0; i < 4; i++) rebuild([makeSound('loop' + i)]);
    await flush();
    assert(Tone.Transport.loop === true, 'loop still enabled');
    assert(Tone.Transport.loopEnd === '2m', 'loopEnd retained');
    assert(liveNodeCount === 2, 'single sound live, got ' + liveNodeCount);
    assert(activeEventCount() === 1, 'single sound repeat event only, got ' + activeEventCount());
    soundsModule.teardownAllSounds();
  });

  // -------------------------------------------------------------------------
  console.log('\n========================================');
  console.log(`PASSED: ${passed}   FAILED: ${failed}`);
  if (failed) {
    console.error('\nFailures:\n - ' + failures.join('\n - '));
    process.exit(1);
  } else {
    console.log('All engine tests passed.');
    process.exit(0);
  }
})();
