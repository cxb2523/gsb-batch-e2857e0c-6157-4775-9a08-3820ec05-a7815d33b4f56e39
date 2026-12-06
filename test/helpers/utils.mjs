/* Minimal zero-dependency test harness (Node's built-in assert + node:test).
 * Tests run with plain `node --test` and need no npm install.
 */
import assert from 'node:assert/strict';

export { assert };

export function makeWavBytes({ sampleRate = 8000, channels = 1, samples } = {}) {
  const bytesPerSample = 2; // 16-bit PCM
  const blockAlign = channels * bytesPerSample;
  const dataSize = samples.length * blockAlign;
  const buf = new ArrayBuffer(44 + dataSize);
  const dv = new DataView(buf);
  const u8 = new Uint8Array(buf);

  const writeStr = (offset, str) => {
    for (let i = 0; i < str.length; i++) dv.setUint8(offset + i, str.charCodeAt(i));
  };

  writeStr(0, 'RIFF');
  dv.setUint32(4, 36 + dataSize, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  dv.setUint32(16, 16, true);            // fmt chunk size
  dv.setUint16(20, 1, true);             // PCM
  dv.setUint16(22, channels, true);
  dv.setUint32(24, sampleRate, true);
  dv.setUint32(28, sampleRate * blockAlign, true); // byte rate
  dv.setUint16(32, blockAlign, true);
  dv.setUint16(34, 16, true);            // bits per sample
  writeStr(36, 'data');
  dv.setUint32(40, dataSize, true);

  samples.forEach((s, i) => {
    const v = Math.max(-1, Math.min(1, s));
    dv.setInt16(44 + i * 2, Math.round(v * 32767), true);
  });

  return u8;
}

export function rampSamples(n, from = -0.5, to = 0.5) {
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = from + (to - from) * (i / Math.max(1, n - 1));
  return out;
}

export const flush = (ms = 0) => new Promise(resolve => setTimeout(resolve, ms));
