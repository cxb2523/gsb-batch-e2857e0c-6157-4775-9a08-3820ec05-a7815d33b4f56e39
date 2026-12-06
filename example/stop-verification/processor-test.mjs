// Verifies OutputStreamProcessor underrun accounting and stop settlement
// without a browser. A real SharedArrayBuffer ring buffer is shared between a
// FrameBufferWriter (the producer side) and the registered processor, and each
// process() call is driven manually with a 128-frame render block.
import assert from 'node:assert/strict'
import {
  createFrameBufferContext,
  FrameBufferWriter,
} from '@ain1084/audio-frame-buffer'
import { PROCESSOR_NAME } from '@ain1084/audio-worklet-stream/dist/constants.js'
import '@ain1084/audio-worklet-stream/dist/output-stream-processor.js'
import { installWorkletGlobals, getRegisteredProcessor } from './mocks.mjs'

installWorkletGlobals()

const BLOCK = 128
const CHANNELS = 1

const results = []
function test(name, run) {
  try {
    run()
    results.push({ name, ok: true })
    console.log(`  ok   - ${name}`)
  }
  catch (error) {
    results.push({ name, ok: false, error })
    console.log(`  FAIL - ${name}`)
    console.log(`         ${error?.message ?? error}`)
  }
}

function createHarness(frameCount = 1024) {
  const context = createFrameBufferContext({ frameCount, channelCount: CHANNELS })
  const writer = new FrameBufferWriter(context)
  const Processor = getRegisteredProcessor(PROCESSOR_NAME)
  const processor = new Processor({ processorOptions: context })
  return {
    context,
    writer,
    processor,
    port: processor.port,
    writeFrames(frameCountToWrite) {
      let remaining = frameCountToWrite
      writer.write((segment) => {
        const count = Math.min(segment.frameCount, remaining)
        for (let i = 0; i < count; i += 1) {
          segment.set(i, 0, 0.1)
        }
        remaining -= count
        return count
      })
      assert.equal(remaining, 0)
    },
    render() {
      const outputs = [Array.from({ length: CHANNELS }, () => new Float32Array(BLOCK))]
      const keepRunning = processor.process([], outputs)
      return {
        keepRunning,
        block: outputs[0][0],
        readFrames: outputs[0][0].filter(sample => sample !== 0).length,
      }
    },
    messages() {
      return processor.port.posted
    },
    underrunReports() {
      return processor.port.posted
        .filter(message => message.type === 'underrun')
        .map(message => message.underrunFrameCount)
    },
    stopMessage() {
      return processor.port.posted.find(message => message.type === 'stop')
    },
  }
}

function noUnderrunPlaybackReportsNothing() {
  const harness = createHarness()
  harness.writeFrames(BLOCK * 3)
  for (let i = 0; i < 3; i += 1) {
    assert.equal(harness.render().keepRunning, true)
  }
  assert.deepEqual(harness.underrunReports(), [])
  assert.equal(harness.stopMessage(), undefined)
}

function recoveredUnderrunReportsExactSilence() {
  const harness = createHarness()
  // One full block of audio followed by two empty render blocks (256 silent),
  // then audio resumes and the episode must be reported on the first full block.
  harness.writeFrames(BLOCK)
  assert.equal(harness.render().readFrames, BLOCK)
  assert.equal(harness.render().readFrames, 0)
  assert.equal(harness.render().readFrames, 0)
  assert.deepEqual(harness.underrunReports(), [])

  harness.writeFrames(BLOCK)
  assert.equal(harness.render().readFrames, BLOCK)
  assert.deepEqual(harness.underrunReports(), [BLOCK * 2])
  assert.equal(harness.stopMessage(), undefined)
}

function stopDuringActiveUnderrunSettlesBeforeStop() {
  const harness = createHarness()
  harness.writeFrames(BLOCK)
  harness.render() // block 1: full
  harness.render() // block 2: 128 silent, episode in progress
  harness.port.deliver({ type: 'stop', framePosition: 0n })
  const { keepRunning } = harness.render() // block 3: still silent, then stop

  assert.equal(keepRunning, false)
  assert.equal(harness.port.closed, true)
  // The accumulated 256 silent frames must be reported before the stop message.
  assert.deepEqual(harness.underrunReports(), [BLOCK * 2])
  assert.deepEqual(harness.stopMessage(), { type: 'stop', totalProcessedFrames: BigInt(BLOCK) })
  assert.ok(
    harness.messages().findIndex(m => m.type === 'underrun')
    < harness.messages().findIndex(m => m.type === 'stop'),
    'underrun settlement must be posted before the stop message',
  )
}

function stopAtFramePositionWithPendingUnderrunSettles() {
  // Reproduces the reported bug: the stop frame position is reached inside a
  // block that is itself silent. The block's silence must join the episode and
  // be settled before the stop message, instead of being dropped.
  const harness = createHarness()
  harness.writeFrames(BLOCK)
  harness.render() // consumes the only audio: totalFrames = 128
  harness.port.deliver({ type: 'stop', framePosition: BigInt(BLOCK) })

  const { keepRunning } = harness.render() // 128 silent; totalFrames stays 128 => stop
  assert.equal(keepRunning, false)
  assert.deepEqual(harness.underrunReports(), [BLOCK])
  assert.deepEqual(harness.stopMessage(), { type: 'stop', totalProcessedFrames: BigInt(BLOCK) })
}

function multipleUnderrunEpisodesEachReportedAndTotalMatches() {
  const harness = createHarness()
  harness.writeFrames(BLOCK)
  harness.render() // full
  harness.render() // silent #1 (128)
  harness.writeFrames(BLOCK)
  harness.render() // full: episode #1 reported
  harness.render() // silent #2 (128)
  harness.writeFrames(BLOCK)
  harness.render() // full: episode #2 reported
  harness.render() // silent #3 (128), still open at stop time
  harness.port.deliver({ type: 'stop', framePosition: 0n })
  const { keepRunning } = harness.render() // another 128 silent, then stop
  assert.equal(keepRunning, false)

  assert.deepEqual(harness.underrunReports(), [BLOCK, BLOCK, BLOCK * 2])
  const reportedTotal = harness.underrunReports().reduce((sum, value) => sum + value, 0)
  assert.equal(reportedTotal, BLOCK * 4)
  assert.equal(harness.stopMessage()?.type, 'stop')
}

function stopAtExactWrittenFramesPlaysEverything() {
  const harness = createHarness()
  harness.writeFrames(BLOCK * 2)
  harness.port.deliver({ type: 'stop', framePosition: BigInt(BLOCK * 2) })
  assert.equal(harness.render().keepRunning, true) // totalFrames 128 < 256
  const last = harness.render() // totalFrames 256 => stop
  assert.equal(last.keepRunning, false)
  assert.equal(last.readFrames, BLOCK)
  assert.deepEqual(harness.underrunReports(), [])
  assert.deepEqual(harness.stopMessage(), { type: 'stop', totalProcessedFrames: BigInt(BLOCK * 2) })
}

function immediateStopBeforeAnyPlaybackPostsNoUnderrun() {
  const harness = createHarness()
  harness.port.deliver({ type: 'stop', framePosition: 0n })
  const { keepRunning } = harness.render()
  assert.equal(keepRunning, false)
  assert.deepEqual(harness.underrunReports(), [])
  assert.deepEqual(harness.stopMessage(), { type: 'stop', totalProcessedFrames: 0n })
}

function duplicateStopMessagesAreSafelyIgnored() {
  const harness = createHarness()
  harness.writeFrames(BLOCK)
  harness.render()
  harness.port.deliver({ type: 'stop', framePosition: 0n })
  const { keepRunning } = harness.render()
  assert.equal(keepRunning, false)
  assert.equal(harness.port.closed, true)

  // A second stop request racing the shutdown must not throw on the worklet side.
  assert.doesNotThrow(() => {
    harness.port.deliver({ type: 'stop', framePosition: 0n })
  })
  // Exactly one stop message was produced.
  assert.equal(harness.messages().filter(message => message.type === 'stop').length, 1)
}

console.log('OutputStreamProcessor underrun settlement and stop')
test('continuous playback emits no reports', noUnderrunPlaybackReportsNothing)
test('recovered underrun reports the exact silent frame count', recoveredUnderrunReportsExactSilence)
test('stop during an active underrun settles before stop', stopDuringActiveUnderrunSettlesBeforeStop)
test('stop frame reached inside a silent block still settles (reported bug)',
  stopAtFramePositionWithPendingUnderrunSettles)
test('multiple episodes sum to the total silence', multipleUnderrunEpisodesEachReportedAndTotalMatches)
test('stop at the written frame count plays all audio', stopAtExactWrittenFramesPlaysEverything)
test('immediate stop before playback reports no spurious underrun', immediateStopBeforeAnyPlaybackPostsNoUnderrun)
test('duplicate stop messages after shutdown are ignored', duplicateStopMessagesAreSafelyIgnored)

const failed = results.filter(result => !result.ok)
console.log(`\n${results.length - failed.length}/${results.length} processor checks passed`)
if (failed.length > 0) {
  process.exitCode = 1
}
