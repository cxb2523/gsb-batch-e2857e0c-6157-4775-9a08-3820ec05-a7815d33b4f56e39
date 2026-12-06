import { test } from 'node:test';
import { assert, makeWavBytes, rampSamples } from './helpers/utils.mjs';
import { getWorkerHarness } from './helpers/worker-harness.mjs';

async function loadWavWorker() {
  const selfShim = getWorkerHarness();
  selfShim.reset();
  await import('../src/js/worker-decoder-wav.js');
  return selfShim;
}

test('wav worker: normal playback decodes and tags output with the session id', async () => {
  const worker = await loadWavWorker();
  const wav = makeWavBytes({ samples: rampSamples(100) });

  worker.handle({ decode: wav.buffer, sessionId: 11 });
  assert.equal(worker.posted.length, 1);
  assert.equal(worker.posted[0].sessionId, 11);
  assert.equal(worker.posted[0].decoded.length, 100);
  assert.equal(worker.posted[0].decoded.numberOfChannels, 1);
});

test('wav worker: new session id resets the decoder (old RIFF state cannot leak)', async () => {
  const worker = await loadWavWorker();
  const first = makeWavBytes({ sampleRate: 8000, samples: rampSamples(50) });
  const second = makeWavBytes({ sampleRate: 16000, samples: rampSamples(50, 0, 1) });

  worker.handle({ decode: first.buffer, sessionId: 21 });
  assert.equal(worker.posted.at(-1).decoded.sampleRate, 8000);

  // A fresh stream's full WAV header must be parsed from scratch.  Before the
  // fix the worker kept readerMeta from session 21, so session 22's header
  // bytes were decoded as PCM audio and threw/garbled.
  worker.handle({ decode: second.buffer, sessionId: 22 });
  assert.equal(worker.posted.length, 2);
  assert.equal(worker.posted[1].sessionId, 22);
  assert.equal(worker.posted[1].decoded.sampleRate, 16000, 'new session parsed its own fmt chunk');
  assert.equal(worker.posted[1].decoded.length, 50);
});

test('wav worker: same session keeps streaming into one decoder', async () => {
  const worker = await loadWavWorker();
  const wav = makeWavBytes({ samples: rampSamples(60) });

  // header + first half of PCM data in one chunk
  const head = new Uint8Array(wav.buffer, 0, 44 + 40);
  worker.handle({ decode: head.slice().buffer, sessionId: 33 });
  assert.equal(worker.posted[0].decoded.length, 20);

  // remaining PCM data continues in the same decoder/session
  const tail = new Uint8Array(wav.buffer, 44 + 40);
  worker.handle({ decode: tail.slice().buffer, sessionId: 33 });
  assert.equal(worker.posted.length, 2);
  assert.equal(worker.posted[1].sessionId, 33);
  assert.equal(worker.posted[1].decoded.length, 40);
});

test('wav worker: a late message for an abandoned lower-id session is dropped', async () => {
  const worker = await loadWavWorker();
  const first = makeWavBytes({ samples: rampSamples(40) });
  const second = makeWavBytes({ samples: rampSamples(40) });

  worker.handle({ decode: first.buffer, sessionId: 61 });
  worker.handle({ decode: second.buffer, sessionId: 62 });
  const postedAtSwitch = worker.posted.length;

  // stale chunk from session 61 arriving after 62 is active: no decoder reset,
  // no posted reply
  worker.handle({ decode: new Uint8Array([0, 1, 2, 3]).buffer, sessionId: 61 });
  assert.equal(worker.posted.length, postedAtSwitch, 'stale message is never posted back');

  // current session still works and keeps its own decoder
  worker.handle({ decode: new Uint8Array([4, 5, 6, 7]).buffer, sessionId: 62 });
  assert.equal(worker.posted.length, postedAtSwitch + 1);
  assert.equal(worker.posted.at(-1).sessionId, 62);
});
