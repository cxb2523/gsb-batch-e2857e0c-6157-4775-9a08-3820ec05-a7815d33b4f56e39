import {
  CDGPlayer,
  HEIGHT,
  WIDTH,
  type CdgRenderContext,
} from '@cxing/media-parser-cdg';
import { createScopedLogger } from '@cxing/logger';
import {
  createLoader,
  type CdgLoader,
  LoaderError,
  type LoadedTrack,
  type LoadedTrackMediaKind,
  type LoaderInput,
  type LoaderOptions,
  loadInWorker,
} from '@cxing/media-loader';
import { createRenderer, type CdgRenderer } from './renderer.js';
import {
  createAudioEngine,
  type CdgAudioEngine,
  type PlayerAudioEngineMode,
} from './audio-engine.js';
import {
  MAX_PITCH_SEMITONES,
  MAX_SEEK_PERCENT,
  MAX_TEMPO,
  MAX_VOLUME,
  MIN_PITCH_SEMITONES,
  MIN_SEEK_PERCENT,
  MIN_TEMPO,
  MIN_VOLUME,
} from './utils/player.constants.js';
import {
  asMilliseconds,
  canElementPlayMimeType,
  clamp,
  createInitialState,
} from './utils/player.functions.js';

/** Playback lifecycle states for high-level player consumers. */
export type PlayerStatus =
  | 'idle'
  | 'loading'
  | 'ready'
  | 'playing'
  | 'paused'
  | 'error';

/** Snapshot of externally observable player state. */
export interface PlayerState {
  status: PlayerStatus;
  trackId: string | null;
  currentTimeMs: number;
  durationMs: number;
  volume: number;
  playbackRate: number;
  pitchSemitones: number;
}

/** Input options for load requests. */
export interface PlayerLoadOptions {
  input: LoaderInput;
  loaderOptions?: LoaderOptions;
  autoplay?: boolean;
}

/** Construction options for CdgPlayer runtime wrapper. */
export interface CdgPlayerOptions {
  canvas: HTMLCanvasElement;
  audio: HTMLAudioElement;
  video?: HTMLVideoElement;
  loader?: CdgLoader;
  debug?: boolean;
  renderMode?: 'auto' | 'main-thread' | 'worker';
  loadTransport?: 'auto' | 'main-thread' | 'worker';
  audioEngineMode?: PlayerAudioEngineMode;
}

/** Event detail payload for `statechange` events. */
export interface PlayerStateChangeDetail {
  previous: PlayerState;
  next: PlayerState;
}

/** Reason a load request was invalidated before it could finish. */
export type PlayerLoadAbortReason = 'superseded' | 'disposed';

/**
 * Rejection used to signal that a load never became (or stopped being) the
 * active request. It is a control-flow signal rather than a playback failure:
 * the player never enters `error` status and never emits an `error` event for
 * it, so callers can distinguish stale loads from genuine load failures.
 */
export class PlayerLoadAbortedError extends Error {
  readonly code = 'LOAD_ABORTED' as const;
  readonly abortReason: PlayerLoadAbortReason;

  constructor({ reason }: { reason: PlayerLoadAbortReason }) {
    super(
      reason === 'disposed'
        ? 'Load was aborted because the player was disposed.'
        : 'Load was aborted because a newer load request superseded it.',
    );
    this.name = 'PlayerLoadAbortedError';
    this.abortReason = reason;
  }
}

type CdgCorePlayerAsyncLoad = CDGPlayer & {
  loadAsync?: (args: { data: Uint8Array }) => Promise<CDGPlayer>;
};

/**
 * High-level karaoke player that orchestrates loading and audio playback.
 * CDG rendering/synchronization are enabled only when the loaded track includes
 * a graphics stream.
 */
export class CdgPlayer extends EventTarget {
  private readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D;
  private readonly audio: HTMLAudioElement;
  private readonly video: HTMLVideoElement | null;
  private readonly loader: CdgLoader;
  private readonly ownsLoader: boolean;
  private readonly logger: ReturnType<typeof createScopedLogger>;
  private readonly debug: boolean;
  private readonly loadTransport: 'auto' | 'main-thread' | 'worker';
  private readonly cdgPlayer: CDGPlayer;
  private readonly renderer: CdgRenderer;
  private readonly audioEngineMode: PlayerAudioEngineMode;
  private readonly audioEnginesByMedia = new Map<
    HTMLMediaElement,
    CdgAudioEngine
  >();

  private audioEngine: CdgAudioEngine;
  private activeMedia: HTMLMediaElement;
  private activeMediaKind: LoadedTrackMediaKind = 'audio';

  private state: PlayerState = createInitialState();
  private currentObjectUrl: string | null = null;
  private hasGraphicsTrack = false;

  /** Monotonic token identifying the most recently started load request. */
  private loadSequence = 0;
  /** Abort controller for the in-flight loader work of the current request. */
  private activeLoadController: AbortController | null = null;
  /** Set to true once {@link dispose} runs; blocks all late async writes. */
  private disposed = false;

  /**
   * Creates a player bound to canvas/audio elements and optional strategy overrides.
   */
  constructor({
    canvas,
    audio,
    video,
    loader,
    debug = false,
    renderMode = 'auto',
    loadTransport = 'auto',
    audioEngineMode = 'auto',
  }: CdgPlayerOptions) {
    super();
    this.canvas = canvas;
    this.audio = audio;
    this.video = video ?? null;
    this.debug = debug;
    this.logger = createScopedLogger({ scope: 'cdg-player', debug });
    this.loader = loader ?? createLoader({ debug });
    this.ownsLoader = !loader;
    this.loadTransport = loadTransport;
    this.audioEngineMode = audioEngineMode;
    this.activeMedia = this.audio;

    this.canvas.width = WIDTH;
    this.canvas.height = HEIGHT;

    const resolvedContext = this.canvas.getContext('2d');
    if (!resolvedContext) {
      throw new Error('Unable to create 2D context for karaoke player canvas.');
    }

    this.ctx = resolvedContext;
    this.ctx.imageSmoothingEnabled = false;

    this.renderer = createRenderer({
      mode: renderMode,
      canvas: this.canvas,
      ctx: this.ctx,
    });

    this.audioEngine = createAudioEngine({
      media: this.activeMedia,
      mode: audioEngineMode,
      debug,
    });
    this.audioEnginesByMedia.set(this.activeMedia, this.audioEngine);

    this.cdgPlayer = new CDGPlayer({
      afterRender: (renderContext: CdgRenderContext) => {
        this.renderer.render({ renderContext });
      },
    });

    this.audio.preload = 'auto';
    if (this.video) {
      this.video.preload = 'auto';
      this.video.controls = false;
      this.video.playsInline = true;
    }

    this.bindMediaListeners({ media: this.activeMedia });
  }

  /**
   * Returns immutable player state snapshot.
   */
  getState(): Readonly<PlayerState> {
    return this.state;
  }

  /**
   * Loads track assets and prepares playback for either karaoke (audio+graphics)
   * or audio-only content.
   *
   * Loads follow last-request-wins semantics: starting a new load invalidates
   * any request still in flight. Invalidated requests reject with a
   * {@link PlayerLoadAbortedError}, never mutate player state or allocated
   * resources, and never move the player into `error` status.
   */
  async load({
    input,
    loaderOptions,
    autoplay = false,
  }: PlayerLoadOptions): Promise<LoadedTrack> {
    const { requestId, signal } = this.beginLoadRequest();

    try {
      const useWorkerLoader = this.shouldUseWorkerLoader();
      this.logger.debug({
        message: 'load:transport-selected',
        useWorkerLoader,
        loadTransport: this.loadTransport,
      });
      let loadedTrack: LoadedTrack;
      const effectiveLoaderOptions: LoaderOptions = {
        ...(loaderOptions ?? {}),
        debug: loaderOptions?.debug ?? this.debug,
        requestId: `cdg-player-load-${requestId}`,
      };
      effectiveLoaderOptions.signal = signal;

      if (useWorkerLoader) {
        try {
          loadedTrack = await loadInWorker({
            input,
            options: effectiveLoaderOptions,
          });
          this.logger.debug({
            message: 'load:worker-success',
            trackId: loadedTrack.trackId,
            sourceSummary: loadedTrack.sourceSummary,
          });
        } catch (errorValue: unknown) {
          if (this.isRequestStale({ requestId })) {
            throw this.createStaleRequestError();
          }

          this.logger.debug({ message: 'load:worker-error', errorValue });
          if (!this.shouldFallbackToMainThreadLoad({ errorValue })) {
            throw errorValue;
          }

          this.logger.debug({ message: 'load:fallback-main-thread' });

          loadedTrack = await this.loader.load({
            input,
            options: effectiveLoaderOptions,
          });
          this.logger.debug({
            message: 'load:main-thread-success-after-fallback',
            trackId: loadedTrack.trackId,
            sourceSummary: loadedTrack.sourceSummary,
          });
        }
      } else {
        loadedTrack = await this.loader.load({
          input,
          options: effectiveLoaderOptions,
        });
        this.logger.debug({
          message: 'load:main-thread-success',
          trackId: loadedTrack.trackId,
          sourceSummary: loadedTrack.sourceSummary,
        });
      }

      if (this.isRequestStale({ requestId })) {
        throw this.createStaleRequestError();
      }

      await this.attachLoadedTrack({ loadedTrack, requestId });

      if (this.isRequestStale({ requestId })) {
        throw this.createStaleRequestError();
      }

      this.applyState({
        status: 'ready',
        trackId: loadedTrack.trackId,
      });

      if (autoplay) {
        await this.play();

        if (this.isRequestStale({ requestId })) {
          throw this.createStaleRequestError();
        }
      }

      this.logger.debug({
        message: 'load:ready',
        trackId: loadedTrack.trackId,
      });

      return loadedTrack;
    } catch (errorValue: unknown) {
      if (this.isRequestStale({ requestId })) {
        // Stale requests are expected control flow: surface a recognizable
        // rejection without touching state, the error event, or resources.
        this.logger.debug({
          message: 'load:aborted',
          requestId,
          disposed: this.disposed,
        });
        throw this.createStaleRequestError();
      }

      this.logger.error({ message: 'load:error', errorValue });
      this.applyState({ status: 'error' });
      this.dispatchEvent(new CustomEvent('error', { detail: { errorValue } }));
      throw errorValue;
    } finally {
      if (this.activeLoadController && this.loadSequence === requestId) {
        this.activeLoadController = null;
      }
    }
  }

  /**
   * Starts media playback and, when graphics exist, advances CDG frame playback.
   */
  async play(): Promise<void> {
    if (this.disposed) {
      return;
    }
    this.logger.debug({
      message: 'play:called',
      currentTime: this.activeMedia.currentTime,
      paused: this.activeMedia.paused,
      readyState: this.activeMedia.readyState,
      src: this.activeMedia.src,
      media: this.activeMedia,
    });
    try {
      await this.audioEngine.play();
      if (this.disposed) {
        return;
      }
      this.logger.debug({
        message: 'play:resolved',
        currentTime: this.activeMedia.currentTime,
        paused: this.activeMedia.paused,
        readyState: this.activeMedia.readyState,
        src: this.activeMedia.src,
        media: this.activeMedia,
      });
    } catch (err) {
      this.logger.debug({ message: 'play:error', errorValue: err });
    }
    if (this.disposed) {
      return;
    }
    if (this.hasGraphicsTrack) {
      this.cdgPlayer.play();
    }
    this.applyState({ status: 'playing' });
  }

  /**
   * Pauses media playback and, when graphics exist, pauses CDG frame playback.
   */
  pause(): void {
    if (this.disposed) {
      return;
    }
    this.audioEngine.pause();
    if (this.hasGraphicsTrack) {
      this.cdgPlayer.stop();
    }

    if (this.state.status !== 'error') {
      this.applyState({ status: 'paused' });
    }
  }

  /**
   * Stops playback and rewinds to beginning.
   */
  stop(): void {
    if (this.disposed) {
      return;
    }
    this.pause();
    this.audioEngine.stop();
    if (this.hasGraphicsTrack) {
      this.cdgPlayer.reset().render();
    }
    this.applyState({
      status: this.state.trackId ? 'ready' : 'idle',
      currentTimeMs: 0,
    });
  }

  /**
   * Seeks by percentage of track duration and re-syncs CDG timing when graphics
   * are present.
   */
  seek({ percentage }: { percentage: number }): void {
    if (this.disposed) {
      return;
    }
    if (
      !Number.isFinite(this.activeMedia.duration) ||
      this.activeMedia.duration <= 0
    ) {
      return;
    }

    const clampedPercentage = clamp({
      value: percentage,
      min: MIN_SEEK_PERCENT,
      max: MAX_SEEK_PERCENT,
    });
    const targetSeconds = (clampedPercentage / 100) * this.activeMedia.duration;
    this.activeMedia.currentTime = targetSeconds;
    if (this.hasGraphicsTrack) {
      this.cdgPlayer.sync({ ms: asMilliseconds({ seconds: targetSeconds }) });
    }
    this.applyState({
      currentTimeMs: asMilliseconds({ seconds: targetSeconds }),
    });
  }

  /**
   * Sets playback output volume.
   */
  setVolume({ value }: { value: number }): void {
    const nextVolume = clamp({
      value,
      min: MIN_VOLUME,
      max: MAX_VOLUME,
    });
    this.audioEngine.setVolume({ value: nextVolume });
    this.applyState({ volume: nextVolume });
  }

  /**
   * Backward-compatible alias for tempo adjustment.
   */
  setPlaybackRate({ value }: { value: number }): void {
    this.setTempo({ value });
  }

  /**
   * Sets tempo multiplier.
   */
  setTempo({ value }: { value: number }): void {
    const nextTempo = clamp({
      value,
      min: MIN_TEMPO,
      max: MAX_TEMPO,
    });
    this.audioEngine.setTempo({ value: nextTempo });
    this.applyState({ playbackRate: nextTempo });
  }

  /**
   * Sets key shift in semitones.
   */
  setPitchSemitones({ value }: { value: number }): void {
    const nextPitchSemitones = Math.round(
      clamp({
        value,
        min: MIN_PITCH_SEMITONES,
        max: MAX_PITCH_SEMITONES,
      }),
    );
    this.audioEngine.setPitchSemitones({ value: nextPitchSemitones });
    this.applyState({ pitchSemitones: nextPitchSemitones });
  }

  /**
   * Releases player resources and event listeners.
   */
  dispose(): void {
    // Mark disposal first so any load that settles afterwards is treated as
    // stale and cannot write state or allocate Object URLs.
    this.disposed = true;
    this.invalidateActiveLoad({ reason: 'disposed' });

    this.logger.debug({ message: 'dispose:start' });

    // Direct teardown: the public transport methods no-op once disposed.
    try {
      this.audioEngine.pause();
      this.audioEngine.stop();
    } catch (errorValue: unknown) {
      this.logger.debug({ message: 'dispose:audio-teardown-error', errorValue });
    }
    if (this.hasGraphicsTrack) {
      this.cdgPlayer.stop();
    }

    this.unbindMediaListeners({ media: this.activeMedia });
    this.releaseObjectUrl();
    this.detachMediaSource({ media: this.audio });
    if (this.video) {
      this.detachMediaSource({ media: this.video });
    }
    this.renderer.clear();

    if (this.ownsLoader) {
      this.logger.debug({ message: 'dispose:loader' });
      this.loader.dispose();
    }

    this.logger.debug({ message: 'dispose:renderer' });
    this.renderer.dispose();
    this.logger.debug({ message: 'dispose:audioEngine' });
    for (const engine of new Set(this.audioEnginesByMedia.values())) {
      engine.dispose();
    }
    this.audioEnginesByMedia.clear();
    this.logger.debug({ message: 'dispose:done' });
  }

  private async attachLoadedTrack({
    loadedTrack,
    requestId,
  }: {
    loadedTrack: LoadedTrack;
    requestId: number;
  }): Promise<void> {
    const resolvedMediaKind: LoadedTrackMediaKind =
      loadedTrack.mediaKind ?? 'audio';
    const resolvedMediaMimeType =
      loadedTrack.mediaMimeType ?? loadedTrack.audioMimeType;

    // Capture the element this request targets. All later cleanup must use
    // this local reference so a stale request never touches an element a
    // newer request has since taken over.
    const targetMedia = this.resolveMediaElementForTrack({ loadedTrack });
    if (this.activeMedia !== targetMedia) {
      const previousMedia = this.activeMedia;
      this.unbindMediaListeners({ media: previousMedia });
      this.activeMedia = targetMedia;

      const cachedEngine = this.audioEnginesByMedia.get(targetMedia);
      if (cachedEngine) {
        this.audioEngine = cachedEngine;
        this.logger.debug({
          message: 'audioEngine:reused',
          mode: this.audioEngine.mode,
          media: targetMedia,
        });
      } else {
        this.logger.debug({
          message: 'audioEngine:create',
          media: targetMedia,
        });
        this.audioEngine = createAudioEngine({
          media: targetMedia,
          mode: this.audioEngineMode,
          debug: this.debug,
        });
        this.audioEnginesByMedia.set(targetMedia, this.audioEngine);
        this.logger.debug({
          message: 'audioEngine:created',
          mode: this.audioEngine.mode,
          media: targetMedia,
        });
      }

      this.logger.debug({
        message: 'attachLoadedTrack:active-media-switched',
        src: targetMedia.src,
        paused: targetMedia.paused,
        readyState: targetMedia.readyState,
        media: targetMedia,
      });

      this.bindMediaListeners({ media: targetMedia });
      this.logger.debug({
        message: 'bindMediaListeners',
        media: targetMedia,
      });

      // Release any source the player previously set on the element we are
      // switching away from so audio and video never both hold a playable src.
      this.releaseObjectUrl();
      this.detachMediaSource({ media: previousMedia });
    }

    this.activeMediaKind = resolvedMediaKind;
    this.releaseObjectUrl();
    this.logger.debug({
      message: 'attach:start',
      trackId: loadedTrack.trackId,
      mediaKind: resolvedMediaKind,
      mediaMimeType: resolvedMediaMimeType,
      hasGraphics: loadedTrack.hasGraphics,
      cdgBytes: loadedTrack.cdgBytes?.byteLength ?? 0,
      audioBytes: loadedTrack.audioBuffer.byteLength,
    });

    this.hasGraphicsTrack =
      Boolean(loadedTrack.hasGraphics) && loadedTrack.cdgBytes !== null;

    if (this.hasGraphicsTrack && loadedTrack.cdgBytes) {
      const corePlayer = this.cdgPlayer as CdgCorePlayerAsyncLoad;
      if (typeof corePlayer.loadAsync === 'function') {
        this.logger.debug({ message: 'attach:core-loadAsync' });
        await corePlayer.loadAsync({ data: loadedTrack.cdgBytes });
      } else {
        this.logger.debug({ message: 'attach:core-load-sync' });
        this.cdgPlayer.load({ data: loadedTrack.cdgBytes });
      }

      if (this.isRequestStale({ requestId })) {
        return;
      }

      this.cdgPlayer.reset().render();
    } else {
      // No graphics stream for this track: reset CDG state and make sure no
      // lyric frame from the previous track remains on the visible canvas.
      this.cdgPlayer.reset();
      this.renderer.clear();
    }

    if (this.isRequestStale({ requestId })) {
      return;
    }

    const mediaBlob = new Blob([loadedTrack.audioBuffer], {
      type: resolvedMediaMimeType,
    });

    if (
      resolvedMediaKind === 'video' &&
      !canElementPlayMimeType({
        media: targetMedia,
        mimeType: resolvedMediaMimeType,
      })
    ) {
      throw new Error(
        `This browser cannot play ${resolvedMediaKind} format ${resolvedMediaMimeType}.`,
      );
    }

    const objectUrl = URL.createObjectURL(mediaBlob);
    this.currentObjectUrl = objectUrl;
    targetMedia.src = objectUrl;
    targetMedia.load();

    if (resolvedMediaKind === 'video') {
      await this.waitForMediaCanPlay({
        media: targetMedia,
        mediaKind: resolvedMediaKind,
      });

      if (this.isRequestStale({ requestId })) {
        // A newer request may already have taken over this element. Only undo
        // the binding this request created and revoke the URL it owns. If the
        // element has been rebound, the newer request owns the URL lifecycle.
        if (targetMedia.getAttribute('src') === objectUrl) {
          this.detachMediaSource({ media: targetMedia });
          URL.revokeObjectURL(objectUrl);
        }
        if (this.currentObjectUrl === objectUrl) {
          this.currentObjectUrl = null;
        }
        return;
      }
    }

    if (targetMedia === this.audio && this.video) {
      this.video.pause();
      this.detachMediaSource({ media: this.video });
    }

    if (targetMedia === this.video) {
      this.audio.pause();
      this.detachMediaSource({ media: this.audio });
    }

    this.logger.debug({
      message: 'attach:media-bound',
      mediaKind: this.activeMediaKind,
      objectUrl: this.currentObjectUrl,
    });
  }

  private releaseObjectUrl(): void {
    if (!this.currentObjectUrl) {
      return;
    }

    URL.revokeObjectURL(this.currentObjectUrl);
    this.currentObjectUrl = null;
  }

  /**
   * Removes a player-assigned source from a media element so it does not keep
   * a playable Object URL after a switch, stale load, or disposal.
   */
  private detachMediaSource({ media }: { media: HTMLMediaElement }): void {
    media.pause();
    media.removeAttribute('src');
    media.load();
  }

  /**
   * Starts a new load request, invalidating any request that is still in
   * flight. Returns the token that uniquely identifies this request and the
   * AbortSignal backing its loader work.
   */
  private beginLoadRequest(): { requestId: number; signal: AbortSignal } {
    const requestId = this.loadSequence + 1;
    this.loadSequence = requestId;
    this.invalidateActiveLoad({ reason: 'superseded' });
    const controller = new AbortController();
    this.activeLoadController = controller;

    this.applyState({ status: 'loading' });
    this.logger.debug({
      message: 'load:start',
      requestId,
      loadTransport: this.loadTransport,
    });

    return { requestId, signal: controller.signal };
  }

  /**
   * Aborts loader work backing the current in-flight request, if any.
   */
  private invalidateActiveLoad({
    reason,
  }: {
    reason: PlayerLoadAbortReason;
  }): void {
    const controller = this.activeLoadController;
    if (!controller) {
      return;
    }

    this.activeLoadController = null;
    if (!controller.signal.aborted) {
      controller.abort(
        new PlayerLoadAbortedError({ reason }),
      );
    }
  }

  /**
   * A request is stale when a newer load has started or the player was
   * disposed. Stale requests must never mutate player state or resources.
   */
  private isRequestStale({ requestId }: { requestId: number }): boolean {
    return this.disposed || requestId !== this.loadSequence;
  }

  private createStaleRequestError(): PlayerLoadAbortedError {
    return new PlayerLoadAbortedError({
      reason: this.disposed ? 'disposed' : 'superseded',
    });
  }

  private resolveMediaElementForTrack({
    loadedTrack,
  }: {
    loadedTrack: LoadedTrack;
  }): HTMLMediaElement {
    const resolvedMediaKind: LoadedTrackMediaKind =
      loadedTrack.mediaKind ?? 'audio';

    if (resolvedMediaKind === 'video') {
      if (!this.video) {
        throw new Error(
          'Loaded video media but no video element was provided to the player.',
        );
      }

      return this.video;
    }

    return this.audio;
  }

  private async waitForMediaCanPlay({
    media,
    mediaKind,
  }: {
    media: HTMLMediaElement;
    mediaKind: LoadedTrackMediaKind;
  }): Promise<void> {
    if (mediaKind === 'video' && media instanceof HTMLVideoElement) {
      await this.waitForVideoMetadata({ video: media });
      if (media.videoWidth <= 0 || media.videoHeight <= 0) {
        throw new Error('Video track could not be decoded by this browser.');
      }
    }

    if (media.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA) {
      return;
    }

    await new Promise<void>((resolve, reject) => {
      const onCanPlay = (): void => {
        cleanup();
        resolve();
      };

      const onError = (): void => {
        cleanup();
        reject(new Error(`Unable to load ${mediaKind} media in this browser.`));
      };

      const cleanup = (): void => {
        media.removeEventListener('canplay', onCanPlay);
        media.removeEventListener('error', onError);
      };

      media.addEventListener('canplay', onCanPlay, { once: true });
      media.addEventListener('error', onError, { once: true });
    });
  }

  private async waitForVideoMetadata({
    video,
  }: {
    video: HTMLVideoElement;
  }): Promise<void> {
    if (video.readyState >= HTMLMediaElement.HAVE_METADATA) {
      return;
    }

    await new Promise<void>((resolve, reject) => {
      const onLoadedMetadata = (): void => {
        cleanup();
        resolve();
      };

      const onError = (): void => {
        cleanup();
        reject(new Error('Unable to read video metadata in this browser.'));
      };

      const cleanup = (): void => {
        video.removeEventListener('loadedmetadata', onLoadedMetadata);
        video.removeEventListener('error', onError);
      };

      video.addEventListener('loadedmetadata', onLoadedMetadata, {
        once: true,
      });
      video.addEventListener('error', onError, { once: true });
    });
  }

  private bindMediaListeners({ media }: { media: HTMLMediaElement }): void {
    this.logger.debug({ message: 'bindMediaListeners', media });
    media.addEventListener('timeupdate', this.handleTimeUpdate);
    media.addEventListener('play', this.handlePlay);
    media.addEventListener('pause', this.handlePause);
    media.addEventListener('ended', this.handleEnded);
    this.logger.debug({
      message: 'bindMediaListeners:attached',
      listeners: ['timeupdate', 'play', 'pause', 'ended'],
      media,
    });
  }

  private unbindMediaListeners({ media }: { media: HTMLMediaElement }): void {
    this.logger.debug({ message: 'unbindMediaListeners', media });
    media.removeEventListener('timeupdate', this.handleTimeUpdate);
    media.removeEventListener('play', this.handlePlay);
    media.removeEventListener('pause', this.handlePause);
    media.removeEventListener('ended', this.handleEnded);
    this.logger.debug({
      message: 'unbindMediaListeners:detached',
      listeners: ['timeupdate', 'play', 'pause', 'ended'],
      media,
    });
  }

  private shouldUseWorkerLoader(): boolean {
    if (this.loadTransport === 'main-thread') {
      return false;
    }

    if (this.loadTransport === 'worker') {
      return true;
    }

    if (!this.ownsLoader) {
      return false;
    }

    return typeof Worker === 'function';
  }

  private shouldFallbackToMainThreadLoad({
    errorValue,
  }: {
    errorValue: unknown;
  }): boolean {
    if (this.loadTransport !== 'auto' || !this.ownsLoader) {
      return false;
    }

    if (!(errorValue instanceof LoaderError)) {
      return true;
    }

    const loaderError = errorValue as LoaderError;
    return loaderError.code === 'INTERNAL' || loaderError.code === 'ABORTED';
  }

  private applyState(nextStatePatch: Partial<PlayerState>): void {
    if (this.disposed) {
      return;
    }

    const previous = this.state;
    const next = { ...previous, ...nextStatePatch };
    this.state = next;

    // `statechange` is the primary external state notification contract.
    this.dispatchEvent(
      new CustomEvent<PlayerStateChangeDetail>('statechange', {
        detail: {
          previous,
          next,
        },
      }),
    );
  }

  private handleTimeUpdate = (): void => {
    if (this.disposed) {
      return;
    }
    const timeMs = asMilliseconds({ seconds: this.activeMedia.currentTime });
    const durationMs = asMilliseconds({ seconds: this.activeMedia.duration });
    // Audio timeline is always tracked; CDG sync is only needed when graphics exist.
    if (this.hasGraphicsTrack) {
      this.cdgPlayer.sync({ ms: timeMs });
    }
    this.applyState({ currentTimeMs: timeMs, durationMs });
  };

  private handlePlay = (): void => {
    if (this.disposed) {
      return;
    }
    this.logger.debug({
      message: 'handlePlay',
      currentTime: this.activeMedia.currentTime,
      media: this.activeMedia,
    });
    if (this.hasGraphicsTrack) {
      this.cdgPlayer.play();
    }
    this.applyState({ status: 'playing' });
  };

  private handlePause = (): void => {
    if (this.disposed) {
      return;
    }
    this.logger.debug({
      message: 'handlePause',
      currentTime: this.activeMedia.currentTime,
      media: this.activeMedia,
    });
    if (this.hasGraphicsTrack) {
      this.cdgPlayer.stop();
    }
    if (this.state.status !== 'error' && this.state.status !== 'idle') {
      this.applyState({ status: 'paused' });
    }
  };

  private handleEnded = (): void => {
    if (this.disposed) {
      return;
    }
    this.logger.debug({
      message: 'handleEnded',
      currentTime: this.activeMedia.currentTime,
      media: this.activeMedia,
    });
    if (this.hasGraphicsTrack) {
      this.cdgPlayer.stop();
    }
    this.applyState({ status: 'ready', currentTimeMs: 0 });
  };
}

/**
 * Factory helper for constructing a CdgPlayer from named options.
 */
export const createPlayer = ({
  options,
}: {
  options: CdgPlayerOptions;
}): CdgPlayer => new CdgPlayer(options);
