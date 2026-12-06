// Shared fakes + scenarios for the cancellable auto-mix transition work in
// src/player.js. The module is platform-neutral: callers inject an `assert`
// implementation, so the exact same scenarios run under Node
// (tests/transition-cancel.test.js) and in the browser
// (tests/transition-cancel.html).
//
// Everything the player needs from the platform (timers, AudioContext, Audio)
// is injected as a fake, so no real audio hardware or DOM is required.

import { AutoDjPlayer } from "../src/player.js";

// ---------------------------------------------------------------------------
// Fake timers: deterministic setTimeout/setInterval driven by tick(ms).
// ---------------------------------------------------------------------------

export class FakeTimers {
  constructor() {
    this.now = 0;
    this.nextId = 1;
    this.tasks = new Map(); // id -> { at, period, fn, kind }
  }

  setTimeout(fn, delay = 0) {
    const id = this.nextId++;
    this.tasks.set(id, { at: this.now + Math.max(0, delay), period: 0, fn, kind: "timeout" });
    return id;
  }

  setInterval(fn, period = 0) {
    const id = this.nextId++;
    this.tasks.set(id, { at: this.now + Math.max(0, period), period, fn, kind: "interval" });
    return id;
  }

  clearTimeout(id) {
    if (id != null) this.tasks.delete(id);
  }

  clearInterval(id) {
    if (id != null) this.tasks.delete(id);
  }

  // Advance the virtual clock, firing due tasks. Intervals reschedule
  // themselves; a guard keeps a zero-period interval from looping forever.
  tick(ms) {
    const target = this.now + ms;
    let guard = 0;
    while (guard++ < 100000) {
      const due = [...this.tasks.entries()]
        .filter(([, t]) => t.at <= target)
        .sort((a, b) => a[1].at - b[1].at);
      if (!due.length) break;
      const [id, task] = due[0];
      this.now = task.at;
      if (task.kind === "interval" && this.tasks.has(id)) {
        task.at = this.now + Math.max(1, task.period);
      } else {
        this.tasks.delete(id);
      }
      task.fn();
    }
    this.now = target;
  }

  get activeCount() {
    return this.tasks.size;
  }

  count(kind) {
    let n = 0;
    for (const t of this.tasks.values()) if (t.kind === kind) n += 1;
    return n;
  }
}

// ---------------------------------------------------------------------------
// Fake Web Audio nodes.
// ---------------------------------------------------------------------------

export class FakeAudioParam {
  constructor(value = 0) {
    this.value = value;
    this.defaultValue = value;
    this.cancels = 0;
    this.events = [];
  }

  cancelScheduledValues() {
    this.cancels += 1;
    this.events = [];
  }

  setValueAtTime(v) {
    this.events.push(["setValueAtTime", v]);
    this.value = v;
  }

  linearRampToValueAtTime(v) {
    this.events.push(["linearRampToValueAtTime", v]);
  }

  setValueCurveAtTime(curve, _start, duration) {
    this.events.push(["setValueCurveAtTime", curve.length, duration]);
  }

  setTargetAtTime(v) {
    this.events.push(["setTargetAtTime", v]);
  }

  exponentialRampToValueAtTime(v) {
    this.events.push(["exponentialRampToValueAtTime", v]);
  }
}

class FakeNode {
  constructor(ctx) {
    this.ctx = ctx;
    this.connections = [];
  }

  connect(node) {
    this.connections.push(node);
    return node;
  }

  disconnect() {
    this.connections = [];
  }
}

class FakeGain extends FakeNode {
  constructor(ctx, initial = 1) {
    super(ctx);
    this.gain = new FakeAudioParam(initial);
  }
}

class FakeBiquad extends FakeNode {
  constructor(ctx, type) {
    super(ctx);
    this.type = type;
    this.frequency = new FakeAudioParam(0);
    this.Q = new FakeAudioParam(1);
    this.gain = new FakeAudioParam(0);
  }
}

class FakeAnalyser extends FakeNode {
  constructor(ctx) {
    super(ctx);
    this.fftSize = 512;
    this.frequencyBinCount = 256;
  }

  getByteFrequencyData(arr) {
    arr.fill(0);
  }
}

class FakeDynamicsCompressor extends FakeNode {
  constructor(ctx) {
    super(ctx);
    this.threshold = new FakeAudioParam(0);
    this.knee = new FakeAudioParam(0);
    this.ratio = new FakeAudioParam(0);
    this.attack = new FakeAudioParam(0);
    this.release = new FakeAudioParam(0);
  }
}

// ---------------------------------------------------------------------------
// Fake HTMLMediaElement. `holdPlay` keeps play()'s promise pending until
// releasePlay() is called, so tests can simulate an async start that resolves
// after a cancellation.
// ---------------------------------------------------------------------------

export class FakeAudio {
  constructor() {
    this.src = "";
    this.preload = "";
    this.crossOrigin = null;
    this.preservesPitch = true;
    this.playbackRate = 1;
    this.currentTime = 0;
    this.duration = 300;
    this.paused = true;
    this.error = null;
    this.holdPlay = false;
    this.playCalls = 0;
    this.pauseCalls = 0;
    this.listeners = {};
    this._release = null;
  }

  addEventListener(type, fn) {
    (this.listeners[type] ??= []).push(fn);
  }

  play() {
    this.playCalls += 1;
    if (this.holdPlay) {
      // Mirrors a real media element: paused stays true until playback starts,
      // i.e. until the play() promise resolves.
      return new Promise((resolve) => {
        this._release = () => {
          this.paused = false;
          this._release = null;
          resolve();
        };
      });
    }
    this.paused = false;
    return Promise.resolve();
  }

  releasePlay() {
    this._release?.();
  }

  pause() {
    this.pauseCalls += 1;
    this.paused = true;
  }
}

export class FakeAudioContext {
  constructor() {
    this.state = "running";
    this.currentTime = 0;
    this.destination = new FakeNode(this);
  }

  async resume() {
    this.state = "running";
  }

  createGain() {
    return new FakeGain(this);
  }

  createBiquadFilter() {
    return new FakeBiquad(this, "peaking");
  }

  createAnalyser() {
    return new FakeAnalyser(this);
  }

  createDynamicsCompressor() {
    return new FakeDynamicsCompressor(this);
  }

  createMediaElementSource(audio) {
    return new FakeNode(this);
  }
}

// ---------------------------------------------------------------------------
// Test fixtures.
// ---------------------------------------------------------------------------

export function makeTrack(id, bpm = 120) {
  return {
    id,
    name: `Track ${id}`,
    url: `media/${id}.mp3`,
    analysis: {
      bpm,
      duration: 300,
      cueIn: 0,
      cueOut: 280,
      loudnessLufs: -14,
      gain: 1,
      bandEnergy: { low: 0.8, mid: 0.2, high: 0.1 }
    }
  };
}

export function flushMicrotasks() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

// Build a player wired to fresh fakes. The playlist is a queue: peek reads the
// head, commitId pops it.
export function makeHarness({ heldDeckIndex = -1 } = {}) {
  const timers = new FakeTimers();
  const audioElements = [];
  const audioFactory = () => {
    const el = new FakeAudio();
    el.holdPlay = audioElements.length === heldDeckIndex;
    audioElements.push(el);
    return el;
  };

  const player = new AutoDjPlayer({
    timers,
    AudioContextCtor: FakeAudioContext,
    audioFactory,
    onLog: () => {},
    onNowPlaying: () => {},
    onMeter: () => {},
    onProgress: () => {}
  });

  const playlist = [makeTrack("t2"), makeTrack("t3"), makeTrack("t4")];
  const committed = [];
  const getNextTrack = (_current, opts = {}) => {
    if (opts.commitId != null) {
      const idx = playlist.findIndex((t) => t.id === opts.commitId);
      if (idx >= 0) {
        committed.push(playlist.splice(idx, 1)[0]);
      }
      return null;
    }
    return playlist[0] ?? null;
  };

  return {
    player,
    timers,
    audioElements,
    playlist,
    committed,
    getNextTrack,
    deckA: () => player.decks[0],
    deckB: () => player.decks[1]
  };
}

// Start playback on deck A with track t1 and settle the async start.
export async function started(harness) {
  const { player, getNextTrack } = harness;
  player.autoCrossfade = false; // deterministic 2s transition (user crossfade cap)
  await player.start(makeTrack("t1"), getNextTrack, 2);
  await flushMicrotasks();
  return harness;
}

// ---------------------------------------------------------------------------
// Scenarios. Each takes an assert implementation (node:assert or a browser
// shim exposing equal / deepEqual / ok).
// ---------------------------------------------------------------------------

export function createScenarios(assert) {
  function assertEqZero(deck, label) {
    for (const band of ["low", "mid", "high"]) {
      assert.equal(deck.eq[band].gain.value, 0, `${label} EQ ${band} must be 0`);
    }
  }

  async function testNormalTransitionCompletes() {
    const h = await started(makeHarness());
    const { player, timers } = h;

    await player.transitionNow();
    await flushMicrotasks();

    assert.equal(player.isTransitioning, true);
    assert.equal(timers.count("timeout"), 1, "transition timer scheduled");
    const deckA = player.decks[0];
    const deckB = player.decks[1];
    assert.equal(deckA.gain.gain.events[0]?.[0], "setValueCurveAtTime");
    assert.equal(deckB.gain.gain.events[0]?.[0], "setValueCurveAtTime");

    timers.tick(2001); // fire the finalize timeout
    await flushMicrotasks();

    // Normal completion preserves the swap behaviour.
    assert.equal(player.isTransitioning, false);
    assert.equal(player.manualTransition, false);
    assert.equal(player.manualLoading, false);
    assert.equal(player.manualNext, null);
    assert.equal(player.activeDeckIndex, 1);
    assert.equal(player.currentTrack?.id, "t2");
    assert.equal(player.transitionTimer, null);

    // Outgoing deck A is parked silent with EQ flat; incoming deck B is open.
    assert.equal(deckA.audio.paused, true);
    assert.equal(deckA.gain.gain.value, 0);
    assertEqZero(deckA, "parked A");
    assert.equal(deckB.gain.gain.value, 1);
    assert.equal(deckB.audio.paused, false);

    // Rates matched (both 120 bpm) so no resync glide and no timeout remain.
    assert.equal(timers.count("timeout"), 0);

    // finalizeTransition is idempotent: replaying the old finalize changes nothing.
    player.finalizeTransition(0, 1, makeTrack("stale"));
    assert.equal(player.activeDeckIndex, 1);
    assert.equal(player.currentTrack?.id, "t2");
    assert.equal(deckA.gain.gain.value, 0);
  }

  async function testStopDuringTransition() {
    const h = await started(makeHarness());
    const { player, timers } = h;

    await player.transitionNow();
    await flushMicrotasks();
    assert.equal(player.isTransitioning, true);

    // Leave an EQ band visibly off-zero so we can prove the reset happens.
    player.decks[1].eq.low.gain.value = -26;

    player.stop();

    const [deckA, deckB] = player.decks;
    // No residual timers of any kind (monitor interval is stopped too).
    assert.equal(timers.activeCount, 0, "stop leaves no timers behind");
    assert.equal(player.monitorTimer, null);
    assert.equal(player.transitionTimer, null);
    assert.equal(player.nudgeTimer, null);
    assert.equal(deckA.glideTimer, null);
    assert.equal(deckB.glideTimer, null);

    // Consistent state fields.
    assert.equal(player.isTransitioning, false);
    assert.equal(player.manualTransition, false);
    assert.equal(player.manualLoading, false);
    assert.equal(player.manualNext, null);
    assert.equal(player.currentTrack, null);

    // Both decks paused, gains at safe values, EQ flat.
    for (const [i, deck] of [["A", deckA], ["B", deckB]]) {
      assert.equal(deck.audio.paused, true, `deck ${i} paused`);
      assert.equal(deck.audio.playbackRate, 1);
      assert.equal(deck.rate, 1);
      assert.equal(deck.gain.gain.value, 0, `deck ${i} gain muted`);
      assert.ok(deck.gain.gain.cancels > 0, `deck ${i} gain automation cancelled`);
      assertEqZero(deck, `deck ${i}`);
    }

    // The old finalize must never fire afterwards.
    timers.tick(5000);
    await flushMicrotasks();
    assert.equal(player.currentTrack, null);
    assert.equal(player.activeDeckIndex, 0);
    assert.equal(timers.activeCount, 0);

    // Explicit stale finalize is a no-op.
    player.finalizeTransition(0, 1, makeTrack("stale"));
    assert.equal(player.currentTrack, null);
    assert.equal(player.activeDeckIndex, 0);
  }

  async function testManualTakeoverDuringTransition() {
    const h = await started(makeHarness());
    const { player, timers } = h;

    await player.transitionNow();
    await flushMicrotasks();
    assert.equal(player.isTransitioning, true);
    assert.equal(player.manualTransition, false);

    const [deckA, deckB] = player.decks;
    // Simulate an outgoing rate glide and a nudge timer to prove both are cleaned.
    player.glideRate(deckA, 0.98, 4);
    player.nudge(0.01);
    assert.ok(deckA.glideTimer != null);
    assert.ok(player.nudgeTimer != null);

    // First crossfade message registers the resting fader position.
    player.setManualCrossfade(0.5);
    // Second message moves enough to trigger the takeover.
    player.setManualCrossfade(0.6);

    assert.equal(player.isTransitioning, true, "mix continues as a manual one");
    assert.equal(player.manualTransition, true);
    assert.equal(player.manualLoading, false);
    assert.equal(player.manualNext?.id, "t2", "incoming track retained for manual finalize");
    assert.equal(player.transitionTimer, null, "auto finalize timer removed");
    assert.equal(deckA.glideTimer, null, "outgoing glide cleared");
    assert.equal(deckB.glideTimer, null);
    assert.equal(player.nudgeTimer, null, "nudge timer cleared");

    // Scheduled automation was cancelled on both decks; EQ is back at zero.
    for (const deck of [deckA, deckB]) {
      assert.ok(deck.gain.gain.cancels > 0);
      assertEqZero(deck, "post-takeover");
    }

    // Gains are now driven directly by the fader (no curves left).
    assert.equal(deckA.gain.gain.events.length, 0);
    assert.equal(deckB.gain.gain.events.length, 0);
    assert.ok(deckA.gain.gain.value >= 0 && deckA.gain.gain.value <= 1);
    assert.ok(deckB.gain.gain.value >= 0 && deckB.gain.gain.value <= 1);
    // The incoming deck is kept loaded (manual riding needs it).
    assert.equal(deckB.audio.paused, false);

    // Advancing the clock must not auto-finalize the cancelled transition.
    timers.tick(10000);
    await flushMicrotasks();
    assert.equal(player.activeDeckIndex, 0);
    assert.equal(player.currentTrack?.id, "t1");

    // The user pushes the fader fully across -> manual finalize swaps decks.
    player.setManualCrossfade(1);
    assert.equal(player.activeDeckIndex, 1);
    assert.equal(player.currentTrack?.id, "t2");
    assert.equal(player.isTransitioning, false);
    assert.equal(player.manualTransition, false);
    assert.equal(player.manualNext, null);
    assert.equal(deckA.audio.paused, true);
    assert.equal(deckA.gain.gain.value, 0);
    assert.equal(deckB.gain.gain.value, 1);

    // Replaying the manual finalize is idempotent.
    player.finalizeTransition(0, 1, makeTrack("stale"));
    assert.equal(player.activeDeckIndex, 1);
    assert.equal(player.currentTrack?.id, "t2");
  }

  async function testAsyncStartArrivesLateAfterStop() {
    // Deck B (index 1) holds its play() promise until the test releases it.
    const h = makeHarness({ heldDeckIndex: 1 });
    await started(h);
    const { player, timers } = h;

    const mixPromise = player.transitionNow();
    await flushMicrotasks(); // now suspended inside playOnDeck's awaited play()
    assert.equal(player.isTransitioning, true);
    const deckB = player.decks[1];
    assert.equal(deckB.audio.holdPlay, true);
    assert.equal(deckB.audio.playCalls, 1);

    // stop() lands while the incoming deck has not finished starting.
    player.stop();
    assert.equal(player.currentTrack, null);
    assert.equal(player.isTransitioning, false);
    assert.equal(player.manualNext, null);
    assert.equal(player.transitionTimer, null);
    assert.equal(timers.activeCount, 0);
    for (const [label, deck] of [["A", player.decks[0]], ["B", player.decks[1]]]) {
      // Deck B's play() promise is still pending so, like a real media element,
      // it has not left the paused state yet.
      assert.equal(deck.audio.paused, true, `${label} paused`);
      assert.equal(deck.gain.gain.value, 0, `${label} muted`);
      assertEqZero(deck, `post-stop ${label}`);
    }

    // Now the late play() resolves.
    deckB.audio.releasePlay();
    await mixPromise;
    await flushMicrotasks();

    // The abandoned continuation must not resurrect anything.
    assert.equal(player.currentTrack, null, "old track must not become currentTrack");
    assert.equal(player.activeDeckIndex, 0);
    assert.equal(player.isTransitioning, false);
    assert.equal(player.manualTransition, false);
    assert.equal(player.manualLoading, false);
    assert.equal(player.manualNext, null);
    assert.equal(player.transitionTimer, null);
    assert.equal(timers.activeCount, 0, "no timer installed by the late continuation");
    // No commit happened for the abandoned mix.
    assert.deepEqual(h.committed, []);
    assert.equal(player.decks[0].gain.gain.value, 0, "both decks muted after stop");
    assert.equal(deckB.gain.gain.value, 0);
    assertEqZero(deckB, "late B");

    // A stale finalize still cannot change anything.
    player.finalizeTransition(0, 1, makeTrack("stale"));
    assert.equal(player.currentTrack, null);
    assert.equal(player.activeDeckIndex, 0);
  }

  async function testAsyncStartArrivesLateAfterTakeover() {
    // Bonus path: a *fresh manual* transition whose async start is still pending
    // gets cancelled by stop() before play() resolves.
    const h = makeHarness({ heldDeckIndex: 1 });
    await started(h);
    const { player, timers } = h;

    player.setManualCrossfade(0.5); // resting position
    player.setManualCrossfade(0.6); // kicks off beginManualTransition
    await flushMicrotasks();
    assert.equal(player.manualLoading, true);
    assert.equal(player.isTransitioning, true);
    const deckB = player.decks[1];

    player.stop();
    assert.equal(timers.activeCount, 0);
    assert.equal(player.isTransitioning, false);
    assert.equal(player.decks[0].gain.gain.value, 0);

    deckB.audio.releasePlay();
    await flushMicrotasks();

    assert.equal(player.currentTrack, null);
    assert.equal(player.isTransitioning, false);
    assert.equal(player.manualLoading, false);
    assert.equal(player.manualTransition, false);
    assert.equal(timers.activeCount, 0);
    assert.deepEqual(h.committed, []);
  }

  async function testSkipCancelsInFlightTransition() {
    const h = await started(makeHarness());
    const { player, timers } = h;

    await player.transitionNow();
    await flushMicrotasks();
    assert.equal(player.isTransitioning, true);
    assert.equal(player.manualNext?.id, "t2");

    // skip() cancels the running mix atomically (no finalize, no deck swap) and
    // starts a replacement mix into the new queue head (t3).
    await player.skip();
    await flushMicrotasks();

    // A fresh auto transition is now running; old timers were not duplicated.
    assert.equal(player.isTransitioning, true);
    assert.equal(timers.count("timeout"), 1);
    assert.equal(player.manualTransition, false);
    assert.equal(player.manualNext?.id, "t3");
    // The cancelled mix never finalized, so t1 is still the current track even
    // though the first mix had already asked the queue to reserve t2.
    assert.equal(player.currentTrack?.id, "t1");
    assert.equal(player.activeDeckIndex, 0);

    timers.tick(2001);
    await flushMicrotasks();
    assert.equal(player.activeDeckIndex, 1);
    assert.equal(player.currentTrack?.id, "t3");
    assert.deepEqual(h.committed.map((t) => t.id), ["t2", "t3"]);
    // No transition/glide/nudge timers survive; only the playback monitor
    // interval keeps running, which is normal while music plays.
    assert.equal(timers.count("timeout"), 0);
    assert.equal(player.transitionTimer, null);
    assert.equal(player.nudgeTimer, null);
    for (const deck of player.decks) assert.equal(deck.glideTimer, null);
    assert.ok(player.monitorTimer != null);
  }

  async function testCancelledThenNewManualTransitionTokenDistinct() {
    // Regression guard: a manual transition starting right after a cancellation
    // must claim a distinct token, so the old awaited start cannot masquerade
    // as the new one when it resolves late.
    const h = makeHarness({ heldDeckIndex: 1 });
    await started(h);
    const { player, timers } = h;

    // First manual mix: deck B's play() stays pending.
    player.setManualCrossfade(0.5);
    player.setManualCrossfade(0.6);
    await flushMicrotasks();
    const firstToken = player.transitionToken;
    assert.equal(player.manualLoading, true);
    const pendingDeckB = player.decks[1];

    // stop() cancels (bumps the token) while the first play() is still pending.
    player.stop();
    assert.ok(player.transitionToken > firstToken);

    // The late resolution of the dead transition must not flip any state.
    pendingDeckB.audio.releasePlay();
    pendingDeckB.audio.holdPlay = false; // future play() calls resolve immediately
    await flushMicrotasks();
    assert.equal(player.currentTrack, null);
    assert.equal(player.isTransitioning, false);
    assert.equal(timers.activeCount, 0);

    // Restart and start a fresh manual mix: it must claim its own new token and
    // reach the manual-riding state cleanly.
    player.autoCrossfade = false;
    await player.start(makeTrack("t1"), h.getNextTrack, 2);
    await flushMicrotasks();
    const tokenBefore = player.transitionToken;
    player.setManualCrossfade(0.5);
    player.setManualCrossfade(0.6);
    await flushMicrotasks();
    assert.ok(player.transitionToken > tokenBefore, "fresh manual mix claims a new token");
    assert.equal(player.manualTransition, true);
    assert.equal(player.manualNext?.id, "t2");
    player.setManualCrossfade(1);
    assert.equal(player.activeDeckIndex, 1);
    assert.equal(player.currentTrack?.id, "t2");
    player.stop();
  }

  return [
    ["normal transition completes and finalize is idempotent", testNormalTransitionCompletes],
    ["stop() during transition leaves no residue", testStopDuringTransition],
    ["manual takeover cancels the auto transition as a unit", testManualTakeoverDuringTransition],
    ["async start resolving late after stop() is abandoned", testAsyncStartArrivesLateAfterStop],
    ["async start resolving late after takeover/stop is abandoned", testAsyncStartArrivesLateAfterTakeover],
    ["skip() cancels an in-flight transition before restarting", testSkipCancelsInFlightTransition],
    ["new manual transition after cancel claims a distinct token", testCancelledThenNewManualTransitionTokenDistinct]
  ];
}
