import { LookaheadLimiter } from './limiter-core.js';

class UmbraOutputLimiter extends AudioWorkletProcessor {
  constructor() {
    super();
    this.limiter = new LookaheadLimiter(sampleRate, 2);
    this.resetSeq = 0;
    // A reset replaces the limiter wholesale, clearing the delay ring, the sliding-max detector
    // and the gain-reduction envelope. `seq` is echoed back so the engine can wait for the reset
    // to be APPLIED before suspending the context — a message posted while the context is
    // suspended is not delivered until rendering resumes, which would let the next round's audio
    // start before the reset. Older/duplicate sequence numbers are ignored so a resent message
    // cannot roll a newer round back to an earlier state.
    this.port.onmessage = ({ data }) => {
      if (!data || data.type !== 'reset' || !(data.seq > this.resetSeq)) return;
      this.resetSeq = data.seq;
      this.limiter = new LookaheadLimiter(sampleRate, 2);
      this.port.postMessage({ type: 'reset', seq: data.seq });
    };
  }

  process(inputs, outputs) {
    this.limiter.process(inputs[0] ?? [], outputs[0]);
    return true;
  }
}

registerProcessor('umbra-output-limiter', UmbraOutputLimiter);
