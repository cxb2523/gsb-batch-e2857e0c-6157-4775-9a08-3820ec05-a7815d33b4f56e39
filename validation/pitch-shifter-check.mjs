// Local verification harness for js/nodes/pitch-shifter-node.js
// No network access and no real Web Audio: the context, nodes, worklet and
// message port are deterministic stubs. Run with:
//   node validation/pitch-shifter-check.mjs
import assert from 'node:assert/strict';

// ---- timer instrumentation (only timers created by the node code) ---------
const timerStats = { created: 0, pending: 0 };
const realSetTimeout = globalThis.setTimeout;
const realClearTimeout = globalThis.clearTimeout;
const trackedTimers = new Set();

globalThis.setTimeout = (fn, ms, ...args) => {
    timerStats.created += 1;
    timerStats.pending += 1;
    const handle = realSetTimeout(() => {
        trackedTimers.delete(handle);
        timerStats.pending -= 1;
        fn(...args);
    }, ms);
    trackedTimers.add(handle);
    return handle;
};
globalThis.clearTimeout = (handle) => {
    if (trackedTimers.has(handle)) {
        trackedTimers.delete(handle);
        timerStats.pending -= 1;
    }
    realClearTimeout(handle);
};

const schedule = (fn, ms) => realSetTimeout(fn, ms);

// ---- fake Web Audio ------------------------------------------------------

class FakeParam {
    constructor(name, value) {
        this.name = name;
        this.value = value;
        this.ops = [];
    }
    _record(op, args) { this.ops.push({ op, args }); }
    setValueAtTime(v, t) { this.value = v; this._record('setValueAtTime', [v, t]); return this; }
    linearRampToValueAtTime(v, t) { this.value = v; this._record('linearRamp', [v, t]); return this; }
    setTargetAtTime(v, t, tc) { this.value = v; this._record('setTarget', [v, t, tc]); return this; }
    cancelScheduledValues(t) { this._record('cancel', [t]); return this; }
}

class FakeNode {
    constructor(ctx, kind) {
        this.ctx = ctx;
        this.kind = kind;
        this.connections = new Set();
    }
    connect(target) {
        this.connections.add(target);
        this.ctx.edges.push({ from: this, to: target });
        this.ctx.connectCount += 1;
        return target;
    }
    disconnect(target) {
        if (target) {
            this.connections.delete(target);
            this.ctx.edges = this.ctx.edges.filter((e) => !(e.from === this && e.to === target));
        } else {
            for (const t of this.connections) {
                this.ctx.edges = this.ctx.edges.filter((e) => !(e.from === this && e.to === t));
            }
            this.connections.clear();
        }
        this.ctx.disconnectCount += 1;
    }
}

class FakePort {
    constructor(owner) {
        this.owner = owner;
        this.onmessage = null;
        this.sent = [];
        this.queue = [];
    }
    postMessage(data) {
        this.sent.push(data);
        if (data && data.type === 'configure') {
            // The real processor replies with a fresh latency report.
            this.queueMessage({ type: 'latency', samples: this.owner.ctx.processorLatency });
        }
    }
    queueMessage(message) {
        this.queue.push(message);
        this._flush();
    }
    _flush() {
        if (!this.onmessage || !this.queue.length) return;
        const handler = this.onmessage;
        const messages = this.queue.splice(0);
        // Deliver asynchronously, like a real MessagePort.
        schedule(() => {
            if (this.onmessage !== handler) return;
            for (const m of messages) handler({ data: m });
        }, 0);
    }
}

class FakeWorkletNode extends FakeNode {
    constructor(ctx, name, options = {}) {
        super(ctx, 'worklet');
        this.name = name;
        this.options = options;
        this.parameters = new Map();
        const ratio = options.parameterData && options.parameterData.ratio;
        this.parameters.set('ratio', new FakeParam('ratio', typeof ratio === 'number' ? ratio : 1));
        this.port = new FakePort(this);
        ctx.workletNodes.push(this);
        // Processor constructor reports latency before onmessage is attached.
        this.port.queueMessage({ type: 'latency', samples: ctx.processorLatency });
    }
}

class FakeAudioContext {
    constructor({ sampleRate = 48000, processorLatency = 1600, autoResolveModule = false } = {}) {
        this.sampleRate = sampleRate;
        this.currentTime = 0;
        this.processorLatency = processorLatency;
        this.workletNodes = [];
        this.edges = [];
        this.connectCount = 0;
        this.disconnectCount = 0;
        this.addModuleCalls = 0;
        this.addModuleDeferred = makeDeferred();
        if (autoResolveModule) this.addModuleDeferred.resolve();
        this.audioWorklet = {
            addModule: (path) => {
                this.addModuleCalls += 1;
                assert.equal(typeof path, 'string');
                return this.addModuleDeferred.promise;
            }
        };
    }
    createGain() {
        const node = new FakeNode(this, 'gain');
        node.gain = new FakeParam('gain', 1);
        return node;
    }
    createDelay(max) {
        const node = new FakeNode(this, 'delay');
        node.delayTime = new FakeParam('delayTime', 0);
        node.maxDelayTime = max;
        return node;
    }
}

function makeDeferred() {
    let resolve, reject;
    const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
    return { promise, resolve, reject };
}

globalThis.AudioWorkletNode = FakeWorkletNode;

const { PitchShiftNodeUI } = await import('../js/nodes/pitch-shifter-node.js');

const FFTSIZE = 2048;
const OVERLAP = 4;
const ESTIMATE = FFTSIZE - FFTSIZE / OVERLAP; // 1536

function makeApp() {
    return { audioCtx: null, registerDynamicNode() {}, unregisterDynamicNode() {} };
}

function makeNode(ctx, app = makeApp()) {
    const node = new PitchShiftNodeUI(0, 0, app);
    node.fftSize = FFTSIZE;
    node.overlap = OVERLAP;
    node.initAudio(ctx);
    return node;
}

function lastOp(param, op) {
    for (let i = param.ops.length - 1; i >= 0; i--) {
        if (param.ops[i].op === op) return param.ops[i];
    }
    return null;
}

function edgesTouching(ctx, node) {
    return ctx.edges.filter((e) => e.from === node || e.to === node);
}

function assertExactDryDelay(node, ctx, samples) {
    const param = node.dryDelay.delayTime;
    const expected = samples / ctx.sampleRate;
    const set = lastOp(param, 'setValueAtTime');
    assert.ok(set, 'expected an immediate setValueAtTime on dry delay');
    assert.ok(Math.abs(set.args[0] - expected) < 1e-9,
        `dry delay should equal processor latency ${samples} samples (${expected}s), got ${set.args[0]}`);
    assert.ok(lastOp(param, 'cancel'), 'expected cancelScheduledValues before the immediate latency set');
}

async function settle() {
    await new Promise((r) => schedule(r, 0));
    await new Promise((r) => schedule(r, 0));
}

async function testReadyAfterContext() {
    // Node created after the context exists, module load still pending.
    const ctx = new FakeAudioContext();
    const node = makeNode(ctx);

    const workletEdgesAtInit = ctx.edges.filter((e) => e.from.kind === 'worklet' || e.to.kind === 'worklet');
    assert.equal(ctx.workletNodes.length, 0, 'no AudioWorkletNode before ready');
    assert.equal(workletEdgesAtInit.length, 0, 'no worklet connections before ready');
    assert.equal(timerStats.created, 0, 'no timers before ready');
    assert.equal(node.latencySamples, ESTIMATE, 'local estimate used while loading');

    const connectsBeforeReady = ctx.connectCount;
    ctx.addModuleDeferred.resolve();
    await settle();

    assert.equal(ctx.addModuleCalls, 1, 'module loaded once');
    assert.ok(node.workletNode, 'worklet attached after ready');
    assert.equal(ctx.connectCount - connectsBeforeReady, 2,
        'exactly input->worklet and worklet->wetGain are established on ready');
    assertExactDryDelay(node, ctx, ctx.processorLatency);
    assert.equal(node.latencyFromProcessor, true, 'processor latency adopted');

    const ramp = lastOp(node.bypassGain.gain, 'linearRamp');
    assert.ok(ramp, 'bypass faded with a ramp');
    assert.equal(ramp.args[0], 0, 'bypass ramps to zero');
    assert.equal(timerStats.created, 1, 'one bypass cleanup timer scheduled');

    await new Promise((r) => schedule(r, 120));
    assert.equal(node.bypassGain, null, 'bypass gain released after fade');
    assert.equal(edgesTouching(ctx, node.inputGain).filter((e) => e.to === node.wetGain).length, 0,
        'no residual bypass->wet edge after cleanup');
    assert.equal(timerStats.pending, 0, 'cleanup timer settled');

    node.onRemoved();
}

async function testReadyBeforeNodeCreation() {
    // Module already loaded for this context; node converges synchronously.
    const ctx = new FakeAudioContext();
    PitchShiftNodeUI.ensureWorklet(ctx);
    ctx.addModuleDeferred.resolve();
    await settle();
    assert.equal(PitchShiftNodeUI.isWorkletReady(ctx), true, 'context module is ready');

    const node = makeNode(ctx);
    assert.ok(node.workletNode, 'worklet attached immediately when module ready');
    await settle();
    assertExactDryDelay(node, ctx, ctx.processorLatency);
    node.onRemoved();
}

async function testRemovedWhilePending() {
    const ctx = new FakeAudioContext();
    const node = makeNode(ctx);
    const connectsBefore = ctx.connectCount;
    const timersBefore = timerStats.created;

    node.onRemoved();

    assert.equal(node.workletNode, null, 'no worklet at removal');
    assert.equal(ctx.connectCount, connectsBefore, 'no connection built after removal');
    assert.equal(timerStats.created, timersBefore, 'no timer created after removal');
    assert.equal(node.bypassGain, null, 'bypass released on removal');
    assert.equal(node.inputGain, null, 'graph torn down');

    // The shared module load now completes; the retired node must ignore it.
    ctx.addModuleDeferred.resolve();
    await settle();

    assert.equal(ctx.workletNodes.length, 0, 'retired node did not create an AudioWorkletNode');
    assert.equal(ctx.connectCount, connectsBefore, 'retired callback did not connect anything');
    assert.equal(timerStats.created, timersBefore, 'retired callback did not schedule a timer');
    assert.equal(timerStats.pending, 0, 'no dangling timer');
    assert.equal(node.deferredInit, false);
    assert.equal(node.bypassGain, null);
}

async function testSharedModuleLoadIndependentAlignment() {
    const ctx = new FakeAudioContext({ processorLatency: 1600 });
    const app = makeApp();
    const a = makeNode(ctx, app);
    const b = makeNode(ctx, app);
    a.fftSize = 512;
    b.fftSize = 512;

    assert.equal(ctx.addModuleCalls, 1, 'module load shared per context');
    assert.equal(ctx.workletNodes.length, 0);

    ctx.addModuleDeferred.resolve();
    await settle();

    assert.equal(ctx.workletNodes.length, 2, 'each node builds its own worklet');
    assert.equal(ctx.addModuleCalls, 1, 'still only one module load');
    for (const node of [a, b]) {
        assert.ok(node.workletNode);
        assertExactDryDelay(node, ctx, ctx.processorLatency);
        assert.ok(lastOp(node.bypassGain.gain, 'linearRamp'), 'each node fades its own bypass');
    }
    assert.notEqual(a.workletNode, b.workletNode, 'nodes do not share the AudioWorkletNode');

    a.onRemoved();
    b.onRemoved();
}

async function testGraphReloadReplacesStaleCallbacks() {
    // Full graph reload: old node removed while its load is pending, a new
    // node is created in the same context, then the load resolves.
    const ctx = new FakeAudioContext();
    const oldNode = makeNode(ctx);
    oldNode.onRemoved();

    const newNode = makeNode(ctx);
    ctx.addModuleDeferred.resolve();
    await settle();

    assert.equal(ctx.workletNodes.length, 1, 'only the current node creates a worklet');
    assert.ok(newNode.workletNode);
    assertExactDryDelay(newNode, ctx, ctx.processorLatency);
    assert.equal(oldNode.workletNode, null, 'retired node stays empty');
    assert.equal(oldNode.bypassGain, null);
    newNode.onRemoved();
}

async function testEstimateThenReportOverride() {
    // The processor's authoritative latency must replace the local estimate.
    const ctx = new FakeAudioContext({ processorLatency: 900 });
    const node = makeNode(ctx);
    assert.equal(node.latencySamples, ESTIMATE, 'starts from local estimate');
    ctx.addModuleDeferred.resolve();
    await settle();
    assert.equal(node.latencySamples, 900, 'processor value wins over estimate');
    assertExactDryDelay(node, ctx, 900);
    node.onRemoved();
}

async function testMixAndPitchBehaviorPreserved() {
    const ctx = new FakeAudioContext();
    const node = makeNode(ctx);

    node.setSemitones(12, ctx);
    assert.ok(Math.abs(node.pitchRatio - 2) < 1e-9, 'an octave is ratio 2');
    node.setSemitones(0, ctx);

    node.setMix(0.25, ctx);
    assert.equal(node.mix, 0.25);
    assert.ok(Math.abs(node.dryGain.gain.value - 0.75) < 1e-9, 'dry gain follows 1 - mix');
    assert.ok(Math.abs(node.wetGain.gain.value - 0.25) < 1e-9, 'wet gain follows mix');

    node.setSemitones(7, ctx);
    ctx.addModuleDeferred.resolve();
    await settle();
    const ratioParam = node.workletNode.parameters.get('ratio');
    assert.ok(Math.abs(ratioParam.value - node.pitchRatio) < 1e-9,
        'worklet ratio matches the semitone/cents ratio');
    node.onRemoved();
}

const tests = [
    ['ready after context with pending load', testReadyAfterContext],
    ['ready before node creation', testReadyBeforeNodeCreation],
    ['removed while load pending', testRemovedWhilePending],
    ['shared module load, independent alignment', testSharedModuleLoadIndependentAlignment],
    ['graph reload replaces stale callbacks', testGraphReloadReplacesStaleCallbacks],
    ['processor latency overrides estimate', testEstimateThenReportOverride],
    ['mix and pitch behavior preserved', testMixAndPitchBehaviorPreserved]
];

let failures = 0;
for (const [name, fn] of tests) {
    try {
        await fn();
        console.log(`PASS  ${name}`);
    } catch (err) {
        failures += 1;
        console.error(`FAIL  ${name}`);
        console.error(err && err.stack ? err.stack : err);
    }
}

if (failures > 0) {
    process.exitCode = 1;
    console.error(`${failures} test(s) failed`);
} else {
    console.log('All pitch shifter checks passed.');
}
