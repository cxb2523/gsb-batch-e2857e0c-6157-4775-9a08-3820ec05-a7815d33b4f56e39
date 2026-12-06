import { describe, expect, it } from 'vitest';
import workletSource from '../../public/limiter-worklet.js?raw';
import { LookaheadLimiter } from '../../public/limiter-core.js';

// Exercise the shipped worklet's message contract directly. It runs in an AudioWorkletGlobalScope
// in the browser, so the globals it needs (AudioWorkletProcessor, sampleRate, registerProcessor)
// are supplied here. The `import` is resolved by handing LookaheadLimiter in, since a `?raw` string
// cannot import.
const loadWorklet = () => {
  let Processor: any;
  let captured: any;
  const port = { postMessage: (message: any) => received.push(message), onmessage: null as any };
  const received: any[] = [];
  const body = workletSource.replace(/^import[^;]+;\s*/m, '');
  const factory = new Function(
    'LookaheadLimiter', 'AudioWorkletProcessor', 'sampleRate', 'registerProcessor', 'received',
    `${body}; return UmbraOutputLimiter;`
  );
  class Base {
    port = port;
  }
  captured = factory(LookaheadLimiter, Base, 48000, (name: string, cls: any) => (Processor = cls), received);
  const instance = new captured();
  return { instance, port, received, Processor };
};

describe('output limiter worklet reset', () => {
  it('clears the delay ring, detector and envelope when told to reset', () => {
    const { instance } = loadWorklet();
    // Render past the lookahead window so the detector sees the loud sample and engages.
    // Web Audio passes inputs/outputs as [channel][frame]; the worklet hands one input bus and
    // one output bus to the limiter, each an array of channel buffers.
    const block = () => [Float32Array.from({ length: 512 }, () => 1), Float32Array.from({ length: 512 }, () => 1)];
    for (let i = 0; i < 4; i++) instance.process([block()], [block()]);
    expect(instance.limiter.detector).toBeGreaterThan(instance.limiter.safeCeiling);

    instance.port.onmessage({ data: { type: 'reset', seq: 4 } });
    expect(instance.limiter.detector).toBe(0);
    expect(instance.limiter.at).toBe(0);
    expect(instance.limiter.delay[0].every((v: number) => v === 0)).toBe(true);
  });

  it('acknowledges the sequence it applied so the engine can order suspend after reset', () => {
    const { instance, received } = loadWorklet();
    instance.port.onmessage({ data: { type: 'reset', seq: 7 } });
    expect(received).toEqual([{ type: 'reset', seq: 7 }]);
  });

  it('ignores a stale or duplicate reset so a late message cannot roll back a new round', () => {
    const { instance, received } = loadWorklet();
    instance.port.onmessage({ data: { type: 'reset', seq: 5 } });
    // A newer round starts; a late duplicate of an older reset must not re-clear its state.
    instance.port.onmessage({ data: { type: 'reset', seq: 5 } });
    instance.port.onmessage({ data: { type: 'reset', seq: 3 } });
    expect(received).toEqual([{ type: 'reset', seq: 5 }]);
    expect(instance.resetSeq).toBe(5);
  });

  it('ignores unrelated messages and does not throw on a malformed reset', () => {
    const { instance, received } = loadWorklet();
    instance.port.onmessage({ data: { type: 'other' } });
    instance.port.onmessage({ data: null });
    instance.port.onmessage({ data: { type: 'reset' } }); // no seq: cannot be ordered, drop it
    expect(received).toEqual([]);
  });
});
