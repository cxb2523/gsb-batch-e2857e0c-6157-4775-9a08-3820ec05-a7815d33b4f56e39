// Minimal Web Audio / AudioWorklet globals needed to exercise the compiled
// OutputStreamNode and OutputStreamProcessor outside a browser. Only the
// surface touched by the library is implemented; everything observable is
// recorded so the harness can assert on the teardown sequence.

class MockEventTarget {
  constructor() {
    this._listeners = new Map()
  }

  addEventListener(type, listener) {
    if (!this._listeners.has(type)) {
      this._listeners.set(type, new Set())
    }
    this._listeners.get(type).add(listener)
  }

  removeEventListener(type, listener) {
    this._listeners.get(type)?.delete(listener)
  }

  dispatchEvent(event) {
    this._listeners.get(event.type)?.forEach((listener) => {
      listener.call(this, event)
    })
    return true
  }
}

export class MockMessagePort extends MockEventTarget {
  constructor() {
    super()
    this.onmessage = null
    this.closed = false
    this.posted = []
  }

  postMessage(message) {
    if (this.closed) {
      throw new Error('MockMessagePort: postMessage after close()')
    }
    this.posted.push(message)
  }

  close() {
    this.closed = true
  }

  // Deliver a queued message as the event loop would.
  deliver(message) {
    if (this.onmessage) {
      this.onmessage({ data: message })
    }
    this.dispatchEvent({ data: message })
  }
}

export class MockAudioWorkletNode extends MockEventTarget {
  constructor(_context, _name, options) {
    super()
    this.context = _context
    this.processorOptions = options?.processorOptions
    this.numberOfOutputs = 0
    this.port = new MockMessagePort()
    this.disconnectCount = 0
  }

  connect() {
    this.numberOfOutputs = 1
  }

  disconnect() {
    this.disconnectCount += 1
    this.numberOfOutputs = 0
  }
}

export class MockAudioWorkletProcessor {
  constructor() {
    this.port = new MockMessagePort()
  }
}

const processorRegistry = new Map()

export function installWorkletGlobals() {
  globalThis.AudioWorkletNode = MockAudioWorkletNode
  globalThis.AudioWorkletProcessor = MockAudioWorkletProcessor
  globalThis.registerProcessor = (name, ctor) => {
    processorRegistry.set(name, ctor)
  }
}

export function getRegisteredProcessor(name) {
  const ctor = processorRegistry.get(name)
  if (!ctor) {
    throw new Error(`Processor "${name}" was not registered`)
  }
  return ctor
}
