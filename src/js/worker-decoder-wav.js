import MohayonaoWavDecoder from './MohayonaoWavDecoder.js';

/* The worker outlives player stop/restart cycles.  A new session gets a fresh
 * decoder so chunks from a previous WAV stream can never be interpreted using
 * the previous file's RIFF metadata/sample position.  Messages that arrive
 * late for an abandoned session (an id lower than the latest session seen) are
 * dropped here and never posted back, so they cannot enter the new session's
 * scheduling queue on the main thread.
 */
let decoder = new MohayonaoWavDecoder();
let sessionId = 0;

self.onmessage = event => {
  const { decode, sessionId: newSessionId } = event.data;
  if (!decode) {
    return;
  }

  // late message for an already-abandoned session: discard
  if (sessionId && newSessionId < sessionId) {
    return;
  }

  if (sessionId && sessionId !== newSessionId) {
    decoder = new MohayonaoWavDecoder();
  }
  sessionId = newSessionId;

  const decoded = decoder.decodeChunkSync(decode);
  self.postMessage(
    { decoded, sessionId },
    decoded.channelData.map(({ buffer }) => buffer)
  );
};
