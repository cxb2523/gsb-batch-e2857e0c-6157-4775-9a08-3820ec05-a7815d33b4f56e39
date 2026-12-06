import { OpusStreamDecoder } from 'opus-stream-decoder';
import { DecodedAudioPlaybackBuffer } from './modules/decoded-audio-playback-buffer.mjs';
import { DecoderSession } from './modules/decoder-session.mjs';

// Every posted flush is tagged with the session that produced it so the main
// thread can discard flushes from abandoned sessions.  onFlush itself only
// runs for the active session (see DecoderSession), but the tag is captured
// at flush time as defense in depth.
const playbackBuffer = new DecodedAudioPlaybackBuffer({
  onFlush: ({ left, right }) => {
    const decoded = {
      channelData: [left, right],
      length: left.length,
      numberOfChannels: 2,
      sampleRate: 48000
    };

    self.postMessage(
      { decoded, sessionId: decoderSession.sessionId },
      [
        decoded.channelData[0].buffer,
        decoded.channelData[1].buffer
      ]
    );
  }
});

const decoderSession = new DecoderSession({
  playbackBuffer,
  // A brand-new decoder is created for every session so no state from a
  // previous stream (header parsing, internal sample history) survives.
  createDecoder: onDecode => new OpusStreamDecoder({ onDecode })
});

self.onmessage = async (evt) => {
  const { decode, sessionId } = evt.data;
  if (!decode) {
    return;
  }

  // Late bytes from an already-abandoned session are dropped in the worker and
  // never reach a decoder or the playback buffer.  The main thread still tags
  // and re-checks every flush as a second line of defense.
  if (decoderSession.isStale(sessionId)) {
    return;
  }

  // Resets decoder + playback buffer and cancels any pending tail flush from
  // a previous session before any new bytes are decoded.
  decoderSession.setSession(sessionId);
  await decoderSession.decode({ bytes: new Uint8Array(decode), sessionId });
};
