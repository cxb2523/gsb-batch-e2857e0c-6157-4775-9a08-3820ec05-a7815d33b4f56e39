# Stop / Underrun Verification Harness

A locally runnable, browser-free verification entry point for the shutdown and
underrun accounting fixes. It runs entirely under Node against the compiled
library in `../../dist` using minimal in-process mocks of the Web Audio /
AudioWorklet globals, plus the real `SharedArrayBuffer` ring buffer from
`@ain1084/audio-frame-buffer`.

## What it verifies

### `node-test.mjs` — `OutputStreamNode` shutdown (main thread)

- A manual `stop()` resolves and performs the teardown (disconnect, port close,
  strategy cleanup) exactly once.
- Concurrent `stop()` calls — including the automatic stop issued by the timed
  / worker strategy when a filler returns `false` racing a manual `stop()` —
  join a single shutdown sequence, and **every** caller resolves only after the
  processor's final `stop` message arrives.
- `stop()` before `start()` and repeated `stop()` after completion are safe
  no-ops.
- Processor messages delivered after teardown are safely ignored instead of
  throwing or dispatching duplicate `StopEvent` / `UnderrunEvent`.
- `WorkerBufferWriteStrategy.onStopped()` terminates its worker once and does
  not throw when called again.

### `processor-test.mjs` — `OutputStreamProcessor` (worklet thread)

- Continuous playback reports nothing.
- A recovered underrun reports the exact number of silent frames.
- When stopping while an underrun is still in progress — including the case
  where the stop frame position is reached inside a block that is itself silent
  — the accumulated silent frames are settled **before** the `stop` message, so
  the total reported by `UnderrunEvent` equals the sum of every underrun
  episode.
- Multiple underrun episodes are each reported and their counts sum correctly.
- Stopping exactly at the written frame count plays all audio; stopping before
  playback reports no spurious underrun; duplicate stop messages are ignored.

## Running

From the repository root:

```bash
npm install
npm run build
cd example
npm install
npm run verify:stop
```

`npm run verify:stop` is equivalent to:

```bash
node --loader ./stop-verification/loader.mjs \
     --import ./stop-verification/preload.mjs \
     ./stop-verification/run.mjs
```

The runner executes both suites in separate child processes and exits non-zero
if any check fails.

## Files

- `mocks.mjs` — minimal `AudioWorkletNode` / `AudioWorkletProcessor` /
  `MessagePort` globals and the processor registry used by `registerProcessor`.
- `preload.mjs` — installs the mocks before the library modules are evaluated.
- `loader.mjs` — ESM loader that maps the local package specifiers to
  `dist/`, resolves the extensionless relative imports emitted by TypeScript,
  and forces the ESM format for the packages' `.js` files.
- `node-test.mjs`, `processor-test.mjs` — the two verification suites.
- `run.mjs` — entry point spawning both suites.
