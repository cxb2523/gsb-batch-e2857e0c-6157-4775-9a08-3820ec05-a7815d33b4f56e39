import { test } from 'node:test';
import { assert, flush } from './helpers/utils.mjs';
import { DecoderSession } from '../src/js/modules/decoder-session.mjs';
import { DecodedAudioPlaybackBuffer } from '../src/js/modules/decoded-audio-playback-buffer.mjs';

/* Fake OpusStreamDecoder: records lifecycle and drives onDecode asynchronously,
 * including the "late decode" case where an old decoder finishes after the
 * session has already switched.
 */
function makeFakeDecoderFactory() {
  const decoders = [];
  const createDecoder = onDecode => {
    const decoder = {
      id: decoders.length + 1,
      ready: Promise.resolve(),
      decodeCalls: [],
      destroyed: false,
      onDecode,
      decode(bytes) {
        this.decodeCalls.push(bytes);
      },
    };
    decoders.push(decoder);
    return decoder;
  };
  return { decoders, createDecoder };
}

function makePlaybackBuffer() {
  const flushes = [];
  const buffer = new DecodedAudioPlaybackBuffer({
    onFlush: data => flushes.push(data),
  });
  return { buffer, flushes };
}

function stereo(n, fill) {
  const left = new Float32Array(n);
  const right = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    left[i] = fill;
    right[i] = fill;
  }
  return { left, right, samplesDecoded: n, sampleRate: 48000 };
}

test('decoder session: normal decode buffers samples and flushes the tail on a timer', async () => {
  const { createDecoder, decoders } = makeFakeDecoderFactory();
  const { buffer, flushes } = makePlaybackBuffer();
  const session = new DecoderSession({ playbackBuffer: buffer, createDecoder, flushDelayMs: 30 });

  session.setSession(1);
  assert.equal(session.sessionId, 1);
  assert.equal(decoders.length, 1, 'first session creates a decoder');

  await session.decode({ bytes: new Uint8Array([1, 2]), sessionId: 1 });
  decoders[0].onDecode(stereo(1000, 0.25));

  await flush(60);
  assert.ok(flushes.length >= 1, 'tail flush fires after quiet period');
  assert.equal(flushes.at(-1).left.length > 0, true);
});

test('decoder session: switching sessions creates a fresh decoder and resets the playback buffer', async () => {
  const { createDecoder, decoders } = makeFakeDecoderFactory();
  const { buffer, flushes } = makePlaybackBuffer();
  const session = new DecoderSession({ playbackBuffer: buffer, createDecoder, flushDelayMs: 30 });

  session.setSession(1);
  decoders[0].onDecode(stereo(500, 0.1));
  assert.equal(buffer._bufferPos > 0, true, 'session 1 leaves unflushed samples in the buffer');

  session.setSession(2);
  assert.equal(decoders.length, 2, 'new session gets a brand-new decoder');
  assert.equal(buffer._bufferPos, 0, 'playback buffer reset on session switch');
  assert.equal(session.sessionId, 2);

  // the old decoder reporting samples after the switch must be discarded
  decoders[0].onDecode(stereo(500, 0.9));
  assert.equal(buffer._bufferPos, 0, 'late onDecode from abandoned decoder is dropped');

  await flush(60);
  assert.equal(flushes.length, 0, 'dropped samples never flush');
});

test('decoder session: pending tail flush from an old session is invalidated on switch', async () => {
  const { createDecoder, decoders } = makeFakeDecoderFactory();
  const { buffer, flushes } = makePlaybackBuffer();
  const session = new DecoderSession({ playbackBuffer: buffer, createDecoder, flushDelayMs: 50 });

  session.setSession(1);
  decoders[0].onDecode(stereo(300, 0.4)); // arms the tail-flush timer
  session.setSession(2);                  // must cancel that timer
  await flush(80);

  assert.equal(flushes.length, 0, 'old session\'s buffered tail is not flushed into the new session');
  assert.equal(buffer._bufferPos, 0);
});

test('decoder session: bytes carrying a stale session id are never decoded', async () => {
  const { createDecoder, decoders } = makeFakeDecoderFactory();
  const { buffer } = makePlaybackBuffer();
  const session = new DecoderSession({ playbackBuffer: buffer, createDecoder, flushDelayMs: 30 });

  session.setSession(1);
  session.setSession(2);

  await session.decode({ bytes: new Uint8Array([9, 9]), sessionId: 1 });
  assert.equal(decoders[1].decodeCalls.length, 0, 'current decoder never receives old-session bytes');

  await session.decode({ bytes: new Uint8Array([3]), sessionId: 2 });
  assert.equal(decoders[1].decodeCalls.length, 1, 'current-session bytes are decoded');
});

test('decoder session: a session switch during decoder.ready drops the late decode', async () => {
  let resolveReady;
  const hanging = { ready: new Promise(r => { resolveReady = r; }), decodeCalls: [], decode(b) { this.decodeCalls.push(b); } };
  const createDecoder = () => hanging;
  const { buffer } = makePlaybackBuffer();
  const session = new DecoderSession({ playbackBuffer: buffer, createDecoder, flushDelayMs: 30 });

  session.setSession(1);
  const decodePromise = session.decode({ bytes: new Uint8Array([1]), sessionId: 1 });
  session.setSession(2);
  resolveReady();
  await decodePromise;

  assert.equal(hanging.decodeCalls.length, 0, 'decode awaited before switch must not run after it');
});

test('decoder session: negative samplesDecoded recovery frames are ignored', async () => {
  const { createDecoder, decoders } = makeFakeDecoderFactory();
  const { buffer } = makePlaybackBuffer();
  const session = new DecoderSession({ playbackBuffer: buffer, createDecoder, flushDelayMs: 30 });

  session.setSession(1);
  decoders[0].onDecode({ left: new Float32Array(10), right: new Float32Array(10), samplesDecoded: -1, sampleRate: 48000 });
  assert.equal(buffer._bufferPos, 0);
});

test('decoder session: isStale identifies lower-id messages but not same/new sessions', () => {
  const { createDecoder } = makeFakeDecoderFactory();
  const { buffer } = makePlaybackBuffer();
  const session = new DecoderSession({ playbackBuffer: buffer, createDecoder });

  assert.equal(session.isStale(1), false, 'nothing is stale before any session exists');
  session.setSession(5);
  assert.equal(session.isStale(5), false, 'the active session is not stale');
  assert.equal(session.isStale(6), false, 'a newer session is not stale');
  assert.equal(session.isStale(4), true, 'a lower-id session is stale');
});
