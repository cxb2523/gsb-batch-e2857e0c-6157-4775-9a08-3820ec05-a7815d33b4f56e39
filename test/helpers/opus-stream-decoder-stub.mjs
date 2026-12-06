/* Test-only in-memory stub for the WASM opus-stream-decoder package, served
 * through the loader hook in opus-loader.mjs so the real worker module can be
 * exercised in Node without a native/WASM build.
 */
export const createdDecoders = [];

export class OpusStreamDecoder {
  constructor({ onDecode }) {
    this.onDecode = onDecode;
    this.ready = Promise.resolve();
    this.decodeCalls = [];
    createdDecoders.push(this);
  }
  decode(bytes) {
    this.decodeCalls.push(bytes);
    // emit one small stereo frame per decode call so playback-buffer/flush
    // behavior matches the real decoder's callback shape
    const n = 16;
    const left = new Float32Array(n);
    const right = new Float32Array(n);
    for (let i = 0; i < n; i++) { left[i] = 0.1; right[i] = 0.2; }
    this.onDecode({ left, right, samplesDecoded: n, sampleRate: 48000 });
  }
}
