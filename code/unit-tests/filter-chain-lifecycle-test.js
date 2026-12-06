// Microtonal Fabric
//
// Regression tests for the Sound Builder filter chain lifecycle and the
// filter-table <-> model round trip.
//
// Run with plain Node (no dependencies):
//     node code/unit-tests/filter-chain-lifecycle-test.js
// or with the built-in test runner:
//     node --test code/unit-tests/filter-chain-lifecycle-test.js
//
// The tests load the REAL repository sources (code/sound/chain-node.js and
// code/SoundBuilder/ui/filter.js plus their dependencies) in a VM sandbox with
// a small connection-tracking WebAudio mock and a minimal DOM shim, so they
// verify the actual shipped classes rather than a re-implementation.

"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const CODE_ROOT = path.resolve(__dirname, "..");

// ---------------------------------------------------------------------------
// Connection-tracking WebAudio mock
// ---------------------------------------------------------------------------

let mockNodeId = 1;

class MockAudioParam {
    constructor(value) { this.value = value; }
    cancelScheduledValues() { return this; }
    setValueAtTime() { return this; }
    setTargetAtTime() { return this; }
    linearRampToValueAtTime() { return this; }
    exponentialRampToValueAtTime() { return this; }
}

class MockAudioNode {
    constructor(context, kind, options = {}) {
        this.id = mockNodeId++;
        this.context = context;
        this.kind = kind;
        this._out = new Set();
        this._in = new Set();
        this.gain = new MockAudioParam(options.gain ?? 1);
        this.frequency = new MockAudioParam(options.frequency ?? 440);
        this.Q = new MockAudioParam(options.Q ?? 1);
        this.detune = new MockAudioParam(0);
        this.type = options.type ?? null;
        if (context && context._nodes) context._nodes.add(this);
    }
    connect(destination) {
        if (!destination) throw new Error("connect() without destination");
        this._out.add(destination);
        if (destination instanceof MockAudioNode) destination._in.add(this);
        return destination;
    }
    disconnect(destination) {
        if (destination === undefined || destination === null) {
            for (const d of [...this._out]) {
                this._out.delete(d);
                if (d instanceof MockAudioNode) d._in.delete(this);
            }
        } else if (this._out.has(destination)) {
            this._out.delete(destination);
            if (destination instanceof MockAudioNode) destination._in.delete(this);
        }
    }
    start() {}
    stop() {}
    setPeriodicWave() {}
}

class MockAudioContext {
    constructor() {
        this.sampleRate = 44100;
        this.currentTime = 0;
        this.state = "running";
        this._nodes = new Set();
        this.destination = new MockAudioNode(this, "Destination");
        this._nodes.add(this.destination);
    }
}

function loadChainNode() {
    const source = fs.readFileSync(path.join(CODE_ROOT, "sound", "chain-node.js"), "utf8");
    const sandbox = {};
    const context = vm.createContext(sandbox);
    vm.runInContext(`${source}\n;globalThis.__ChainNode = ChainNode;`, context, { filename: "chain-node.js" });
    return sandbox.__ChainNode;
}

function makeRig(ChainNode) {
    const ctx = new MockAudioContext();
    const upstream = new MockAudioNode(ctx, "GainNode");
    const target = ctx.destination;
    const chain = new ChainNode(upstream, target);
    const created = [];
    let active = [];

    function applyFilterJson(filterData) {
        const nodes = [];
        for (const spec of filterData) {
            if (!spec.present) continue;
            const node = new MockAudioNode(ctx, "BiquadFilterNode", {
                frequency: spec.frequency, Q: spec.Q ?? 1, gain: spec.gain ?? 1,
            });
            node.type = spec.type;
            created.push({ node, spec });
            nodes.push(node);
        }
        chain.populate(nodes);
        active = nodes;
        return nodes;
    }
    const edgeKeys = () => {
        const keys = new Set();
        for (const n of ctx._nodes)
            for (const d of n._out)
                if (d instanceof MockAudioNode) keys.add(`${n.id}->${d.id}`);
        return keys;
    };
    const assertChain = (nodes) => {
        const edges = edgeKeys();
        const expected = new Set();
        if (nodes.length === 0) {
            expected.add(`${upstream.id}->${target.id}`);
        } else {
            expected.add(`${upstream.id}->${nodes[0].id}`);
            for (let i = 0; i < nodes.length - 1; i++)
                expected.add(`${nodes[i].id}->${nodes[i + 1].id}`);
            expected.add(`${nodes[nodes.length - 1].id}->${target.id}`);
        }
        assert.deepEqual([...edges].sort(), [...expected].sort(), "chain edge topology");
    };
    const assertBypass = () => {
        assert.ok(edgeKeys().has(`${upstream.id}->${target.id}`), "bypass edge upstream->target");
        for (const n of created.map(c => c.node)) {
            assert.equal(n._out.has(target), false, "no filter -> target edge while bypassed");
        }
    };
    const assertNoStale = () => {
        const activeSet = new Set(active);
        for (const { node } of created) {
            if (activeSet.has(node)) continue;
            assert.equal(node._out.size, 0, "replaced node has no outgoing edges");
            assert.equal(node._in.size, 0, "replaced node has no incoming edges");
        }
    };
    return { ctx, upstream, target, chain, applyFilterJson, edgeKeys, assertChain, assertBypass, assertNoStale, created, active: () => active };
}

const JSON_A = [
    { present: true, index: 0, type: "lowpass", frequency: 350, Q: 1 },
    { present: true, index: 2, type: "bandpass", frequency: 1200, Q: 4 },
    { present: true, index: 5, type: "peaking", frequency: 2500, Q: 2, gain: 1.5 },
];
const JSON_B = [
    { present: false, index: 0, type: "lowpass", frequency: 350, Q: 1 },
    { present: true, index: 1, type: "highpass", frequency: 800, Q: 0.7 },
    { present: false, index: 2, type: "bandpass", frequency: 1200, Q: 4 },
    { present: true, index: 6, type: "notch", frequency: 3000, Q: 12 },
];
const JSON_EMPTY = JSON_A.map(f => ({ ...f, present: false }));

// ---------------------------------------------------------------------------
// ChainNode lifecycle tests
// ---------------------------------------------------------------------------

test("rebuild applies new ordered chain and releases replaced nodes", () => {
    const ChainNode = loadChainNode();
    const rig = makeRig(ChainNode);
    const a = rig.applyFilterJson(JSON_A);
    rig.assertChain(a);
    assert.equal(rig.chain.nodeCount, 3);

    const b = rig.applyFilterJson(JSON_B);
    rig.assertChain(b);
    rig.assertNoStale();
    assert.equal(rig.chain.nodeCount, 2);
    for (const old of a) assert.equal(rig.edgeKeys().has(`${rig.upstream.id}->${old.id}`), false);
});

test("bypass routes upstream directly to target and retains configured nodes", () => {
    const ChainNode = loadChainNode();
    const rig = makeRig(ChainNode);
    const b = rig.applyFilterJson(JSON_B);
    rig.chain.isEnabled = false;
    assert.equal(rig.chain.isEnabled, false);
    rig.assertBypass();
    // Same node objects retained, internal order intact.
    assert.equal(rig.chain.nodeCount, 2);
    assert.ok(b[0]._out.has(b[1]));
});

test("reenable restores the same nodes and order without duplicate edges", () => {
    const ChainNode = loadChainNode();
    const rig = makeRig(ChainNode);
    const b = rig.applyFilterJson(JSON_B);
    rig.chain.isEnabled = false;
    rig.chain.isEnabled = true;
    assert.equal(rig.chain.isEnabled, true);
    rig.assertChain(b);
    // Each chain node has exactly the expected single outgoing edge.
    assert.equal(b[0]._out.size, 1);
    assert.equal(b[1]._out.size, 1);
    assert.ok(b[1]._out.has(rig.target));
    assert.equal(rig.target._in.size, 1);
});

test("apply while bypassed keeps the direct path; later enable wires new chain", () => {
    const ChainNode = loadChainNode();
    const rig = makeRig(ChainNode);
    rig.applyFilterJson(JSON_B);
    rig.chain.isEnabled = false;
    const a = rig.applyFilterJson(JSON_A); // rebuild while switch is off
    rig.assertBypass();
    assert.equal(rig.chain.nodeCount, 3);
    rig.chain.isEnabled = true;
    rig.assertChain(a);
    rig.assertNoStale();
});

test("disabling an empty chain still records the bypass state", () => {
    const ChainNode = loadChainNode();
    const rig = makeRig(ChainNode);
    rig.applyFilterJson(JSON_EMPTY);
    rig.assertChain([]);
    rig.chain.isEnabled = false;
    assert.equal(rig.chain.isEnabled, false, "flag must update even with no filters");
    const b = rig.applyFilterJson(JSON_B); // apply while the switch reads off
    assert.equal(rig.chain.isEnabled, false);
    rig.assertBypass();
    assert.equal(rig.chain.nodeCount, 2);
    rig.chain.isEnabled = true;
    rig.assertChain(b);
});

test("repeated apply/bypass/reenable cycles keep node and edge counts stable", () => {
    const ChainNode = loadChainNode();
    const rig = makeRig(ChainNode);
    for (let cycle = 0; cycle < 10; cycle++) {
        const data = cycle % 2 === 0 ? JSON_B : JSON_A;
        const expectedCount = data.filter(f => f.present).length;
        const nodes = rig.applyFilterJson(data);
        rig.chain.isEnabled = false;
        rig.chain.isEnabled = true;
        assert.equal(nodes.length, expectedCount);
        rig.assertChain(nodes);
        rig.assertNoStale();
        assert.equal(rig.edgeKeys().size, expectedCount + 1, `cycle ${cycle} edge count`);
    }
});

test("deactivate disconnects every filter node and both boundaries", () => {
    const ChainNode = loadChainNode();
    const rig = makeRig(ChainNode);
    rig.applyFilterJson(JSON_A);
    rig.chain.deactivate();
    for (const { node } of rig.created) {
        assert.equal(node._out.size, 0);
        assert.equal(node._in.size, 0);
    }
    assert.equal(rig.upstream._out.size, 0);
    assert.equal(rig.target._in.size, 0);
    assert.equal(rig.edgeKeys().size, 0);
    assert.equal(rig.chain.nodeCount, 0);
});

// ---------------------------------------------------------------------------
// Filter table <-> model round trip (real Filter + Slider classes, DOM shim)
// ---------------------------------------------------------------------------

class FakeClassList {
    constructor() { this.set = new Set(); }
    add(...c) { c.forEach(x => this.set.add(x)); }
    remove(...c) { c.forEach(x => this.set.delete(x)); }
    contains(c) { return this.set.has(c); }
    get length() { return this.set.size; }
}

class FakeElement {
    constructor(tag, doc) {
        this.tagName = String(tag).toUpperCase();
        this.ownerDocument = doc;
        this.children = [];
        this.dataset = {};
        this.style = new Proxy({}, { set: (t, k, v) => { t[k] = String(v); return true; }, get: (t, k) => (k in t ? t[k] : "") });
        this.classList = new FakeClassList();
        this.textContent = "";
        this.innerHTML = "";
        this.value = "";
        this.checked = false;
        this.disabled = false;
        this.min = ""; this.max = ""; this.step = "";
        this.title = ""; this.type = "";
        this.attributes = {};
    }
    get firstElementChild() { return this.children[0] || null; }
    appendChild(child) { child.parentNode = this; this.children.push(child); return child; }
    setAttribute(name, value) { this.attributes[name] = String(value); if (name === "type") this.type = String(value); }
    getAttribute(name) { return this.attributes[name] ?? null; }
}

function loadFilterWorld() {
    const document = {
        createElement: tag => new FakeElement(tag, document),
        createTextNode: text => { const n = new FakeElement("#text", document); n.textContent = String(text); return n; },
        querySelector: () => null,
        querySelectorAll: () => [],
    };
    const window = { getComputedStyle: () => ({ getPropertyValue: () => "rgb(255,255,255)" }) };
    const sandbox = {
        document, window, console,
        Math, JSON, Map, Set, Proxy, Symbol, Array, Object, String, Number, Boolean,
        Error, TypeError, parseFloat, parseInt, isFinite, Date, RegExp, Promise,
    };
    const context = vm.createContext(sandbox);
    const files = [
        path.join(CODE_ROOT, "agnostic", "enumeration.js"),
        path.join(CODE_ROOT, "sound", "definition-set.js"),
        path.join(CODE_ROOT, "ui.components", "slider.js"),
        path.join(CODE_ROOT, "SoundBuilder", "ui", "filter.js"),
    ];
    let bundle = "";
    for (const file of files) bundle += "\n" + fs.readFileSync(file, "utf8");
    bundle += "\n;globalThis.__Filter = Filter; globalThis.__soundDefinitionSet = soundDefinitionSet;";
    vm.runInContext(bundle, context, { filename: "filter-world.js" });

    const table = new FakeElement("table", document);
    const tbody = new FakeElement("tbody", document);
    table.appendChild(tbody);
    const headerRow = new FakeElement("tr", document);
    headerRow.dataset.buttonName = "Reset";
    for (const text of ["Type", "Frequency", "Log10(Q)", "Gain"]) {
        const th = new FakeElement("th", document);
        th.textContent = text;
        headerRow.appendChild(th);
    }
    tbody.appendChild(headerRow);
    return { Filter: sandbox.__Filter, soundDefinitionSet: sandbox.__soundDefinitionSet, table };
}

const ROUNDTRIP_JSON = [
    { present: true, index: 0, type: "lowpass", frequency: 420, Q: 1 },
    { present: false, index: 1, type: "highpass", frequency: 1800, Q: 0.7 },
    { present: true, index: 2, type: "bandpass", frequency: 960, Q: 6.5 },
    { present: false, index: 3, type: "lowshelf", frequency: 220, gain: 1.4 },
    { present: true, index: 4, type: "highshelf", frequency: 5200, gain: 0.6 },
    { present: true, index: 5, type: "peaking", frequency: 2400, Q: 3.2, gain: 1.8 },
    { present: false, index: 6, type: "notch", frequency: 3000, Q: 12 },
    { present: false, index: 7, type: "allpass", frequency: 700, Q: 2.2 },
];
const approx = (a, b, eps = 1e-9) => Math.abs(a - b) <= eps * Math.max(1, Math.abs(a), Math.abs(b));

test("filter table round-trips checked state, frequency, Q and gain", () => {
    const world = loadFilterWorld();
    const filter = new world.Filter(world.table);
    filter.data = ROUNDTRIP_JSON;
    const readBack = filter.data;
    assert.equal(readBack.length, 8);
    readBack.forEach((row, i) => {
        const src = ROUNDTRIP_JSON[i];
        assert.equal(row.index, i);
        assert.equal(row.type, src.type);
        assert.equal(row.present, src.present, `present row ${i}`);
        assert.equal(row.frequency, src.frequency, `frequency row ${i}`);
        if (src.Q === undefined) assert.equal(row.Q, undefined, `Q absent row ${i}`);
        else assert.ok(approx(row.Q, src.Q, 1e-12), `Q row ${i}: ${row.Q} vs ${src.Q}`);
        if (src.gain === undefined) assert.equal(row.gain, undefined, `gain absent row ${i}`);
        else assert.equal(row.gain, src.gain, `gain row ${i}`);
    });
});

test("table data written to a fresh table reads back identically (idempotent)", () => {
    const world1 = loadFilterWorld();
    const f1 = new world1.Filter(world1.table);
    f1.data = ROUNDTRIP_JSON;
    const firstRead = f1.data;

    const world2 = loadFilterWorld();
    const f2 = new world2.Filter(world2.table);
    f2.data = firstRead;
    const secondRead = f2.data;
    secondRead.forEach((row, i) => {
        const a = firstRead[i];
        assert.equal(row.present, a.present);
        assert.equal(row.frequency, a.frequency);
        if (a.Q === undefined) assert.equal(row.Q, undefined);
        else assert.ok(approx(row.Q, a.Q, 1e-12));
        if (a.gain === undefined) assert.equal(row.gain, undefined);
        else assert.equal(row.gain, a.gain);
    });
});

test("sparse JSON rows resolve by declared index instead of position", () => {
    const world = loadFilterWorld();
    const filter = new world.Filter(world.table);
    filter.data = [
        { present: true, index: 3, type: "lowshelf", frequency: 123, gain: 0.7 },
    ];
    const read = filter.data;
    assert.equal(read[3].present, true);
    assert.equal(read[3].frequency, 123);
    assert.equal(read[3].gain, 0.7);
    // Untouched rows keep the constructor default (only low-pass, index 0, checked).
    assert.equal(read[0].present, true);
    assert.equal(read[0].frequency, 350);
    assert.ok(approx(read[0].Q, 1));
    assert.equal(read[1].present, false);
});
