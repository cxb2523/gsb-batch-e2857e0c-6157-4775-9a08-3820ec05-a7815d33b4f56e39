/**
 * 生成 E2E 用的本地 WAV 正弦音（PCM16，双声道），不依赖 ffmpeg / 网络。
 *
 * 响度与 src/loudness-worklet.js 的标定一致：48 kHz 下幅度 A 的 1 kHz
 * 双声道正弦，integrated 约为 20*log10(A) LUFS（A=0.1 → 约 -20 LUFS）。
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export const TONE_SAMPLE_RATE = 48000;

export function writeToneWav(filePath, {
  seconds = 10,
  amplitude = 0.1,
  frequency = 1000,
  sampleRate = TONE_SAMPLE_RATE,
  channels = 2,
} = {}) {
  const totalFrames = Math.round(seconds * sampleRate);
  const dataSize = totalFrames * channels * 2;
  const buffer = Buffer.alloc(44 + dataSize);

  // RIFF header
  buffer.write('RIFF', 0, 'ascii');
  buffer.writeUInt32LE(36 + dataSize, 4);
  buffer.write('WAVE', 8, 'ascii');
  // fmt chunk
  buffer.write('fmt ', 12, 'ascii');
  buffer.writeUInt32LE(16, 16); // PCM chunk size
  buffer.writeUInt16LE(1, 20); // audio format = PCM
  buffer.writeUInt16LE(channels, 22);
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * channels * 2, 28); // byte rate
  buffer.writeUInt16LE(channels * 2, 32); // block align
  buffer.writeUInt16LE(16, 34); // bits per sample
  // data chunk
  buffer.write('data', 36, 'ascii');
  buffer.writeUInt32LE(dataSize, 40);

  let offset = 44;
  for (let frame = 0; frame < totalFrames; frame += 1) {
    const sample = Math.max(-1, Math.min(1, amplitude * Math.sin((2 * Math.PI * frequency * frame) / sampleRate)));
    const pcm = Math.round(sample * 32767);
    for (let c = 0; c < channels; c += 1) {
      buffer.writeInt16LE(pcm, offset);
      offset += 2;
    }
  }

  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, buffer);
  return filePath;
}

export function writeContextTones(dir) {
  // 安静段约 -26 LUFS（A=0.05），响亮段约 -12 LUFS（A=0.25）。
  return {
    quiet: writeToneWav(join(dir, 'tone-quiet.wav'), { seconds: 10, amplitude: 0.05 }),
    loud: writeToneWav(join(dir, 'tone-loud.wav'), { seconds: 10, amplitude: 0.25 }),
  };
}
