/* Browser-API fakes used to exercise the real production modules in Node.
 * Nothing here is imported by production code.
 */
import MohayonaoWavDecoder from '../../src/js/MohayonaoWavDecoder.js';

export class FakeAudioBuffer {
  constructor(numberOfChannels, length, sampleRate) {
    this.numberOfChannels = numberOfChannels;
    this.length = length;
    this.sampleRate = sampleRate;
    this.duration = length / sampleRate;
    this._channels = Array.from({ length: numberOfChannels }, () => new Float32Array(length));
  }
  getChannelData(channel) {
    return this._channels[channel];
  }
  copyToChannel(source, channel) {
    this._channels[channel].set(source);
  }
}

export class FakeBufferSource {
  constructor(context) {
    this._context = context;
    this.onended = null;
    this.buffer = null;
    this.stopped = false;
    this.connectedTo = null;
    this.startedAt = null;
  }
  connect(destination) {
    this.connectedTo = destination;
  }
  disconnect() {
    this.connectedTo = null;
  }
  start(when) {
    if (this._context.closed) {
      throw new Error('cannot start a source on a closed AudioContext');
    }
    this.startedAt = when;
    this._context._trackStart(this);
  }
  stop() {
    this.stopped = true;
  }
  /* Test helper: simulate the node naturally reaching its end. */
  simulateEnded() {
    if (this.onended) this.onended();
  }
}

export class FakeAudioContext {
  constructor({ latencyHint } = {}) {
    this.latencyHint = latencyHint;
    this.currentTime = 0;
    this.closed = false;
    this.suspended = false;
    this.destination = { _isDestination: true };
    this._sources = [];
    this._timers = [];
  }

  _trackStart(source) {
    this._sources.push(source);
  }

  createBufferSource() {
    if (this.closed) throw new Error('AudioContext is closed');
    return new FakeBufferSource(this);
  }

  createBuffer(numberOfChannels, length, sampleRate) {
    if (this.closed) throw new Error('AudioContext is closed');
    return new FakeAudioBuffer(numberOfChannels, length, sampleRate);
  }

  suspend() {
    if (this.closed) return Promise.reject(new Error('closed'));
    this.suspended = true;
    return Promise.resolve();
  }

  resume() {
    if (this.closed) return Promise.reject(new Error('closed'));
    this.suspended = false;
    return Promise.resolve();
  }

  close() {
    if (this.closed) return Promise.reject(new Error('already closed'));
    this.closed = true;
    return Promise.resolve();
  }
}

/* Mirrors worker-decoder-wav.js protocol using the real MohayonaoWavDecoder,
 * so AudioStreamPlayer can be tested end-to-end without a Worker runtime.
 */
export class FakeWavWorker {
  constructor() {
    this.onmessage = null;
    this.onerror = null;
    this.posted = [];
    this._decoder = new MohayonaoWavDecoder();
    this._sessionId = 0;
  }

  postMessage(message, transfer) {
    const { decode, sessionId } = message;
    if (!decode) return;

    if (this._sessionId && this._sessionId !== sessionId) {
      this._decoder = new MohayonaoWavDecoder();
    }
    this._sessionId = sessionId;

    const decoded = this._decoder.decodeChunkSync(decode);
    this.posted.push({ sessionId, length: decoded.length });

    // deliver asynchronously, like a real Worker
    queueMicrotask(() => {
      if (this.onmessage) this.onmessage({ data: { decoded, sessionId } });
    });
  }

  /* Test helper: inject a late message straight from "the worker". */
  deliver(decoded, sessionId) {
    if (this.onmessage) this.onmessage({ data: { decoded, sessionId } });
  }
}

/* Install browser globals the production modules expect.  fetchHandler maps
 * url -> { chunks: Uint8Array[], abortable?: boolean }.
 */
export function installBrowserGlobals({ fetchHandler } = {}) {
  const previous = {
    window: globalThis.window,
    Worker: globalThis.Worker,
    AudioContext: globalThis.AudioContext,
    fetch: globalThis.fetch,
    Request: globalThis.Request,
    performance: globalThis.performance,
  };

  globalThis.window = globalThis;
  globalThis.Worker = FakeWavWorker;
  globalThis.AudioContext = FakeAudioContext;
  globalThis.Request = class Request {
    constructor(url) { this.url = url; }
  };

  globalThis.fetch = async (request, { signal } = {}) => {
    const url = typeof request === 'string' ? request : request.url;
    const entry = fetchHandler ? fetchHandler(url) : null;
    if (!entry) throw new Error(`unexpected fetch: ${url}`);

    const chunks = entry.chunks;
    let index = 0;
    const stream = new ReadableStream({
      pull(controller) {
        if (signal && signal.aborted) {
          controller.error(new DOMException('Aborted', 'AbortError'));
          return;
        }
        if (index < chunks.length) {
          controller.enqueue(chunks[index++]);
        } else {
          controller.close();
        }
      },
    });

    return {
      ok: true,
      headers: { get: () => null },
      body: stream,
    };
  };

  if (!globalThis.performance) {
    const marks = new Map();
    let clock = 1000;
    globalThis.performance = {
      now: () => clock++,
      mark: key => marks.set(key, clock),
      clearMarks: key => marks.delete(key),
      getEntriesByName: key => marks.has(key) ? [{ name: key, startTime: marks.get(key) }] : [],
    };
  }

  return function restore() {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete globalThis[key];
      else globalThis[key] = value;
    }
  };
}
