import { BufferedStreamReader } from './buffered-stream-reader.mjs';

// Monotonic, non-zero session ids.  performance.now() ids could theoretically
// collide across rapid restart cycles and offered no ordering guarantee.
let nextSessionId = 1;

export class AudioStreamPlayer {
  // these shouldn't change once set
  _worker;
  _url;
  _readBufferSize

  // these are reset on every close()/session switch
  _sessionId             // null only when closed; prevents races between cancel/starts
  _audioCtx;             // Created/Closed when this player starts/stops audio
  _reader;
  _audioSrcNodes         // Used to fix Safari Bug https://github.com/AnthumChris/fetch-stream-audio/issues/1
  _totalTimeScheduled    // time scheduled of all AudioBuffers
  _playStartedAt         // audioContext.currentTime of first sched
  _abCreated;            // AudioBuffers created
  _abEnded;              // AudioBuffers played/ended
  _skips;                // audio skipping caused by slow download

  constructor(url, readBufferSize, decoderName) {
    switch (decoderName) {
      case 'PCM': this._worker =  new Worker('../worker-decoder-wav.js'); break;
      case 'OPUS': this._worker = new Worker('../worker-decoder-opus.js'); break;
      default: throw Error('Unsupported decoderName', decoderName);
    }

    this._worker.onerror = event => {
      if (this._sessionId) {
        this._updateState({ error: event.message });
      }
    };
    this._worker.onmessage = this._onWorkerMessage.bind(this);

    // pause for now
    // this._audioCtx.suspend().then(_ => console.log('audio paused'));

    this._url = url;
    this._readBufferSize = readBufferSize;
    this._reset();
  }

  _reset() {
    if (this._sessionId) {
      performance.clearMarks(this._downloadMarkKey(this._sessionId));
    }

    this._sessionId = null;
    this._audioCtx = null;
    this._reader = null;
    this._audioSrcNodes = [];
    this._totalTimeScheduled = 0;
    this._playStartedAt = 0;
    this._abCreated = 0;
    this._abEnded = 0;
    this._skips = 0;
  }

  /* Fully tears down the current session and makes every late callback a
   * no-op: the reader is aborted (detaching its callbacks), scheduled source
   * nodes are stopped/disconnected/detached, and the AudioContext is closed.
   * After this resolves, _sessionId is null and no state callback may fire.
   * Safe to call more than once.
   */
  async close() {
    const sessionId = this._sessionId;
    if (!sessionId) {
      return;
    }

    // Null the session immediately so callbacks already queued on the event
    // loop (late reads, worker messages, node onended) observe a closed player
    this._sessionId = null;

    const audioSrcNodes = this._audioSrcNodes;
    const reader = this._reader;
    const audioCtx = this._audioCtx;

    this._audioSrcNodes = [];
    this._reader = null;
    this._audioCtx = null;

    for (let node of audioSrcNodes) {
      node.onended = null;
      try {
        node.disconnect(audioCtx.destination);
        node.stop();
      } catch (e) { /* node may already have ended */ }
    }

    if (reader) {
      reader.abort();
    }

    if (audioCtx) {
      // suspend first so already-scheduled nodes stop sounding immediately
      audioCtx.suspend().catch(_ => {});
      try {
        await audioCtx.close();
      } catch (e) { /* context may already be closed */ }
    }

    performance.clearMarks(this._downloadMarkKey(sessionId));
    this._resetStateCounters();
  }

  start() {
    // A start() without an intervening close() must not leak the previous
    // context/reader.  close() nulls the session synchronously internally;
    // awaiting its AudioContext teardown keeps restart ordering deterministic.
    const starting = this._sessionId ? this.close() : Promise.resolve();

    return starting.then(_ => {
      const sessionId = nextSessionId++;
      this._sessionId = sessionId;
      this._resetStateCounters();

      performance.mark(this._downloadMarkKey(sessionId));
      this._audioCtx = new (window.AudioContext || window.webkitAudioContext)({ latencyHint: 'interactive' });
      const reader = new BufferedStreamReader(new Request(this._url), this._readBufferSize);
      reader.onRead = this._downloadProgress.bind(this);
      reader.onBufferFull = this._decode.bind(this);

      reader.read()
      .catch(e => {
        // AbortError is swallowed inside the reader; anything else is real,
        // but only if this session is still the active one.
        if (this._sessionId === sessionId) {
          this._updateState({ error: e.toString() });
        }
      });

      this._reader = reader;
      this.resume();
    });
  }

  pause() {
    if (!this._sessionId || !this._audioCtx) {
      return;
    }
    this._audioCtx.suspend().then(_ => this._updateState({ playState: 'paused'}));
  }
  resume() {
    if (!this._sessionId || !this._audioCtx) {
      return;
    }
    this._audioCtx.resume().then(_ => this._updateState({ playState: 'playing'}));
  }

  _resetStateCounters() {
    this._totalTimeScheduled = 0;
    this._playStartedAt = 0;
    this._abCreated = 0;
    this._abEnded = 0;
    this._skips = 0;
    this._audioSrcNodes = [];
  }

  _updateState(props) {
    // closed sessions must never trigger state callbacks (including from
    // promises resolving after close, e.g. suspend()/resume())
    if (!this._sessionId) {
      return;
    }

    const abState = !this._abCreated? {} : {
      abCreated: this._abCreated,
      abEnded: this._abEnded,
      abRemaining: this._abCreated - this._abEnded,
      skips: this._skips
    };
    const state = Object.assign(abState, props);
    if (this.onUpdateState) {
      this.onUpdateState(state);
    }
  }

  _decode({ bytes, done }) {
    const sessionId = this._sessionId;
    if (!sessionId) {
      return;
    }
    this._worker.postMessage({ decode: bytes.buffer, sessionId }, [bytes.buffer]);
  }

  // prevent race condition by checking sessionId
  _onWorkerMessage(event) {
    const {decoded, sessionId} = event.data;
    if (!decoded || !decoded.channelData) {
      return;
    }

    // Closed player or switched session: late decode results from an old
    // session are dropped and never enter the new session's schedule queue.
    if (!(this._sessionId && this._sessionId === sessionId)) {
      console.log("race condition detected for closed session");
      return;
    }

    this._schedulePlayback(decoded, sessionId);
  }

  _downloadProgress({ bytes, totalRead, totalBytes, done }) {
    const sessionId = this._sessionId;
    if (!sessionId) {
      return;
    }
    this._updateState({
      bytesRead: totalRead,
      bytesTotal: totalBytes,
      dlRate: totalRead*8 / (performance.now() - this._getDownloadStartTime(sessionId))
    });
    // console.log(done, (totalRead/totalBytes*100).toFixed(2) );
  }

  _downloadMarkKey(sessionId) {
    return `download-start-${sessionId}`;
  }
  _getDownloadStartTime(sessionId) {
    return performance.getEntriesByName(this._downloadMarkKey(sessionId))[0].startTime;
  }

  _schedulePlayback({channelData, length, numberOfChannels, sampleRate}, sessionId) {
    const audioCtx = this._audioCtx;
    const audioSrc = audioCtx.createBufferSource(),
          audioBuffer = audioCtx.createBuffer(numberOfChannels, length, sampleRate);

    audioSrc.onended = () => {
      // node.onended can fire after stop()/close(); only count it for the
      // session that scheduled it
      if (this._sessionId !== sessionId) {
        return;
      }
      this._audioSrcNodes.shift();
      this._abEnded++;
      this._updateState();
    };
    this._abCreated++;
    this._updateState();

    // adding also ensures onended callback is fired in Safari
    this._audioSrcNodes.push(audioSrc);

    // Use performant copyToChannel() if browser supports it
    for (let c=0; c<numberOfChannels; c++) {
      if (audioBuffer.copyToChannel) {
        audioBuffer.copyToChannel(channelData[c], c);
      } else {
        let toChannel = audioBuffer.getChannelData(c);
        for (let i=0; i<channelData[c].byteLength; i++) {
          toChannel[i] = channelData[c][i];
        }
      }
    }

    let startDelay = 0;
    // initialize first play position.  initial clipping/choppiness sometimes occurs and intentional start latency needed
    // read more: https://github.com/WebAudio/web-audio-api/issues/296#issuecomment-257100626
    if (!this._playStartedAt) {
      /* this clips in Firefox, plays */
      // const startDelay = audioCtx.baseLatency || (128 / audioCtx.sampleRate);

      /* this doesn't clip in Firefox (256 value), plays */
      // startDelay = this._audioCtx.baseLatency || (256 / this._audioCtx.sampleRate);

      // 100ms allows enough time for largest 60ms Opus frame to decode
      startDelay = 100 / 1000;

      /* this could be useful for firefox but outputLatency is about 250ms in FF. too long */
      // const startDelay = audioCtx.outputLatency || audioCtx.baseLatency || (128 / audioCtx.sampleRate);

      this._playStartedAt = audioCtx.currentTime + startDelay;
      this._updateState({ latency: performance.now() - this._getDownloadStartTime(sessionId) + startDelay*1000 });
    }

    audioSrc.buffer = audioBuffer;
    audioSrc.connect(audioCtx.destination);

    const startAt = this._playStartedAt + this._totalTimeScheduled;
    if (audioCtx.currentTime >= startAt) {
      this._skips++;
      this._updateState();
    }
    audioSrc.start(startAt);

    this._totalTimeScheduled+= audioBuffer.duration;
  }
}
