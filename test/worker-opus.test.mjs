import { test } from 'node:test';
import { assert, flush } from './helpers/utils.mjs';
import { getWorkerHarness } from './helpers/worker-harness.mjs';
import { createdDecoders } from './helpers/opus-stream-decoder-stub.mjs';

async function loadOpusWorker() {
  const selfShim = getWorkerHarness();
  selfShim.reset();
  await import('../src/js/worker-decoder-opus.js');
  return selfShim;
}

test('opus worker: normal playback posts decoded flushes tagged with the session id', async () => {
  const worker = await loadOpusWorker();
  await worker.handle({ decode: new Uint8Array([1, 2, 3]).buffer, sessionId: 101 });
  await flush(150); // wait for the 100ms tail flush

  assert.ok(worker.posted.length > 0, 'decoded audio is posted back');
  assert.ok(worker.posted.every(m => m.sessionId === 101), 'all flushes carry the active session id');
  assert.equal(worker.posted[0].decoded.numberOfChannels, 2);
});

test('opus worker: restart creates a fresh decoder, resets the buffer and cancels the old tail flush', async () => {
  const worker = await loadOpusWorker();
  const decodersAtStart = createdDecoders.length;

  await worker.handle({ decode: new Uint8Array([1]).buffer, sessionId: 201 });
  assert.equal(createdDecoders.length, decodersAtStart + 1, 'session 201 creates a decoder');
  const messagesFrom201 = worker.posted.length;
  // do NOT wait for the tail flush: session 201 still has a flush timer pending

  await worker.handle({ decode: new Uint8Array([2]).buffer, sessionId: 202 });
  assert.equal(createdDecoders.length, decodersAtStart + 2, 'restart creates a brand-new decoder');

  await flush(150);

  const staleAfterSwitch = worker.posted.slice(messagesFrom201).filter(m => m.sessionId === 201).length;
  assert.equal(staleAfterSwitch, 0, 'old session\'s pending tail flush never posts into the new session');
  assert.ok(worker.posted.some(m => m.sessionId === 202), 'new session produces its own flushes');
});

test('opus worker: a late message for an abandoned (lower-id) session is dropped without decoding', async () => {
  const worker = await loadOpusWorker();

  await worker.handle({ decode: new Uint8Array([1]).buffer, sessionId: 501 });
  await worker.handle({ decode: new Uint8Array([2]).buffer, sessionId: 502 });
  const activeDecoder = createdDecoders.at(-1);
  const decoderCount = createdDecoders.length;
  const callsBefore = activeDecoder.decodeCalls.length;
  const postedBefore = worker.posted.length;

  // bytes from the abandoned, lower-id session 501 arriving late
  await worker.handle({ decode: new Uint8Array([9]).buffer, sessionId: 501 });
  assert.equal(createdDecoders.length, decoderCount, 'stale session creates no decoder');
  assert.equal(activeDecoder.decodeCalls.length, callsBefore, 'stale bytes are never decoded');
  assert.equal(worker.posted.length, postedBefore, 'stale bytes produce no posted output');

  // the active session keeps decoding normally
  await worker.handle({ decode: new Uint8Array([3]).buffer, sessionId: 502 });
  assert.equal(activeDecoder.decodeCalls.length, callsBefore + 1, 'current-session bytes are decoded');
  await flush(150);
});
