import { test } from 'node:test';
import { assert, flush, makeWavBytes, rampSamples } from './helpers/utils.mjs';
import { installBrowserGlobals } from './helpers/browser-fakes.mjs';
import { BufferedStreamReader } from '../src/js/modules/buffered-stream-reader.mjs';

const URL = 'https://example.test/stream.wav';
const wav = makeWavBytes({ samples: rampSamples(400) });

let restore;
test.before(() => {
  // split the WAV into several small network chunks
  const chunks = [];
  for (let i = 0; i < wav.length; i += 37) {
    chunks.push(wav.slice(i, i + 37));
  }
  restore = installBrowserGlobals({
    fetchHandler: () => ({ chunks: chunks.map(c => c.slice()) }),
  });
});
test.after(() => restore());

function makeReader(readBufferSize = 64) {
  return new BufferedStreamReader(new Request(URL), readBufferSize);
}

test('normal playback: all bytes are read and delivered in order through onBufferFull', async () => {
  const reader = makeReader(64);
  const reads = [];
  const fulls = [];
  reader.onRead = info => reads.push(info);
  reader.onBufferFull = info => fulls.push(info);

  await reader.read();
  await flush(10); // let decoupled setTimeout buffer writes drain

  const delivered = fulls
    .filter(f => f.bytes.length > 0)
    .reduce((acc, f) => acc + f.bytes.length, 0);

  assert.equal(delivered, wav.length, 'every downloaded byte reaches the decoder');
  assert.ok(reads.length > 1, 'onRead fires per network read');
  assert.equal(reads.at(-1).done, true, 'final read reports done');
  assert.equal(fulls.at(-1).done, true, 'final buffer flush reports done');

  // byte ordering is preserved
  const rebuilt = new Uint8Array(wav.length);
  let pos = 0;
  for (const f of fulls) {
    rebuilt.set(f.bytes, pos);
    pos += f.bytes.length;
  }
  assert.deepEqual(rebuilt, wav);
});

test('abort(): late/decoupled buffer-write callbacks cannot drive onBufferFull or onRead', async () => {
  const reader = makeReader(64);
  let readsAfterAbort = 0;
  let fullsAfterAbort = 0;
  reader.onRead = () => { if (reader._aborted) readsAfterAbort++; };
  reader.onBufferFull = () => { if (reader._aborted) fullsAfterAbort++; };

  const readPromise = reader.read();
  reader.abort();
  await readPromise.catch(() => {});
  await flush(20);

  assert.equal(readsAfterAbort, 0);
  assert.equal(fullsAfterAbort, 0);
  assert.equal(reader.onRead, null, 'abort detaches onRead');
  assert.equal(reader.onBufferFull, null, 'abort detaches onBufferFull');
  assert.equal(reader.request, null);
});

test('abort(): a _readIntoBuffer already queued on the event loop is a no-op', async () => {
  const reader = makeReader(64);
  const delivered = [];
  reader.onBufferFull = info => delivered.push(info);

  // prime the buffer with one write, then abort while more writes are pending
  reader._readIntoBuffer({ value: wav.slice(0, 30), done: false, request: reader.request });
  assert.equal(delivered.length, 0, 'partial buffer does not flush yet');

  reader.abort();

  // these mimic setTimeout callbacks landing after abort (request captured pre-abort)
  reader._readIntoBuffer({ value: wav.slice(30, 60), done: false, request: null });
  reader._readIntoBuffer({ value: new Uint8Array(0), done: true, request: null });
  reader._flushBuffer({ end: 30, done: true, request: null });
  await flush(10);

  assert.equal(delivered.length, 0, 'no decoder callback after abort, even for queued writes');
});

test('abort() is idempotent and read() on an aborted reader never starts', async () => {
  const reader = makeReader(64);
  const onRead = reader.onRead;
  reader.abort();
  reader.abort();

  const result = await reader.read();
  assert.equal(result, undefined);
  assert.notEqual(reader.isRunning, true, 'read() on an aborted reader never runs');
  assert.equal(reader.onRead, null);
});
