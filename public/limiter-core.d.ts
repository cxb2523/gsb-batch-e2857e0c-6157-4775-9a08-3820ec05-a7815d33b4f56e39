export class LookaheadLimiter {
  constructor(sampleRate: number, channels?: number, options?: {lookaheadMs?: number; attackMs?: number; releaseMs?: number; ceilingDb?: number});
  readonly delaySamples: number;
  readonly ceiling: number;
  readonly safeCeiling: number;
  /** Framerate-independent limiter state, exposed so tests can assert a reset returns it to zero. */
  detector: number;
  at: number;
  delay: Float32Array[];
  process(input: Float32Array[], output: Float32Array[]): void;
}
