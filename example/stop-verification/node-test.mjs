// Verifies OutputStreamNode shutdown semantics without a browser:
//   * manual stop() resolves and tears the node down exactly once
//   * automatic strategy stop racing manual stop() shares one shutdown,
//     every stop() call resolves and no error is thrown
//   * stop() before start and repeated stop() after completion are safe
//   * processor messages arriving after teardown are ignored, not thrown
import assert from 'node:assert/strict'
import { createFrameBufferContext } from '@ain1084/audio-frame-buffer'
import { OutputStreamNode } from '@ain1084/audio-worklet-stream/dist/output-stream-node.js'
import { StopEvent, UnderrunEvent } from '@ain1084/audio-worklet-stream/dist/events.js'
import { WorkerBufferWriteStrategy } from '@ain1084/audio-worklet-stream/dist/write-strategy/worker-strategy.js'
import { createFillerFrameBufferContext } from '@ain1084/audio-worklet-stream/dist/filler-frame-buffer-context.js'
import { installWorkletGlobals } from './mocks.mjs'

installWorkletGlobals()

const results = []
function test(name, run) {
  return run().then(() => {
    results.push({ name, ok: true })
    console.log(`  ok   - ${name}`)
  }).catch((error) => {
    results.push({ name, ok: false, error })
    console.log(`  FAIL - ${name}`)
    console.log(`         ${error?.message ?? error}`)
  })
}

function createBufferContext() {
  return createFrameBufferContext({ frameCount: 1024, channelCount: 2 })
}

// Strategy recording every lifecycle callback; onStart may be configured to
// request an automatic stop, reproducing the timed/worker filler-returned-false
// path without depending on timers or a real worker.
function createStrategy({ failStart = false } = {}) {
  const calls = { init: 0, start: 0, stopped: 0 }
  return {
    calls,
    async onInit() {
      calls.init += 1
      return true
    },
    onStart(node) {
      calls.start += 1
      if (failStart) {
        node.stop(node.totalWriteFrames)
        return false
      }
      return true
    },
    onStopped() {
      calls.stopped += 1
    },
  }
}

async function createNode(strategy = createStrategy()) {
  const context = createBufferContext()
  const node = await OutputStreamNode.create({ sampleRate: 48000 }, context, strategy)
  node.connect({})
  return { node, context, strategy }
}

async function manualStopResolvesOnce() {
  const { node, strategy } = await createNode()
  assert.equal(node.start(), true)
  assert.equal(node.isStart, true)

  const stopPromise = node.stop(128n)
  assert.equal(node.isStart, false)
  // Exactly one stop request was sent to the processor.
  assert.equal(node.port.posted.length, 1)
  assert.deepEqual(node.port.posted[0], { type: 'stop', framePosition: 128n })

  // Simulate the processor's final reply: underrun settlement followed by stop.
  node.port.deliver({ type: 'underrun', underrunFrameCount: 64 })
  node.port.deliver({ type: 'stop', totalProcessedFrames: 128n })
  await stopPromise

  assert.equal(node.disconnectCount, 1)
  assert.equal(node.port.closed, true)
  assert.equal(node.port.onmessage, null)
  assert.equal(strategy.calls.stopped, 1)
  assert.equal(node.isStart, false)
}

async function allConcurrentStopCallsResolve() {
  const { node, strategy } = await createNode()
  node.start()

  const promises = [node.stop(10n), node.stop(20n), node.stop(30n)]
  // Only the first request is forwarded; later calls join the same shutdown.
  assert.equal(node.port.posted.length, 1)
  assert.deepEqual(node.port.posted[0], { type: 'stop', framePosition: 10n })

  // No caller may settle before the processor's stop reply arrives.
  for (const promise of promises) {
    const settledBeforeReply = await Promise.race([
      promise.then(() => true),
      new Promise((resolve) => {
        setImmediate(() => resolve(false))
      }),
    ])
    assert.equal(settledBeforeReply, false)
  }

  node.port.deliver({ type: 'stop', totalProcessedFrames: 10n })
  await Promise.all(promises)

  assert.equal(node.disconnectCount, 1)
  assert.equal(strategy.calls.stopped, 1)

  // Any further stop() after completion resolves immediately and stays a no-op.
  await node.stop()
  await node.stop(999n)
  assert.equal(node.disconnectCount, 1)
  assert.equal(strategy.calls.stopped, 1)
}

async function automaticThenManualStopRace() {
  // The strategy's onStart triggers the same automatic stop() that the timed
  // and worker strategies issue when their filler returns false. A manual
  // stop() immediately races it.
  const strategy = createStrategy({ failStart: true })
  const { node } = await createNode(strategy)

  // start() internally issued the filler-driven automatic stop; a manual stop()
  // immediately races it and must join the same in-flight shutdown.
  node.start()
  const manualPromise = node.stop(40n)
  const joinedPromise = node.stop()

  assert.equal(node.port.posted.length, 1)

  // Both callers must wait for the single processor reply, not settle early.
  const settledBeforeReply = await Promise.race([
    Promise.all([manualPromise, joinedPromise]).then(() => true),
    new Promise((resolve) => {
      setImmediate(() => resolve(false))
    }),
  ])
  assert.equal(settledBeforeReply, false)

  node.port.deliver({ type: 'stop', totalProcessedFrames: 0n })
  await Promise.all([manualPromise, joinedPromise])

  assert.equal(node.disconnectCount, 1)
  assert.equal(node.port.closed, true)
  assert.equal(strategy.calls.stopped, 1)
}

async function processorDrivenStopResolvesWaiters() {
  // Manual stop() first, then the processor stop reply must resolve the waiters
  // and dispatch exactly one StopEvent.
  const { node } = await createNode()
  node.start()
  const stopEvents = []
  node.addEventListener(StopEvent.type, (event) => {
    stopEvents.push(event.stoppedAtFrame)
  })

  const promise = node.stop(0n)
  node.port.deliver({ type: 'stop', totalProcessedFrames: 512n })
  await promise

  assert.deepEqual(stopEvents, [512n])
  assert.equal(node.disconnectCount, 1)
}

async function stopBeforeStartTearsDownSynchronously() {
  const { node, strategy } = await createNode()
  await node.stop()
  assert.equal(node.disconnectCount, 1)
  assert.equal(node.port.closed, true)
  assert.equal(strategy.calls.stopped, 1)
  // Second stop after the synchronous teardown stays safe.
  await node.stop()
  assert.equal(strategy.calls.stopped, 1)
}

async function startFailureStillSettles() {
  const strategy = createStrategy({ failStart: true })
  const { node } = await createNode(strategy)
  node.start()
  // The internal automatic stop is pending; deliver the processor reply.
  assert.equal(node.port.posted.length, 1)
  node.port.deliver({ type: 'stop', totalProcessedFrames: 0n })
  assert.equal(node.disconnectCount, 1)
  assert.equal(strategy.calls.stopped, 1)
  // Restarting a stopped node must keep the documented error behavior.
  assert.throws(() => {
    node.start()
  }, /Cannot start playback/)
}

async function lateProcessorMessagesAreIgnored() {
  const { node } = await createNode()
  node.start()
  // Keep a reference to the node's real bound message handler.
  const handler = node.port.onmessage.bind(node)
  const stopEvents = []
  node.addEventListener(StopEvent.type, (event) => {
    stopEvents.push(event.stoppedAtFrame)
  })

  const promise = node.stop(0n)
  node.port.deliver({ type: 'stop', totalProcessedFrames: 7n })
  await promise
  assert.equal(node.port.onmessage, null)

  // Simulate processor messages that reach the handler after the terminal state
  // (queued messages racing port.close). They must be swallowed, not thrown, and
  // must not dispatch a second StopEvent / UnderrunEvent.
  assert.doesNotThrow(() => {
    handler({ data: { type: 'stop', totalProcessedFrames: 8n } })
    handler({ data: { type: 'underrun', underrunFrameCount: 9 } })
  })
  assert.deepEqual(stopEvents, [7n])
  assert.equal(node.disconnectCount, 1)
}

async function underrunEventsAreDispatched() {
  const { node } = await createNode()
  node.start()
  const counts = []
  node.addEventListener(UnderrunEvent.type, (event) => {
    counts.push(event.frameCount)
  })
  node.port.deliver({ type: 'underrun', underrunFrameCount: 128 })
  node.port.deliver({ type: 'underrun', underrunFrameCount: 256 })
  assert.deepEqual(counts, [128, 256])
  const promise = node.stop(0n)
  node.port.deliver({ type: 'stop', totalProcessedFrames: 0n })
  await promise
}

async function workerStrategyCleanupIsIdempotent() {
  // The worker strategy must tolerate a duplicated teardown (manual stop racing
  // the worker's automatic stop): terminate once and never throw on repeat.
  class MockWorker {
    static instances = []
    constructor() {
      this.onmessage = null
      this.terminations = 0
      this._listener = null
      MockWorker.instances.push(this)
    }

    addEventListener(type, listener) {
      if (type === 'message') {
        this._listener = listener
      }
    }

    removeEventListener() {}

    postMessage(message) {
      if (message.type === 'init') {
        queueMicrotask(() => {
          this._listener?.({ data: { type: 'init-done' } })
        })
      }
    }

    terminate() {
      this.terminations += 1
    }
  }

  const config = createFillerFrameBufferContext({ channelCount: 1, sampleRate: 48000 })
  const strategy = new WorkerBufferWriteStrategy(config, MockWorker, {})
  assert.equal(await strategy.onInit({}), true)
  assert.equal(strategy.onStart(), true)

  strategy.onStopped()
  assert.doesNotThrow(() => {
    strategy.onStopped()
  })
  assert.equal(MockWorker.instances[0].terminations, 1)
}

console.log('OutputStreamNode stop lifecycle (manual vs automatic)')
await test('manual stop() resolves and tears down once', manualStopResolvesOnce)
await test('concurrent stop() calls all resolve with one shutdown', allConcurrentStopCallsResolve)
await test('automatic stop racing manual stop() shares one shutdown', automaticThenManualStopRace)
await test('processor stop reply resolves waiters and one StopEvent', processorDrivenStopResolvesWaiters)
await test('stop() before start tears down synchronously and safely', stopBeforeStartTearsDownSynchronously)
await test('failed start settles the automatic stop and rejects restart', startFailureStillSettles)
await test('processor messages after teardown are safely ignored', lateProcessorMessagesAreIgnored)
await test('underrun events dispatch until shutdown', underrunEventsAreDispatched)
await test('worker strategy cleanup is idempotent', workerStrategyCleanupIsIdempotent)

const failed = results.filter(result => !result.ok)
console.log(`\n${results.length - failed.length}/${results.length} node checks passed`)
if (failed.length > 0) {
  process.exitCode = 1
}
