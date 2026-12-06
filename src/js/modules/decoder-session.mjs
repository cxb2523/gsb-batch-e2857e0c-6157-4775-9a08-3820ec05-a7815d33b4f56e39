/* Session lifecycle for streaming decoders running in a worker.
 *
 * A single worker lives across player stop/restart cycles.  This class makes
 * each start() a fully isolated session:
 *
 *   - receiving a new sessionId creates a fresh decoder and resets the
 *     playback buffer, so bytes/samples from a previous session can never
 *     bleed into a new one
 *   - decode results belonging to an abandoned session are discarded instead
 *     of entering the new session's scheduling queue
 *   - the "tail flush" timer is invalidated on session switch so a pending
 *     flush of old buffered samples cannot be posted into the new session
 *
 * It intentionally has no WASM/DOM dependencies so it can be unit-tested
 * with plain Node.  createDecoder() returns a decoder exposing
 * { ready, decode() }.  onFlush() receives decoded channel data.
 */
export class DecoderSession {
  _sessionId = 0;
  _decoder;
  _playbackBuffer;
  _createDecoder;
  _flushDelayMs;
  _flushTimeoutId = 0;

  constructor({ playbackBuffer, createDecoder, flushDelayMs = 100 }) {
    if (!playbackBuffer) throw Error('playbackBuffer is required');
    if (typeof createDecoder !== 'function') throw Error('createDecoder must be a function');

    this._playbackBuffer = playbackBuffer;
    this._createDecoder = createDecoder;
    this._flushDelayMs = flushDelayMs;
  }

  get sessionId() {
    return this._sessionId;
  }

  /* A message is stale when it carries an id older than the active session.
   * Relies on the main thread issuing strictly monotonic session ids.
   */
  isStale(newSessionId) {
    return this._sessionId !== 0 && newSessionId < this._sessionId;
  }

  /* Switch to a new session.  Old decoder/flush state is discarded before
   * the new decoder is created.  Resetting to the same session is a no-op.
   */
  setSession(newSessionId) {
    if (this._sessionId && this._sessionId === newSessionId) {
      return;
    }

    this._cancelScheduledFlush();
    this._sessionId = newSessionId;
    this._playbackBuffer.reset();

    // onDecode is bound to the session active when the decoder was created.
    // Decoders abandoned by a session switch can never write into the new
    // session's buffer through their callback.
    this._decoder = this._createDecoder(this._onDecodeForSession(newSessionId));
  }

  /* Decode bytes for the session given in the message.  Bytes arriving for
   * a stale session (e.g. a late message from an aborted download) are
   * dropped without touching the current decoder or playback buffer.
   */
  async decode({ bytes, sessionId }) {
    if (this._sessionId !== sessionId) {
      return;
    }

    const decoder = this._decoder;
    await decoder.ready;

    // re-check after the await: the session may have switched meanwhile
    if (this._sessionId !== sessionId || this._decoder !== decoder) {
      return;
    }

    decoder.decode(bytes);
  }

  _onDecodeForSession(sessionId) {
    return (samples) => {
      // Decoder recovers when it receives new files, and samplesDecoded is negative.
      // For cause, see https://github.com/AnthumChris/opus-stream-decoder/issues/7
      if (samples.samplesDecoded < 0) {
        return;
      }

      if (this._sessionId !== sessionId) {
        return;
      }

      this._playbackBuffer.add(samples);
      this._scheduleTailFlush();
    };
  }

  // No End of File is signaled from decoder. This ensures last bytes always flush
  _scheduleTailFlush() {
    this._cancelScheduledFlush();
    this._flushTimeoutId = setTimeout(_ => {
      this._flushTimeoutId = 0;
      if (this._sessionId) {
        this._playbackBuffer.flush();
      }
    }, this._flushDelayMs);
  }

  _cancelScheduledFlush() {
    if (this._flushTimeoutId) {
      clearTimeout(this._flushTimeoutId);
      this._flushTimeoutId = 0;
    }
  }
}
