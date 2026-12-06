import { beforeEach, describe, expect, it, vi } from 'vitest';
import offscreenSource from '../public/offscreen.js?raw';

const flush = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };
const deferred = <T,>() => {
  let resolve!: (value: T) => void, reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};
const mediaStream = () => {
  const track = { stop: vi.fn(), onended: null };
  return { getTracks: () => [track], getAudioTracks: () => [track], track };
};

let receive: (message: any, sender: any, response: Function) => void;
let getUserMedia: ReturnType<typeof vi.fn>, messages: any[];
let limiterPorts: { postMessage: ReturnType<typeof vi.fn>; onmessage: ((event: { data: any }) => void) | null }[];
let analysers: any[];
let nodes: any[];
let events: string[];

beforeEach(async () => {
  messages = [];
  events = [];
  getUserMedia = vi.fn();
  limiterPorts = [];
  analysers = [];
  nodes = [];
  const parameter = () => ({ value: 0, cancelScheduledValues: vi.fn(), setTargetAtTime: vi.fn() });
  const node = () => {
    const n = {
      connect: vi.fn(), disconnect: vi.fn(), gain: parameter(), frequency: parameter(), Q: parameter(),
      fftSize: 0, frequencyBinCount: 2048, smoothingTimeConstant: 0,
      getFloatTimeDomainData: vi.fn((buf: Float32Array) => buf.fill(0)),
      getFloatFrequencyData: vi.fn()
    };
    nodes.push(n);
    return n;
  };
  class Context {
    sampleRate = 48000;
    currentTime = 0;
    state = 'suspended';
    destination = node();
    audioWorklet = { addModule: vi.fn(async () => {}) };
    suspend = vi.fn(async () => { events.push('suspend'); });
    resume = vi.fn(async () => { events.push('resume'); });
    createGain = node;
    createBiquadFilter = node;
    createAnalyser = () => { const a = node(); analysers.push(a); return a; };
    createChannelSplitter = node;
    createMediaStreamSource = node;
  }
  class Worklet {
    connect = vi.fn();
    port: { postMessage: ReturnType<typeof vi.fn>; onmessage: ((event: { data: any }) => void) | null };
    constructor() {
      // The engine waits for a reset acknowledgement before suspending; capture the port so
      // tests can deliver it and observe the reset -> suspend -> resume order.
      const port = {
        postMessage: vi.fn((message: any) => {
          events.push(message?.type === 'reset' ? `reset:${message.seq}` : 'worklet-message');
        }),
        onmessage: null as ((event: { data: any }) => void) | null
      };
      this.port = port;
      limiterPorts.push(port);
    }
  }
  // Run the shipped classic script, not a copy of its capture implementation. Only browser APIs
  // are replaced: these tests exercise message routing, pending promises, status and track cleanup.
  new Function('window', 'AudioWorkletNode', 'chrome', 'navigator', 'self', 'setInterval', 'setTimeout', 'console', offscreenSource)(
    { AudioContext: Context }, Worklet,
    { runtime: {
      getURL: (path: string) => path,
      onMessage: { addListener: (handler: typeof receive) => { receive = handler; } },
      sendMessage: async (message: any) => { messages.push(structuredClone(message)); }
    } },
    { mediaDevices: { getUserMedia } }, { addEventListener: vi.fn() }, vi.fn(), vi.fn(), { error: vi.fn(), log: vi.fn() }
  );
  await flush();
  events.length = 0; // drop the init-time suspend setupAudioNodes performs
  messages = [];
});

// Deliver the worklet's reset acknowledgement, as a live AudioWorkletNode would after swapping its
// LookaheadLimiter. Nothing in this environment renders audio, so the test plays the worklet's part.
const ackReset = async (seq: number) => {
  for (const port of limiterPorts) port.onmessage?.({ data: { type: 'reset', seq } });
  await flush();
};
const resetSeqs = () => events.filter((e) => e.startsWith('reset:')).map((e) => Number(e.slice(6)));

const send = async (type: string, fields: Record<string, unknown> = {}) => {
  receive({ target: 'offscreen', type, ...fields }, {}, vi.fn());
  await flush();
};
const start = () => send('startCapture', { streamId: 'stream-1', tab: { id: 1, url: 'https://example.com/' } });

describe('offscreen pending capture lifecycle', () => {
  it('does not broadcast an acquisition error after that capture has been stopped', async () => {
    const request = deferred<ReturnType<typeof mediaStream>>();
    getUserMedia.mockReturnValueOnce(request.promise);
    await start();
    await send('stopCapture', { tabId: 1 });
    request.reject(new Error('Capture revoked')); await flush();
    expect(messages.some(m => m.type === 'engineError')).toBe(false);
  });

  it('does not let an older failed request mark a replacement capture as broken', async () => {
    const old = deferred<ReturnType<typeof mediaStream>>();
    const replacement = mediaStream();
    getUserMedia.mockReturnValueOnce(old.promise).mockResolvedValueOnce(replacement);
    await start();
    await start();
    old.reject(new Error('Old stream id expired')); await flush();
    expect(messages.some(m => m.type === 'engineError')).toBe(false);
    const response = vi.fn();
    receive({ target: 'offscreen', type: 'getStatus' }, {}, response); await flush();
    expect(response.mock.calls[0][0].tabs.map((tab: any) => tab.id)).toEqual([1]);
    expect(replacement.track.stop).not.toHaveBeenCalled();
  });

  it('still reports a failure for the current capture attempt', async () => {
    getUserMedia.mockRejectedValueOnce(new Error('Permission denied'));
    await start();
    expect(messages).toContainEqual({ type: 'engineError', where: 'getUserMedia for tab capture failed', error: 'Permission denied' });
  });

  it('stops a canceled stream that finishes acquiring after Stop', async () => {
    const request = deferred<ReturnType<typeof mediaStream>>();
    getUserMedia.mockReturnValueOnce(request.promise);
    await start();
    await send('stopCapture', { tabId: 1 });
    const stream = mediaStream();
    request.resolve(stream); await flush();
    expect(stream.track.stop).toHaveBeenCalledOnce();
    expect(messages.filter(m => m.type === 'workspaceStatus').every(m => m.tabs.length === 0)).toBe(true);
  });
});

describe('offscreen output reset on the last tab stopping', () => {
  const stopTab = (tabId: number) => send('stopCapture', { tabId });

  it('resets the shared limiter only after the final capture ends, and suspends after the reset', async () => {
    getUserMedia.mockResolvedValue(mediaStream());
    await start();
    const resetAfterStart = resetSeqs().length;
    await stopTab(1);
    // A reset goes out, but the suspend waits for the worklet to confirm it applied the reset.
    expect(resetSeqs().length).toBe(resetAfterStart + 1);
    expect(events).not.toContain('suspend');
    await ackReset(resetSeqs().at(-1)!);
    expect(events.at(-1)).toBe('suspend');
  });

  it('does not reset the shared limiter when other tabs are still capturing', async () => {
    getUserMedia.mockResolvedValue(mediaStream());
    await start();
    await send('startCapture', { streamId: 'stream-2', tab: { id: 2, url: 'https://other.example/' } });
    const before = resetSeqs().length;
    await stopTab(1);
    // Tab 2 keeps playing: no reset, no suspend, and the tab-2 chain survives.
    expect(resetSeqs().length).toBe(before);
    expect(events.filter(e => e === 'suspend')).toEqual([]);
    const status = vi.fn();
    receive({ target: 'offscreen', type: 'getStatus' }, {}, status); await flush();
    expect(status.mock.calls[0][0].tabs.map((t: any) => t.id)).toEqual([2]);
  });

  it('detaches and frees the stopped tab analyzer instead of leaving it on postGain', async () => {
    getUserMedia.mockResolvedValue(mediaStream());
    await start();
    // Ask for one FFT frame so the tab creates its analyser (wired to postGain). Two shared output
    // analysers are created at setup; the per-tab tap is the one created after the capture.
    const before = analysers.length;
    const frame = vi.fn();
    receive({ target: 'offscreen', type: 'getFFT', tabId: 1, wantFft: true }, {}, frame); await flush();
    expect(frame.mock.calls[0][0].fft).not.toBeNull();
    expect(analysers.length).toBe(before + 1);
    const tabAnalyser = analysers.at(-1)!;
    // The tab's postGain is the only chain node wired to the shared output bus (created at setup).
    const bus = nodes[1];
    const postGain = nodes.find((n: any) => n.connect.mock.calls.some((c: any[]) => c[0] === bus));
    expect(postGain, 'postGain not found').toBeTruthy();

    await stopTab(1);
    // Detaching the analyser frees it explicitly; the old idle sweep would only drop it when the
    // popup stopped asking, but the tab is gone now.
    expect(postGain!.disconnect).toHaveBeenCalledWith(tabAnalyser);
  });

  it('orders reset before resume when a tab restarts before the reset is acknowledged', async () => {
    getUserMedia.mockResolvedValue(mediaStream());
    await start();
    const resumeBefore = events.filter(e => e === 'resume').length;
    await stopTab(1);
    const resetSeq = resetSeqs().at(-1)!;
    // Re-capture issued while the reset is still unacknowledged (the user clicked fast). The
    // chain must not be built against the old limiter state.
    await start();
    expect(events.filter(e => e === 'resume').length).toBe(resumeBefore);
    // The new chain is deliberately not live yet: it must not be allowed to read the old limiter
    // state before the reset has been applied.
    const status = vi.fn();
    receive({ target: 'offscreen', type: 'getStatus' }, {}, status); await flush();
    expect(status.mock.calls[0][0].tabs.map((t: any) => t.id)).toEqual([]);

    await ackReset(resetSeq);
    // The acknowledged reset finishes first; only then does the new round resume and go live.
    expect(events.indexOf(`reset:${resetSeq}`)).toBeLessThan(events.lastIndexOf('resume'));
    expect(events.filter(e => e === 'resume').length).toBe(resumeBefore + 1);
    const live = vi.fn();
    receive({ target: 'offscreen', type: 'getStatus' }, {}, live); await flush();
    expect(live.mock.calls[0][0].tabs.map((t: any) => t.id)).toEqual([1]);
  });

  it('a re-capture of the last tab also resets before the replacement chain goes live', async () => {
    getUserMedia.mockResolvedValue(mediaStream());
    await start();
    // Re-toggling the only captured tab replaces its chain: the shared limiter must be reset
    // before the new chain is wired, or its first samples read the old chain's delay line.
    const resumeBefore = events.filter(e => e === 'resume').length;
    await start();
    const resetSeq = resetSeqs().at(-1)!;
    expect(resumeBefore).toBeGreaterThan(0);
    expect(resetSeqs().length).toBe(1);
    // Still not live while the reset is unacknowledged.
    const status = vi.fn();
    receive({ target: 'offscreen', type: 'getStatus' }, {}, status); await flush();
    expect(status.mock.calls[0][0].tabs.map((t: any) => t.id)).toEqual([]);

    await ackReset(resetSeq);
    expect(events.filter(e => e === 'resume').length).toBe(resumeBefore + 1);
    const live = vi.fn();
    receive({ target: 'offscreen', type: 'getStatus' }, {}, live); await flush();
    expect(live.mock.calls[0][0].tabs.map((t: any) => t.id)).toEqual([1]);
  });

  it('does not let a late reset ack from the previous round re-drive the engine', async () => {
    getUserMedia.mockResolvedValue(mediaStream());
    await start();
    const resumeBefore = events.filter(e => e === 'resume').length;
    await stopTab(1);
    const staleSeq = resetSeqs().at(-1)!;
    await start(); // the new round is now waiting on the same hand-off
    await ackReset(staleSeq);
    expect(events.at(-1)).toBe('resume');
    // A duplicate/older reset ack must not re-run anything: the engine ignores a sequence number
    // it has already applied, and the worklet ignores a reset message older than its own.
    await ackReset(staleSeq - 1);
    expect(events.filter(e => e === 'resume').length).toBe(resumeBefore + 1);
    expect(resetSeqs().at(-1)).toBe(staleSeq);
  });
});
