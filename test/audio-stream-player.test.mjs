import { test } from 'node:test';
import { assert, flush, makeWavBytes, rampSamples } from './helpers/utils.mjs';
import { installBrowserGlobals, FakeAudioContext } from './helpers/browser-fakes.mjs';
import { AudioStreamPlayer } from '../src/js/modules/audio-stream-player.mjs';

const URL = 'https://example.test/audio.wav';
const wav = makeWavBytes({ samples: rampSamples(400) });

let restore;
const contexts = [];
test.before(() => {
  const chunks = [];
  for (let i = 0; i < wav.length; i += 60) chunks.push(wav.slice(i, i + 60));
  restore = installBrowserGlobals({
    fetchHandler: () => ({ chunks: chunks.map(c => c.slice()) }),
  });

  // remember every context the player creates
  const Original = FakeAudioContext;
  globalThis.AudioContext = class extends Original {
    constructor(opts) { super(opts); contexts.push(this); }
  };
});
test.after(() => restore());

function makePlayer() {
  const states = [];
  const player = new AudioStreamPlayer(URL, 64, 'PCM');
  player.onUpdateState = state => states.push(state);
  return { player, states };
}

const allSources = ctx => ctx._sources;

test('normal playback: download decodes through to scheduled, connected, started sources', async () => {
  const { player, states } = makePlayer();
  player.start();
  await flush(30);

  const ctx = contexts.at(-1);
  const sources = allSources(ctx);
  assert.ok(sources.length > 0, 'decoded audio gets scheduled');
  assert.ok(sources.every(s => s.connectedTo === ctx.destination), 'every source is connected');
  assert.ok(sources.every(s => s.startedAt !== null), 'every source is started');
  assert.ok(states.some(s => s.playState === 'playing'), 'playing state is reported');
  assert.ok(states.some(s => s.abCreated > 0), 'buffer-created stats are reported');

  await player.close();
  assert.equal(ctx.closed, true, 'close() closes the AudioContext');
  assert.ok(sources.every(s => s.stopped || s.connectedTo === null), 'sources stopped/disconnected');
});

test('stop then late messages: worker replies and node onended after close never update state or schedule audio', async () => {
  const { player, states } = makePlayer();
  player.start();
  await flush(30);

  const ctx = contexts.at(-1);
  const worker = player._worker;
  const statesAtClose = states.length;
  const sourcesAtClose = allSources(ctx).length;

  await player.close();
  assert.equal(player._sessionId, null, 'closed player has no active session');
  assert.equal(player._reader, null);

  // late decode result from the old session (the exact "stop then sound pops in" race)
  const stale = {
    channelData: [new Float32Array(10)],
    length: 10,
    numberOfChannels: 1,
    sampleRate: 8000,
  };
  worker.deliver(stale, 1);
  worker.deliver(stale, 999);

  // a source that was scheduled pre-close ending afterwards
  allSources(ctx).forEach(s => s.simulateEnded());

  // late download progress / suspend-style promise callbacks
  player._downloadProgress({ bytes: null, totalRead: 999, totalBytes: 999, done: false });

  await flush(10);

  assert.equal(states.length, statesAtClose, 'no state callback fires after close');
  assert.equal(allSources(ctx).length, sourcesAtClose, 'no new source is scheduled after close');
  assert.throws(() => ctx.createBufferSource(), /closed/, 'context rejects new sources after close');
});

test('fast restart: each start gets a fresh session id and old-session audio cannot enter the new schedule', async () => {
  const { player, states } = makePlayer();

  player.start();
  await flush(15);
  const firstSession = player._sessionId;
  const firstCtx = contexts.at(-1);
  const firstReader = player._reader;
  assert.ok(firstSession, 'a session id is assigned on start');

  // immediate restart without an explicit close in between
  player.start();
  await flush(30);
  const secondSession = player._sessionId;
  const secondCtx = contexts.at(-1);

  assert.notEqual(secondSession, firstSession, 'restart creates a brand-new session id');
  assert.notEqual(secondCtx, firstCtx, 'restart creates a brand-new AudioContext');
  assert.notEqual(player._reader, firstReader, 'restart creates a brand-new stream reader');
  assert.equal(firstReader.onBufferFull, null, 'the old reader was aborted and its callbacks detached');
  assert.equal(firstCtx.closed, true, 'previous context is closed on restart');
  assert.equal(secondCtx.closed, false);

  // stale worker message from session 1 must not schedule on session 2's context
  const secondCtxSources = allSources(secondCtx).length;
  player._worker.deliver({
    channelData: [new Float32Array(10)],
    length: 10,
    numberOfChannels: 1,
    sampleRate: 8000,
  }, firstSession);
  await flush(10);
  assert.equal(allSources(secondCtx).length, secondCtxSources, 'old-session decode is dropped, not scheduled');

  // new session's own decode results schedule normally on the new context
  assert.ok(allSources(secondCtx).length > 0, 'new session plays its own audio');
  assert.ok(states.some(s => s.playState === 'playing'));

  await player.close();
  assert.equal(player._sessionId, null);
  assert.equal(secondCtx.closed, true);
});

test('close() is idempotent and safe before start()', async () => {
  const { player, states } = makePlayer();
  await player.close(); // never started
  await player.close();
  assert.equal(player._sessionId, null);
  assert.equal(states.length, 0);
});

test('close(): state updates from promises resolving after close are suppressed', async () => {
  const { player, states } = makePlayer();
  player.start();
  await flush(10);
  await player.close();
  const countAfterClose = states.length;

  // these emulate resume()/pause().then(...) and worker onerror resolving
  // after the session was torn down
  player._updateState({ playState: 'playing' });
  player._updateState({ error: 'late worker error' });
  assert.equal(states.length, countAfterClose, 'no onUpdateState after close');

  // pause/resume on a closed player are no-ops rather than throwing
  assert.doesNotThrow(() => player.pause());
  assert.doesNotThrow(() => player.resume());
});
