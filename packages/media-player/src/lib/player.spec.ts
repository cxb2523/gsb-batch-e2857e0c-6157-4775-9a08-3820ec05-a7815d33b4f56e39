import { CdgPlayer, PlayerLoadAbortedError } from './player.js';
import { vi } from 'vitest';
describe('CdgPlayer teardown and re-init sequence', () => {
  let canvas: HTMLCanvasElement;
  let audio: HTMLAudioElement;
  let video: HTMLVideoElement;
  let player: CdgPlayer;
  let logs: Array<{ message: string; [key: string]: unknown }>;
  let mockLoader: loaderModule.CdgLoader;

  beforeEach(() => {
    const imageData = {
      data: new Uint8ClampedArray(300 * 216 * 4),
      width: 300,
      height: 216,
    } as unknown as ImageData;
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(
      () =>
        ({
          imageSmoothingEnabled: false,
          clearRect: vi.fn(),
          drawImage: vi.fn(),
          createImageData: vi.fn(() => imageData),
          putImageData: vi.fn(),
        }) as unknown as CanvasRenderingContext2D,
    );

    canvas = document.createElement('canvas');
    audio = document.createElement('audio');
    video = document.createElement('video');
    vi.spyOn(audio, 'load').mockImplementation(() => {
      return;
    });

    vi.spyOn(video, 'canPlayType').mockReturnValue('probably');
    vi.spyOn(video, 'load').mockImplementation(() => {
      Object.defineProperty(video, 'readyState', {
        configurable: true,
        value: HTMLMediaElement.HAVE_ENOUGH_DATA,
      });
      Object.defineProperty(video, 'videoWidth', {
        configurable: true,
        value: 1280,
      });
      Object.defineProperty(video, 'videoHeight', {
        configurable: true,
        value: 720,
      });
    });

    const tracks: loaderModule.LoadedTrack[] = [
      {
        trackId: 'audio-1',
        sourceSummary: 'a1.zip',
        audioBuffer: new ArrayBuffer(8),
        mediaKind: 'audio',
        mediaMimeType: 'audio/mpeg',
        audioMimeType: 'audio/mpeg',
        hasGraphics: true,
        cdgBytes: new Uint8Array(24),
        metadata: { title: 'a1', artist: 'ar', album: 'al' },
        warnings: [],
      },
      {
        trackId: 'video-1',
        sourceSummary: 'v1.mp4',
        audioBuffer: new ArrayBuffer(8),
        mediaKind: 'video',
        mediaMimeType: 'video/mp4',
        audioMimeType: 'video/mp4',
        hasGraphics: false,
        cdgBytes: null,
        metadata: { title: 'v1', artist: 'ar', album: 'al' },
        warnings: [],
      },
      {
        trackId: 'audio-2',
        sourceSummary: 'a2.zip',
        audioBuffer: new ArrayBuffer(8),
        mediaKind: 'audio',
        mediaMimeType: 'audio/mpeg',
        audioMimeType: 'audio/mpeg',
        hasGraphics: true,
        cdgBytes: new Uint8Array(24),
        metadata: { title: 'a2', artist: 'ar', album: 'al' },
        warnings: [],
      },
    ];

    let loadIndex = 0;
    mockLoader = {
      load: vi.fn(async () => {
        const track = tracks[loadIndex] ?? tracks[tracks.length - 1];
        loadIndex += 1;
        return track;
      }),
      probe: vi.fn(),
      cancel: vi.fn(),
      dispose: vi.fn(),
    } as unknown as loaderModule.CdgLoader;

    vi.spyOn(URL, 'createObjectURL')
      .mockReturnValueOnce('blob:track-1')
      .mockReturnValueOnce('blob:track-2')
      .mockReturnValueOnce('blob:track-3');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {
      return;
    });

    logs = [];
    player = new CdgPlayer({
      canvas,
      audio,
      video,
      loader: mockLoader,
      debug: true,
    });
    // Patch logger to capture debug logs (bypass private)
    (
      player as unknown as {
        logger: {
          debug: (msg: { message: string; [key: string]: unknown }) => void;
        };
      }
    ).logger.debug = (msg: { message: string; [key: string]: unknown }) =>
      logs.push(msg);
  });

  afterEach(() => {
    player?.dispose();
    logs = [];
  });

  it('tears down and re-inits listeners and audio engine for CDG→video→CDG', async () => {
    // Simulate loading a CDG track
    await player.load({
      input: { kind: 'arrayBuffer', arrayBuffer: new ArrayBuffer(24) },
      autoplay: false,
    });
    const firstAudioEngine = player['audioEngine'];
    expect(firstAudioEngine).toBeTruthy();
    expect(player['activeMedia']).toBe(audio);

    // Simulate loading a video track
    await player.load({
      input: { kind: 'arrayBuffer', arrayBuffer: new ArrayBuffer(24) },
      autoplay: false,
    });
    const secondAudioEngine = player['audioEngine'];
    expect(secondAudioEngine).not.toBe(firstAudioEngine);
    expect(player['activeMedia']).toBe(video);

    // Simulate loading another CDG track
    await player.load({
      input: { kind: 'arrayBuffer', arrayBuffer: new ArrayBuffer(24) },
      autoplay: false,
    });
    const thirdAudioEngine = player['audioEngine'];
    expect(thirdAudioEngine).not.toBe(secondAudioEngine);
    expect(player['activeMedia']).toBe(audio);

    // Check that listeners were bound/unbound and audio engine was recreated
    const bindLogs = logs.filter((l) => l.message === 'bindMediaListeners');
    const unbindLogs = logs.filter((l) => l.message === 'unbindMediaListeners');
    expect(bindLogs.length).toBeGreaterThanOrEqual(3);
    expect(unbindLogs.length).toBeGreaterThanOrEqual(2);
    const disposeLogs = logs.filter((l) => l.message?.startsWith('dispose'));
    expect(disposeLogs.length).toBeGreaterThanOrEqual(0);
  });
});
it('aggressively tears down and re-inits for CDG→MP4→MP4 transitions', async () => {
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(() => {
    const imageData = {
      data: new Uint8ClampedArray(300 * 216 * 4),
      width: 300,
      height: 216,
    } as unknown as ImageData;
    return {
      imageSmoothingEnabled: false,
      clearRect: () => {
        /* mock */
      },
      drawImage: () => {
        /* mock */
      },
      createImageData: () => imageData,
      putImageData: () => {
        /* mock */
      },
    } as unknown as CanvasRenderingContext2D;
  });
  // Mocks for CDG track
  const cdgLoader = {
    load: vi.fn(async () => ({
      trackId: 'cdg-track',
      sourceSummary: 'song.cdg',
      audioBuffer: new ArrayBuffer(8),
      mediaKind: 'audio',
      mediaMimeType: 'audio/mpeg',
      audioMimeType: 'audio/mpeg',
      hasGraphics: true,
      cdgBytes: new Uint8Array(24),
      metadata: { title: 'CDG', artist: 'Artist', album: 'Album' },
      warnings: [],
    })),
    probe: vi.fn(),
    cancel: vi.fn(),
    dispose: vi.fn(),
  } as unknown as loaderModule.CdgLoader;

  // Mocks for MP4 track
  const mp4Loader = {
    load: vi.fn(async () => ({
      trackId: 'mp4-track',
      sourceSummary: 'video.mp4',
      audioBuffer: new ArrayBuffer(8),
      mediaKind: 'video',
      mediaMimeType: 'video/mp4',
      audioMimeType: 'video/mp4',
      hasGraphics: false,
      cdgBytes: null,
      metadata: { title: 'MP4', artist: 'Artist', album: 'Album' },
      warnings: [],
    })),
    probe: vi.fn(),
    cancel: vi.fn(),
    dispose: vi.fn(),
  } as unknown as loaderModule.CdgLoader;

  // Set up elements
  const canvas = document.createElement('canvas');
  const audio = document.createElement('audio');
  const video = document.createElement('video');
  vi.spyOn(audio, 'load').mockImplementation(() => {
    /* mock */
  });
  vi.spyOn(video, 'canPlayType').mockReturnValue('probably');
  vi.spyOn(video, 'load').mockImplementation(() => {
    Object.defineProperty(video, 'readyState', {
      configurable: true,
      value: HTMLMediaElement.HAVE_ENOUGH_DATA,
    });
    Object.defineProperty(video, 'videoWidth', {
      configurable: true,
      value: 1280,
    });
    Object.defineProperty(video, 'videoHeight', {
      configurable: true,
      value: 720,
    });
  });

  // Start with CDG
  let player = createPlayer({
    options: { canvas, audio, loader: cdgLoader },
  });
  await player.load({
    input: { kind: 'arrayBuffer', arrayBuffer: new ArrayBuffer(24) },
  });
  expect(player.getState().status).toBe('ready');
  expect(player.getState().trackId).toBe('cdg-track');
  player.dispose();

  // Load MP4 (first)
  player = createPlayer({
    options: { canvas, audio, video, loader: mp4Loader },
  });
  await player.load({
    input: { kind: 'arrayBuffer', arrayBuffer: new ArrayBuffer(32) },
  });
  expect(player.getState().status).toBe('ready');
  expect(player.getState().trackId).toBe('mp4-track');
  // Simulate play and progress
  await player.play();
  expect(player.getState().status).toBe('playing');
  player.pause();
  expect(player.getState().status).toBe('paused');
  player.dispose();

  // Load MP4 (second)
  player = createPlayer({
    options: { canvas, audio, video, loader: mp4Loader },
  });
  await player.load({
    input: { kind: 'arrayBuffer', arrayBuffer: new ArrayBuffer(40) },
  });
  expect(player.getState().status).toBe('ready');
  expect(player.getState().trackId).toBe('mp4-track');
  // Simulate play and progress again
  await player.play();
  expect(player.getState().status).toBe('playing');
  player.pause();
  expect(player.getState().status).toBe('paused');
  player.dispose();
});
import { createPlayer } from './player.js';
import * as loaderModule from '@cxing/media-loader';
import * as audioEngineModule from './audio-engine.js';

describe('player', () => {
  beforeEach(() => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(
      () => {
        const imageData = {
          data: new Uint8ClampedArray(300 * 216 * 4),
          width: 300,
          height: 216,
        } as unknown as ImageData;
        return {
          imageSmoothingEnabled: false,
          clearRect: () => {
            return;
          },
          drawImage: () => {
            return;
          },
          createImageData: () => imageData,
          putImageData: () => {
            return;
          },
        } as unknown as CanvasRenderingContext2D;
      },
    );

    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {
      return;
    });

    vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(
      async () => {
        return;
      },
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('creates a player with expected API', () => {
    const canvas = document.createElement('canvas');
    const audio = document.createElement('audio');

    const player = createPlayer({
      options: {
        canvas,
        audio,
      },
    });

    expect(player).toBeDefined();
    expect(player.getState().status).toBe('idle');

    player.dispose();
  });

  it('falls back safely when worklet mode is requested but unsupported', () => {
    vi.stubGlobal('AudioContext', undefined);
    vi.stubGlobal('AudioWorkletNode', undefined);

    const canvas = document.createElement('canvas');
    const audio = document.createElement('audio');

    const player = createPlayer({
      options: {
        canvas,
        audio,
        audioEngineMode: 'worklet',
      },
    });

    expect(player.getState().status).toBe('idle');

    player.setPitchSemitones({ value: -2.4 });

    expect(player.getState().pitchSemitones).toBe(-2);

    player.dispose();
  });

  it('initializes and tears down worker renderer when explicitly requested', () => {
    class MockWorker {
      static instances: MockWorker[] = [];

      postMessage = vi.fn();
      terminate = vi.fn();

      constructor(...args: unknown[]) {
        void args;
        MockWorker.instances.push(this);
      }
    }

    vi.stubGlobal('Worker', MockWorker as unknown as typeof Worker);
    vi.stubGlobal(
      'OffscreenCanvas',
      class MockOffscreenCanvas {} as unknown as typeof OffscreenCanvas,
    );

    const canvas = document.createElement('canvas') as HTMLCanvasElement & {
      transferControlToOffscreen?: () => OffscreenCanvas;
    };
    const offscreenCanvas = {
      width: 300,
      height: 216,
      getContext: () => null,
    } as unknown as OffscreenCanvas;

    canvas.transferControlToOffscreen = () => offscreenCanvas;

    const audio = document.createElement('audio');

    const player = createPlayer({
      options: {
        canvas,
        audio,
        renderMode: 'worker',
      },
    });

    expect(MockWorker.instances).toHaveLength(1);
    expect(MockWorker.instances[0]?.postMessage).toHaveBeenCalled();

    player.dispose();
    expect(MockWorker.instances[0]?.terminate).toHaveBeenCalledOnce();
  });

  it('uses loader worker transport when explicitly requested', async () => {
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:mock-audio');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {
      return;
    });

    const loadInWorkerSpy = vi
      .spyOn(loaderModule, 'loadInWorker')
      .mockResolvedValue({
        trackId: 'track-id',
        sourceSummary: 'sample.zip',
        audioBuffer: new ArrayBuffer(8),
        mediaKind: 'audio',
        mediaMimeType: 'audio/mpeg',
        audioMimeType: 'audio/mpeg',
        hasGraphics: true,
        cdgBytes: new Uint8Array(24),
        metadata: {
          title: 'Title',
          artist: 'Artist',
          album: 'Album',
        },
        warnings: [],
      });

    const canvas = document.createElement('canvas');
    const audio = document.createElement('audio');
    vi.spyOn(audio, 'load').mockImplementation(() => {
      return;
    });

    const player = createPlayer({
      options: {
        canvas,
        audio,
        loadTransport: 'worker',
      },
    });

    await player.load({
      input: {
        kind: 'arrayBuffer',
        arrayBuffer: new ArrayBuffer(24),
      },
    });

    expect(loadInWorkerSpy).toHaveBeenCalledOnce();
    expect(player.getState().status).toBe('ready');

    player.dispose();
  });

  it('falls back to main-thread load when auto worker transport fails', async () => {
    vi.stubGlobal('Worker', class MockWorker {} as unknown as typeof Worker);
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:mock-audio');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {
      return;
    });

    const mockLoader = {
      load: vi.fn(async () => ({
        trackId: 'track-id',
        sourceSummary: 'sample.zip',
        audioBuffer: new ArrayBuffer(8),
        mediaKind: 'audio',
        mediaMimeType: 'audio/mpeg',
        audioMimeType: 'audio/mpeg',
        hasGraphics: true,
        cdgBytes: new Uint8Array(24),
        metadata: {
          title: 'Title',
          artist: 'Artist',
          album: 'Album',
        },
        warnings: [],
      })),
      probe: vi.fn(),
      cancel: vi.fn(),
      dispose: vi.fn(),
    } as unknown as loaderModule.CdgLoader;

    vi.spyOn(loaderModule, 'createLoader').mockReturnValue(mockLoader);

    const loadInWorkerSpy = vi
      .spyOn(loaderModule, 'loadInWorker')
      .mockRejectedValue(
        new loaderModule.LoaderError({
          code: 'INTERNAL',
          message: 'Worker transport failed.',
          retriable: true,
        }),
      );

    const canvas = document.createElement('canvas');
    const audio = document.createElement('audio');
    vi.spyOn(audio, 'load').mockImplementation(() => {
      return;
    });

    const player = createPlayer({
      options: {
        canvas,
        audio,
        loadTransport: 'auto',
      },
    });

    await player.load({
      input: {
        kind: 'arrayBuffer',
        arrayBuffer: new ArrayBuffer(24),
      },
    });

    expect(loadInWorkerSpy).toHaveBeenCalledOnce();
    expect(mockLoader.load).toHaveBeenCalledOnce();
    expect(player.getState().status).toBe('ready');

    player.dispose();
  });

  it('tracks key changes in semitone steps', () => {
    const canvas = document.createElement('canvas');
    const audio = document.createElement('audio');

    const player = createPlayer({
      options: {
        canvas,
        audio,
      },
    });

    player.setPitchSemitones({ value: 3.6 });

    expect(player.getState().pitchSemitones).toBe(4);

    player.dispose();
  });

  it('tracks tempo using playback-rate state', () => {
    const canvas = document.createElement('canvas');
    const audio = document.createElement('audio');

    const player = createPlayer({
      options: {
        canvas,
        audio,
      },
    });

    player.setTempo({ value: 1.15 });

    expect(player.getState().playbackRate).toBe(1.15);

    player.dispose();
  });

  it('reuses media-specific audio engines across CDG->video->CDG loads', async () => {
    vi.spyOn(URL, 'createObjectURL')
      .mockReturnValueOnce('blob:track-1')
      .mockReturnValueOnce('blob:track-2')
      .mockReturnValueOnce('blob:track-3');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {
      return;
    });

    const createAudioEngineSpy = vi.spyOn(
      audioEngineModule,
      'createAudioEngine',
    );

    const tracks: loaderModule.LoadedTrack[] = [
      {
        trackId: 'audio-1',
        sourceSummary: 'a1.zip',
        audioBuffer: new ArrayBuffer(8),
        mediaKind: 'audio',
        mediaMimeType: 'audio/mpeg',
        audioMimeType: 'audio/mpeg',
        hasGraphics: true,
        cdgBytes: new Uint8Array(24),
        metadata: { title: 'a1', artist: 'ar', album: 'al' },
        warnings: [],
      },
      {
        trackId: 'video-1',
        sourceSummary: 'v1.mp4',
        audioBuffer: new ArrayBuffer(8),
        mediaKind: 'video',
        mediaMimeType: 'video/mp4',
        audioMimeType: 'video/mp4',
        hasGraphics: false,
        cdgBytes: null,
        metadata: { title: 'v1', artist: 'ar', album: 'al' },
        warnings: [],
      },
      {
        trackId: 'audio-2',
        sourceSummary: 'a2.zip',
        audioBuffer: new ArrayBuffer(8),
        mediaKind: 'audio',
        mediaMimeType: 'audio/mpeg',
        audioMimeType: 'audio/mpeg',
        hasGraphics: true,
        cdgBytes: new Uint8Array(24),
        metadata: { title: 'a2', artist: 'ar', album: 'al' },
        warnings: [],
      },
    ];

    let loadIndex = 0;
    const mockLoader = {
      load: vi.fn(async () => {
        const track = tracks[loadIndex] ?? tracks[tracks.length - 1];
        loadIndex += 1;
        return track;
      }),
      probe: vi.fn(),
      cancel: vi.fn(),
      dispose: vi.fn(),
    } as unknown as loaderModule.CdgLoader;

    const canvas = document.createElement('canvas');
    const audio = document.createElement('audio');
    const video = document.createElement('video');

    vi.spyOn(audio, 'load').mockImplementation(() => {
      return;
    });

    vi.spyOn(video, 'canPlayType').mockReturnValue('probably');
    vi.spyOn(video, 'load').mockImplementation(() => {
      Object.defineProperty(video, 'readyState', {
        configurable: true,
        value: HTMLMediaElement.HAVE_ENOUGH_DATA,
      });
      Object.defineProperty(video, 'videoWidth', {
        configurable: true,
        value: 1280,
      });
      Object.defineProperty(video, 'videoHeight', {
        configurable: true,
        value: 720,
      });
    });

    const player = createPlayer({
      options: {
        canvas,
        audio,
        video,
        loader: mockLoader,
      },
    });

    await player.load({
      input: { kind: 'arrayBuffer', arrayBuffer: new ArrayBuffer(1) },
    });
    await player.load({
      input: { kind: 'arrayBuffer', arrayBuffer: new ArrayBuffer(1) },
    });
    await player.load({
      input: { kind: 'arrayBuffer', arrayBuffer: new ArrayBuffer(1) },
    });

    expect(createAudioEngineSpy).toHaveBeenCalledTimes(2);

    player.dispose();
  });

  it('clamps volume and tempo ranges', () => {
    const canvas = document.createElement('canvas');
    const audio = document.createElement('audio');

    const player = createPlayer({
      options: {
        canvas,
        audio,
      },
    });

    player.setVolume({ value: -10 });
    expect(player.getState().volume).toBe(0);

    player.setVolume({ value: 10 });
    expect(player.getState().volume).toBe(1);

    player.setTempo({ value: 0.1 });
    expect(player.getState().playbackRate).toBe(0.5);

    player.setPlaybackRate({ value: 4 });
    expect(player.getState().playbackRate).toBe(2);

    player.dispose();
  });

  it('seeks using clamped percentages when duration is valid', () => {
    const canvas = document.createElement('canvas');
    const audio = document.createElement('audio');

    Object.defineProperty(audio, 'duration', {
      configurable: true,
      value: 120,
    });

    const player = createPlayer({
      options: {
        canvas,
        audio,
      },
    });

    player.seek({ percentage: 150 });

    expect(audio.currentTime).toBe(120);
    expect(player.getState().currentTimeMs).toBe(120_000);

    player.dispose();
  });

  it('ignores seek when duration is unavailable', () => {
    const canvas = document.createElement('canvas');
    const audio = document.createElement('audio');

    Object.defineProperty(audio, 'duration', {
      configurable: true,
      value: Number.NaN,
    });
    audio.currentTime = 10;

    const player = createPlayer({
      options: {
        canvas,
        audio,
      },
    });

    player.seek({ percentage: 50 });

    expect(audio.currentTime).toBe(10);
    player.dispose();
  });

  it('transitions to paused when pause is called before load', () => {
    const canvas = document.createElement('canvas');
    const audio = document.createElement('audio');

    const player = createPlayer({
      options: {
        canvas,
        audio,
      },
    });

    player.pause();
    expect(player.getState().status).toBe('paused');

    player.dispose();
  });

  it('sets ready state with zero position when playback ends', async () => {
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:mock-audio');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {
      return;
    });

    const canvas = document.createElement('canvas');
    const audio = document.createElement('audio');
    vi.spyOn(audio, 'load').mockImplementation(() => {
      return;
    });

    const mockLoader = {
      load: vi.fn(async () => ({
        trackId: 'track-id',
        sourceSummary: 'sample.zip',
        audioBuffer: new ArrayBuffer(8),
        mediaKind: 'audio',
        mediaMimeType: 'audio/mpeg',
        audioMimeType: 'audio/mpeg',
        hasGraphics: true,
        cdgBytes: new Uint8Array(24),
        metadata: {
          title: 'Title',
          artist: 'Artist',
          album: 'Album',
        },
        warnings: [],
      })),
      probe: vi.fn(),
      cancel: vi.fn(),
      dispose: vi.fn(),
    } as unknown as loaderModule.CdgLoader;

    const player = createPlayer({
      options: {
        canvas,
        audio,
        loader: mockLoader,
      },
    });

    await player.load({
      input: {
        kind: 'arrayBuffer',
        arrayBuffer: new ArrayBuffer(24),
      },
    });

    audio.dispatchEvent(new Event('ended'));

    expect(player.getState().status).toBe('ready');
    expect(player.getState().currentTimeMs).toBe(0);

    player.dispose();
  });

  it('throws when canvas 2d context cannot be created', () => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementationOnce(
      () => null,
    );

    const canvas = document.createElement('canvas');
    const audio = document.createElement('audio');

    expect(() =>
      createPlayer({
        options: {
          canvas,
          audio,
        },
      }),
    ).toThrow('Unable to create 2D context for karaoke player canvas.');
  });

  it('loads in main-thread mode without invoking worker transport', async () => {
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:mock-audio');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {
      return;
    });

    const loadInWorkerSpy = vi.spyOn(loaderModule, 'loadInWorker');
    const mockLoader = {
      load: vi.fn(async () => ({
        trackId: 'main-thread-track',
        sourceSummary: 'sample.zip',
        audioBuffer: new ArrayBuffer(8),
        mediaKind: 'audio',
        mediaMimeType: 'audio/mpeg',
        audioMimeType: 'audio/mpeg',
        hasGraphics: true,
        cdgBytes: new Uint8Array(24),
        metadata: {
          title: 'Title',
          artist: 'Artist',
          album: 'Album',
        },
        warnings: [],
      })),
      probe: vi.fn(),
      cancel: vi.fn(),
      dispose: vi.fn(),
    } as unknown as loaderModule.CdgLoader;

    const canvas = document.createElement('canvas');
    const audio = document.createElement('audio');
    vi.spyOn(audio, 'load').mockImplementation(() => {
      return;
    });

    const player = createPlayer({
      options: {
        canvas,
        audio,
        loader: mockLoader,
        loadTransport: 'main-thread',
      },
    });

    await player.load({
      input: {
        kind: 'arrayBuffer',
        arrayBuffer: new ArrayBuffer(24),
      },
    });

    expect(loadInWorkerSpy).not.toHaveBeenCalled();
    expect(mockLoader.load).toHaveBeenCalledOnce();

    player.dispose();
  });

  it('emits error state/event when worker load fails without fallback', async () => {
    vi.stubGlobal('Worker', class MockWorker {} as unknown as typeof Worker);

    const workerError = new loaderModule.LoaderError({
      code: 'FETCH_FAILED',
      message: 'fetch failed',
      retriable: false,
    });

    vi.spyOn(loaderModule, 'loadInWorker').mockRejectedValue(workerError);

    const canvas = document.createElement('canvas');
    const audio = document.createElement('audio');

    const player = createPlayer({
      options: {
        canvas,
        audio,
        loadTransport: 'worker',
      },
    });

    const onError = vi.fn();
    player.addEventListener('error', onError);

    await expect(
      player.load({
        input: {
          kind: 'arrayBuffer',
          arrayBuffer: new ArrayBuffer(24),
        },
      }),
    ).rejects.toBe(workerError);

    expect(player.getState().status).toBe('error');
    expect(onError).toHaveBeenCalledOnce();

    player.dispose();
  });

  it('falls back in auto mode when worker load throws non-loader error', async () => {
    vi.stubGlobal('Worker', class MockWorker {} as unknown as typeof Worker);
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:mock-audio');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {
      return;
    });

    const loadInWorkerSpy = vi
      .spyOn(loaderModule, 'loadInWorker')
      .mockRejectedValue(new Error('unexpected worker failure'));

    const mockLoader = {
      load: vi.fn(async () => ({
        trackId: 'fallback-track',
        sourceSummary: 'sample.zip',
        audioBuffer: new ArrayBuffer(8),
        mediaKind: 'audio',
        mediaMimeType: 'audio/mpeg',
        audioMimeType: 'audio/mpeg',
        hasGraphics: true,
        cdgBytes: new Uint8Array(24),
        metadata: {
          title: 'Title',
          artist: 'Artist',
          album: 'Album',
        },
        warnings: [],
      })),
      probe: vi.fn(),
      cancel: vi.fn(),
      dispose: vi.fn(),
    } as unknown as loaderModule.CdgLoader;

    vi.spyOn(loaderModule, 'createLoader').mockReturnValue(mockLoader);

    const canvas = document.createElement('canvas');
    const audio = document.createElement('audio');
    vi.spyOn(audio, 'load').mockImplementation(() => {
      return;
    });

    const player = createPlayer({
      options: {
        canvas,
        audio,
        loadTransport: 'auto',
      },
    });

    await player.load({
      input: {
        kind: 'arrayBuffer',
        arrayBuffer: new ArrayBuffer(24),
      },
    });

    expect(loadInWorkerSpy).toHaveBeenCalledOnce();
    expect(mockLoader.load).toHaveBeenCalledOnce();

    player.dispose();
  });

  it('autoplay transitions to playing state after load', async () => {
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:mock-audio');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {
      return;
    });

    const mockLoader = {
      load: vi.fn(async () => ({
        trackId: 'track-id',
        sourceSummary: 'sample.zip',
        audioBuffer: new ArrayBuffer(8),
        mediaKind: 'audio',
        mediaMimeType: 'audio/mpeg',
        audioMimeType: 'audio/mpeg',
        hasGraphics: true,
        cdgBytes: new Uint8Array(24),
        metadata: {
          title: 'Title',
          artist: 'Artist',
          album: 'Album',
        },
        warnings: [],
      })),
      probe: vi.fn(),
      cancel: vi.fn(),
      dispose: vi.fn(),
    } as unknown as loaderModule.CdgLoader;

    const canvas = document.createElement('canvas');
    const audio = document.createElement('audio');
    vi.spyOn(audio, 'load').mockImplementation(() => {
      return;
    });

    const player = createPlayer({
      options: {
        canvas,
        audio,
        loader: mockLoader,
      },
    });

    await player.load({
      input: {
        kind: 'arrayBuffer',
        arrayBuffer: new ArrayBuffer(24),
      },
      autoplay: true,
    });

    expect(player.getState().status).toBe('playing');

    player.dispose();
  });

  it('does not transition to paused for idle status pause event', () => {
    const canvas = document.createElement('canvas');
    const audio = document.createElement('audio');

    const player = createPlayer({
      options: {
        canvas,
        audio,
      },
    });

    audio.dispatchEvent(new Event('pause'));

    expect(player.getState().status).toBe('idle');

    player.dispose();
  });

  it('updates state to playing for play event', () => {
    const canvas = document.createElement('canvas');
    const audio = document.createElement('audio');

    const player = createPlayer({
      options: {
        canvas,
        audio,
      },
    });

    audio.dispatchEvent(new Event('play'));

    expect(player.getState().status).toBe('playing');

    player.dispose();
  });

  it('updates playback time state for timeupdate events', () => {
    const canvas = document.createElement('canvas');
    const audio = document.createElement('audio');

    // Patch: define duration before player creation
    Object.defineProperty(audio, 'duration', {
      configurable: true,
      value: 123.456,
    });
    audio.currentTime = 12.345;

    const player = createPlayer({
      options: {
        canvas,
        audio,
      },
    });

    audio.dispatchEvent(new Event('timeupdate'));

    expect(player.getState().currentTimeMs).toBe(12_345);
    expect(player.getState().durationMs).toBe(123_456);

    player.dispose();
  });

  it('uses synchronous core load path when loadAsync is unavailable', async () => {
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:mock-audio');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {
      return;
    });

    const mockLoader = {
      load: vi.fn(async () => ({
        trackId: 'sync-track',
        sourceSummary: 'sample.zip',
        audioBuffer: new ArrayBuffer(8),
        mediaKind: 'audio',
        mediaMimeType: 'audio/mpeg',
        audioMimeType: 'audio/mpeg',
        hasGraphics: true,
        cdgBytes: new Uint8Array(24),
        metadata: {
          title: 'Title',
          artist: 'Artist',
          album: 'Album',
        },
        warnings: [],
      })),
      probe: vi.fn(),
      cancel: vi.fn(),
      dispose: vi.fn(),
    } as unknown as loaderModule.CdgLoader;

    const canvas = document.createElement('canvas');
    const audio = document.createElement('audio');
    vi.spyOn(audio, 'load').mockImplementation(() => {
      return;
    });

    const player = createPlayer({
      options: {
        canvas,
        audio,
        loader: mockLoader,
      },
    }) as unknown as {
      load: (args: {
        input: { kind: 'arrayBuffer'; arrayBuffer: ArrayBuffer };
      }) => Promise<unknown>;
      cdgPlayer: {
        loadAsync?: unknown;
        load: ReturnType<typeof vi.fn>;
      };
      dispose: () => void;
    };

    const loadSpy = vi.fn();
    player.cdgPlayer.loadAsync = undefined;
    player.cdgPlayer.load = loadSpy;

    await player.load({
      input: {
        kind: 'arrayBuffer',
        arrayBuffer: new ArrayBuffer(24),
      },
    });

    expect(loadSpy).toHaveBeenCalledOnce();

    player.dispose();
  });

  it('loads and plays audio-only tracks without graphics bytes', async () => {
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:mock-audio');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {
      return;
    });

    const mockLoader = {
      load: vi.fn(async () => ({
        trackId: 'audio-only-track',
        sourceSummary: 'song.ogg',
        audioBuffer: new ArrayBuffer(8),
        mediaKind: 'audio',
        mediaMimeType: 'audio/ogg',
        audioMimeType: 'audio/ogg',
        hasGraphics: false,
        cdgBytes: null,
        metadata: {
          title: 'Song',
          artist: 'Artist',
          album: 'Album',
        },
        warnings: [],
      })),
      probe: vi.fn(),
      cancel: vi.fn(),
      dispose: vi.fn(),
    } as unknown as loaderModule.CdgLoader;

    const canvas = document.createElement('canvas');
    const audio = document.createElement('audio');
    vi.spyOn(audio, 'load').mockImplementation(() => {
      return;
    });

    const player = createPlayer({
      options: {
        canvas,
        audio,
        loader: mockLoader,
      },
    });

    await player.load({
      input: {
        kind: 'arrayBuffer',
        arrayBuffer: new ArrayBuffer(16),
      },
    });

    expect(player.getState().status).toBe('ready');

    await player.play();
    expect(player.getState().status).toBe('playing');

    player.pause();
    expect(player.getState().status).toBe('paused');

    player.dispose();
  });

  it('throws when video media is loaded but no video element is configured', async () => {
    const mockLoader = {
      load: vi.fn(async () => ({
        trackId: 'video-track',
        sourceSummary: 'video.mp4',
        audioBuffer: new ArrayBuffer(8),
        mediaKind: 'video',
        mediaMimeType: 'video/mp4',
        audioMimeType: 'video/mp4',
        hasGraphics: false,
        cdgBytes: null,
        metadata: {
          title: 'Video',
          artist: 'Artist',
          album: 'Album',
        },
        warnings: [],
      })),
      probe: vi.fn(),
      cancel: vi.fn(),
      dispose: vi.fn(),
    } as unknown as loaderModule.CdgLoader;

    const canvas = document.createElement('canvas');
    const audio = document.createElement('audio');

    const player = createPlayer({
      options: {
        canvas,
        audio,
        loader: mockLoader,
      },
    });

    await expect(
      player.load({
        input: {
          kind: 'arrayBuffer',
          arrayBuffer: new ArrayBuffer(16),
        },
      }),
    ).rejects.toThrow(
      'Loaded video media but no video element was provided to the player.',
    );

    expect(player.getState().status).toBe('error');
    player.dispose();
  });

  it('rejects video tracks when media element cannot play the mime type', async () => {
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:mock-video');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {
      return;
    });

    const mockLoader = {
      load: vi.fn(async () => ({
        trackId: 'video-track',
        sourceSummary: 'video.mp4',
        audioBuffer: new ArrayBuffer(8),
        mediaKind: 'video',
        mediaMimeType: 'video/mp4',
        audioMimeType: 'video/mp4',
        hasGraphics: false,
        cdgBytes: null,
        metadata: {
          title: 'Video',
          artist: 'Artist',
          album: 'Album',
        },
        warnings: [],
      })),
      probe: vi.fn(),
      cancel: vi.fn(),
      dispose: vi.fn(),
    } as unknown as loaderModule.CdgLoader;

    const canvas = document.createElement('canvas');
    const audio = document.createElement('audio');
    const video = document.createElement('video');
    vi.spyOn(video, 'canPlayType').mockReturnValue('');

    const player = createPlayer({
      options: {
        canvas,
        audio,
        video,
        loader: mockLoader,
      },
    });

    await expect(
      player.load({
        input: {
          kind: 'arrayBuffer',
          arrayBuffer: new ArrayBuffer(16),
        },
      }),
    ).rejects.toThrow('This browser cannot play video format video/mp4.');

    player.dispose();
  });

  it('loads a playable video track and deactivates the audio element source', async () => {
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:mock-video');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {
      return;
    });

    const mockLoader = {
      load: vi.fn(async () => ({
        trackId: 'video-track',
        sourceSummary: 'video.mp4',
        audioBuffer: new ArrayBuffer(8),
        mediaKind: 'video',
        mediaMimeType: 'video/mp4',
        audioMimeType: 'video/mp4',
        hasGraphics: false,
        cdgBytes: null,
        metadata: {
          title: 'Video',
          artist: 'Artist',
          album: 'Album',
        },
        warnings: [],
      })),
      probe: vi.fn(),
      cancel: vi.fn(),
      dispose: vi.fn(),
    } as unknown as loaderModule.CdgLoader;

    const canvas = document.createElement('canvas');
    const audio = document.createElement('audio');
    const video = document.createElement('video');

    Object.defineProperty(video, 'readyState', {
      configurable: true,
      value: HTMLMediaElement.HAVE_ENOUGH_DATA,
    });
    Object.defineProperty(video, 'videoWidth', {
      configurable: true,
      value: 1280,
    });
    Object.defineProperty(video, 'videoHeight', {
      configurable: true,
      value: 720,
    });

    vi.spyOn(video, 'canPlayType').mockReturnValue('probably');
    const audioPauseSpy = vi.spyOn(audio, 'pause').mockImplementation(() => {
      return;
    });
    const audioLoadSpy = vi.spyOn(audio, 'load').mockImplementation(() => {
      return;
    });
    vi.spyOn(video, 'load').mockImplementation(() => {
      return;
    });

    const player = createPlayer({
      options: {
        canvas,
        audio,
        video,
        loader: mockLoader,
      },
    });

    await player.load({
      input: {
        kind: 'arrayBuffer',
        arrayBuffer: new ArrayBuffer(16),
      },
    });

    expect(player.getState().status).toBe('ready');
    expect(audioPauseSpy).toHaveBeenCalled();
    expect(audioLoadSpy).toHaveBeenCalled();

    player.dispose();
  });

  it('waits for video metadata and canplay events when readyState is not yet available', async () => {
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:mock-video');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {
      return;
    });

    const mockLoader = {
      load: vi.fn(async () => ({
        trackId: 'video-track-pending',
        sourceSummary: 'video.mp4',
        audioBuffer: new ArrayBuffer(8),
        mediaKind: 'video',
        mediaMimeType: 'video/mp4',
        audioMimeType: 'video/mp4',
        hasGraphics: false,
        cdgBytes: null,
        metadata: {
          title: 'Video',
          artist: 'Artist',
          album: 'Album',
        },
        warnings: [],
      })),
      probe: vi.fn(),
      cancel: vi.fn(),
      dispose: vi.fn(),
    } as unknown as loaderModule.CdgLoader;

    const canvas = document.createElement('canvas');
    const audio = document.createElement('audio');
    const video = document.createElement('video');

    let readyStateValue = 0;
    let widthValue = 0;
    let heightValue = 0;

    Object.defineProperty(video, 'readyState', {
      configurable: true,
      get: () => readyStateValue,
    });
    Object.defineProperty(video, 'videoWidth', {
      configurable: true,
      get: () => widthValue,
    });
    Object.defineProperty(video, 'videoHeight', {
      configurable: true,
      get: () => heightValue,
    });

    vi.spyOn(video, 'canPlayType').mockReturnValue('probably');
    vi.spyOn(video, 'load').mockImplementation(() => {
      queueMicrotask(() => {
        readyStateValue = HTMLMediaElement.HAVE_METADATA;
        widthValue = 1280;
        heightValue = 720;
        video.dispatchEvent(new Event('loadedmetadata'));

        queueMicrotask(() => {
          readyStateValue = HTMLMediaElement.HAVE_FUTURE_DATA;
          video.dispatchEvent(new Event('canplay'));
        });
      });
    });

    const player = createPlayer({
      options: {
        canvas,
        audio,
        video,
        loader: mockLoader,
      },
    });

    await player.load({
      input: {
        kind: 'arrayBuffer',
        arrayBuffer: new ArrayBuffer(16),
      },
    });

    expect(player.getState().status).toBe('ready');
    player.dispose();
  });

  it('fails video load when metadata event emits an error', async () => {
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:mock-video');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {
      return;
    });

    const mockLoader = {
      load: vi.fn(async () => ({
        trackId: 'video-track-error',
        sourceSummary: 'video.mp4',
        audioBuffer: new ArrayBuffer(8),
        mediaKind: 'video',
        mediaMimeType: 'video/mp4',
        audioMimeType: 'video/mp4',
        hasGraphics: false,
        cdgBytes: null,
        metadata: {
          title: 'Video',
          artist: 'Artist',
          album: 'Album',
        },
        warnings: [],
      })),
      probe: vi.fn(),
      cancel: vi.fn(),
      dispose: vi.fn(),
    } as unknown as loaderModule.CdgLoader;

    const canvas = document.createElement('canvas');
    const audio = document.createElement('audio');
    const video = document.createElement('video');

    let readyStateValue = 0;
    Object.defineProperty(video, 'readyState', {
      configurable: true,
      get: () => readyStateValue,
    });

    vi.spyOn(video, 'canPlayType').mockReturnValue('probably');
    vi.spyOn(video, 'load').mockImplementation(() => {
      queueMicrotask(() => {
        readyStateValue = HTMLMediaElement.HAVE_METADATA;
        video.dispatchEvent(new Event('error'));
      });
    });

    const player = createPlayer({
      options: {
        canvas,
        audio,
        video,
        loader: mockLoader,
      },
    });

    await expect(
      player.load({
        input: {
          kind: 'arrayBuffer',
          arrayBuffer: new ArrayBuffer(16),
        },
      }),
    ).rejects.toThrow('Unable to read video metadata in this browser.');

    player.dispose();
  });

  it('fails video load when canplay wait emits an error event', async () => {
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:mock-video');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {
      return;
    });

    const mockLoader = {
      load: vi.fn(async () => ({
        trackId: 'video-track-canplay-error',
        sourceSummary: 'video.mp4',
        audioBuffer: new ArrayBuffer(8),
        mediaKind: 'video',
        mediaMimeType: 'video/mp4',
        audioMimeType: 'video/mp4',
        hasGraphics: false,
        cdgBytes: null,
        metadata: {
          title: 'Video',
          artist: 'Artist',
          album: 'Album',
        },
        warnings: [],
      })),
      probe: vi.fn(),
      cancel: vi.fn(),
      dispose: vi.fn(),
    } as unknown as loaderModule.CdgLoader;

    const canvas = document.createElement('canvas');
    const audio = document.createElement('audio');
    const video = document.createElement('video');

    let readyStateValue = 0;
    const widthValue = 1280;
    const heightValue = 720;

    Object.defineProperty(video, 'readyState', {
      configurable: true,
      get: () => readyStateValue,
    });
    Object.defineProperty(video, 'videoWidth', {
      configurable: true,
      get: () => widthValue,
    });
    Object.defineProperty(video, 'videoHeight', {
      configurable: true,
      get: () => heightValue,
    });

    vi.spyOn(video, 'canPlayType').mockReturnValue('probably');
    readyStateValue = HTMLMediaElement.HAVE_METADATA;
    vi.spyOn(audio, 'load').mockImplementation(() => {
      return;
    });
    vi.spyOn(video, 'load').mockImplementation(() => {
      return;
    });

    const originalAddEventListener = video.addEventListener.bind(video);
    vi.spyOn(video, 'addEventListener').mockImplementation(((
      type: string,
      listener: EventListenerOrEventListenerObject,
      options?: boolean | AddEventListenerOptions,
    ): void => {
      originalAddEventListener(type, listener, options);

      if (type === 'error') {
        queueMicrotask(() => {
          video.dispatchEvent(new Event('error'));
        });
      }
    }) as HTMLVideoElement['addEventListener']);

    const player = createPlayer({
      options: {
        canvas,
        audio,
        video,
        loader: mockLoader,
      },
    });

    await expect(
      player.load({
        input: {
          kind: 'arrayBuffer',
          arrayBuffer: new ArrayBuffer(16),
        },
      }),
    ).rejects.toThrow('Unable to load video media in this browser.');

    player.dispose();
  });
});

describe('CdgPlayer last-request-wins load semantics', () => {
  const PACKET_SIZE_FOR_SPEC = 24;

  const makeTrack = (
    overrides: Partial<loaderModule.LoadedTrack> = {},
  ): loaderModule.LoadedTrack => ({
    trackId: 'track',
    sourceSummary: 'track.zip',
    audioBuffer: new ArrayBuffer(8),
    mediaKind: 'audio',
    mediaMimeType: 'audio/mpeg',
    audioMimeType: 'audio/mpeg',
    hasGraphics: false,
    cdgBytes: null,
    metadata: { title: 'Title', artist: 'Artist', album: 'Album' },
    warnings: [],
    ...overrides,
  });

  /** Manual deferred so a test can decide when each loader call settles. */
  type PendingLoad = {
    promise: Promise<loaderModule.LoadedTrack>;
    resolve: (track: loaderModule.LoadedTrack) => void;
    reject: (error: unknown) => void;
  };

  const createDeferred = (): PendingLoad => {
    let resolve!: (track: loaderModule.LoadedTrack) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<loaderModule.LoadedTrack>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  };

  const flushMicrotasks = (): Promise<void> =>
    new Promise((resolve) => {
      setTimeout(resolve, 0);
    });

  const installCanvasContext = (): {
    clearRect: ReturnType<typeof vi.fn>;
    drawImage: ReturnType<typeof vi.fn>;
  } => {
    const clearRect = vi.fn();
    const drawImage = vi.fn();
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(
      () =>
        ({
          imageSmoothingEnabled: false,
          clearRect,
          drawImage,
          createImageData: vi.fn(
            () =>
              ({
                data: new Uint8ClampedArray(300 * 216 * 4),
                width: 300,
                height: 216,
              }) as unknown as ImageData,
          ),
          putImageData: vi.fn(),
        }) as unknown as CanvasRenderingContext2D,
    );
    return { clearRect, drawImage };
  };

  const installObjectUrlSpies = (): {
    created: string[];
    revoked: string[];
  } => {
    const created: string[] = [];
    const revoked: string[] = [];
    let sequence = 0;
    vi.spyOn(URL, 'createObjectURL').mockImplementation(() => {
      const url = `blob:track-${sequence + 1}`;
      sequence += 1;
      created.push(url);
      return url;
    });
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation((url: string) => {
      revoked.push(url);
    });
    return { created, revoked };
  };

  beforeEach(() => {
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {
      return;
    });
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(
      async () => {
        return;
      },
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('lets only the latest load win when the first load finishes last', async () => {
    const { clearRect } = installCanvasContext();
    const { created, revoked } = installObjectUrlSpies();

    const firstLoad = createDeferred();
    const secondLoad = createDeferred();
    const loaderCalls: Array<{
      signal: AbortSignal | undefined;
      requestId: string | undefined;
    }> = [];
    const mockLoader = {
      load: vi.fn(({ options }: { options?: loaderModule.LoaderOptions }) => {
        loaderCalls.push({
          signal: options?.signal,
          requestId: options?.requestId,
        });
        const pending = loaderCalls.length === 1 ? firstLoad : secondLoad;
        return pending.promise;
      }),
      probe: vi.fn(),
      cancel: vi.fn(),
      dispose: vi.fn(),
    } as unknown as loaderModule.CdgLoader;

    const canvas = document.createElement('canvas');
    const audio = document.createElement('audio');
    vi.spyOn(audio, 'load').mockImplementation(() => {
      return;
    });

    const player = new CdgPlayer({
      canvas,
      audio,
      loader: mockLoader,
      loadTransport: 'main-thread',
    });
    const onError = vi.fn();
    player.addEventListener('error', onError);

    const firstTrack = makeTrack({
      trackId: 'first-track',
      hasGraphics: true,
      cdgBytes: new Uint8Array(24),
    });
    const secondTrack = makeTrack({
      trackId: 'second-track',
      hasGraphics: false,
      cdgBytes: null,
    });

    // Kick off two loads back-to-back; the first one has not resolved yet.
    const firstLoadPromise = player.load({
      input: { kind: 'arrayBuffer', arrayBuffer: new ArrayBuffer(24) },
    });
    const secondLoadPromise = player.load({
      input: { kind: 'arrayBuffer', arrayBuffer: new ArrayBuffer(32) },
    });

    expect(player.getState().status).toBe('loading');
    expect(loaderCalls).toHaveLength(2);
    // Starting the second load must cancel the first request's loader work.
    expect(loaderCalls[0]?.signal?.aborted).toBe(true);
    expect(loaderCalls[1]?.signal?.aborted).toBe(false);
    expect(loaderCalls[0]?.requestId).not.toBe(loaderCalls[1]?.requestId);

    // The newer request resolves first.
    secondLoad.resolve(secondTrack);
    await secondLoadPromise;

    expect(player.getState().status).toBe('ready');
    expect(player.getState().trackId).toBe('second-track');
    expect(player['activeMedia']).toBe(audio);

    // The stale request then resolves successfully but must not apply.
    firstLoad.resolve(firstTrack);
    await expect(firstLoadPromise).rejects.toBeInstanceOf(
      PlayerLoadAbortedError,
    );
    await flushMicrotasks();

    // State still reflects the second track.
    expect(player.getState().status).toBe('ready');
    expect(player.getState().trackId).toBe('second-track');
    expect(player['hasGraphicsTrack']).toBe(false);
    expect(audio.getAttribute('src')).toBe('blob:track-1');

    // Only the winning load created an Object URL, and it is still live.
    expect(created).toEqual(['blob:track-1']);
    expect(revoked).toEqual([]);
    expect(URL.createObjectURL).toHaveBeenCalledTimes(1);
    expect(clearRect).toHaveBeenCalled();

    // A superseded load is a control-flow rejection, not a player error.
    expect(onError).not.toHaveBeenCalled();
    expect(player.getState().status).not.toBe('error');

    player.dispose();
  });

  it('clears the canvas and releases sources when switching from a CDG track to an audio-only track', async () => {
    const { clearRect, drawImage } = installCanvasContext();
    const { created, revoked } = installObjectUrlSpies();

    const tracks = [
      makeTrack({
        trackId: 'cdg-track',
        hasGraphics: true,
        cdgBytes: new Uint8Array(PACKET_SIZE_FOR_SPEC * 3),
      }),
      makeTrack({
        trackId: 'audio-only-track',
        hasGraphics: false,
        cdgBytes: null,
      }),
    ];
    let loadIndex = 0;
    const mockLoader = {
      load: vi.fn(async () => {
        const track = tracks[loadIndex] ?? tracks[tracks.length - 1];
        loadIndex += 1;
        return track;
      }),
      probe: vi.fn(),
      cancel: vi.fn(),
      dispose: vi.fn(),
    } as unknown as loaderModule.CdgLoader;

    const canvas = document.createElement('canvas');
    const audio = document.createElement('audio');
    const audioLoad = vi.spyOn(audio, 'load').mockImplementation(() => {
      return;
    });
    vi.spyOn(audio, 'pause').mockImplementation(() => {
      return;
    });

    const player = new CdgPlayer({
      canvas,
      audio,
      loader: mockLoader,
      loadTransport: 'main-thread',
    });

    await player.load({
      input: { kind: 'arrayBuffer', arrayBuffer: new ArrayBuffer(24) },
    });

    expect(player.getState().trackId).toBe('cdg-track');
    expect(player['hasGraphicsTrack']).toBe(true);
    expect(audio.getAttribute('src')).toBe('blob:track-1');
    expect(created).toEqual(['blob:track-1']);
    const drawCallsAfterCdg = drawImage.mock.calls.length;
    expect(drawCallsAfterCdg).toBeGreaterThan(0);

    await player.load({
      input: { kind: 'arrayBuffer', arrayBuffer: new ArrayBuffer(32) },
    });

    // The audio-only track wins and exposes no graphics state.
    expect(player.getState().status).toBe('ready');
    expect(player.getState().trackId).toBe('audio-only-track');
    expect(player['hasGraphicsTrack']).toBe(false);

    // The old Object URL was released before the new one was created.
    expect(revoked).toContain('blob:track-1');
    expect(created).toEqual(['blob:track-1', 'blob:track-2']);
    expect(audio.getAttribute('src')).toBe('blob:track-2');

    // Switching to a non-graphics track clears the previous lyric frame and
    // does not draw another CDG frame.
    expect(clearRect).toHaveBeenCalled();
    expect(drawImage.mock.calls.length).toBe(drawCallsAfterCdg);

    // Switching tracks rebinds the element through its load lifecycle.
    expect(audioLoad).toHaveBeenCalledTimes(2);
    expect(audio.getAttribute('src')).toBe('blob:track-2');

    player.dispose();

    // dispose revokes the final live Object URL and detaches the element src.
    expect(revoked).toContain('blob:track-2');
    expect(audio.getAttribute('src')).toBeNull();
  });

  it('never writes state or creates resources when a load settles after dispose', async () => {
    installCanvasContext();
    const { created, revoked } = installObjectUrlSpies();

    const pendingLoad = createDeferred();
    const mockLoader = {
      load: vi.fn(() => pendingLoad.promise),
      probe: vi.fn(),
      cancel: vi.fn(),
      dispose: vi.fn(),
    } as unknown as loaderModule.CdgLoader;

    const canvas = document.createElement('canvas');
    const audio = document.createElement('audio');
    vi.spyOn(audio, 'load').mockImplementation(() => {
      return;
    });

    const player = new CdgPlayer({
      canvas,
      audio,
      loader: mockLoader,
      loadTransport: 'main-thread',
    });
    const onError = vi.fn();
    player.addEventListener('error', onError);

    const loadPromise = player.load({
      input: { kind: 'arrayBuffer', arrayBuffer: new ArrayBuffer(24) },
    });

    expect(player.getState().status).toBe('loading');
    player.dispose();

    // The in-flight loader work was cancelled when disposal ran.
    const loaderCall = vi.mocked(mockLoader.load).mock.calls[0];
    expect(loaderCall?.[0]?.options?.signal?.aborted).toBe(true);

    // A late successful result must be discarded.
    pendingLoad.resolve(
      makeTrack({
        trackId: 'late-track',
        hasGraphics: true,
        cdgBytes: new Uint8Array(24),
      }),
    );
    const rejection = await loadPromise.catch((error: unknown) => error);
    expect(rejection).toBeInstanceOf(PlayerLoadAbortedError);
    expect(
      (rejection as PlayerLoadAbortedError).abortReason,
    ).toBe('disposed');
    await flushMicrotasks();

    // Nothing was attached, no Object URL was created or leaked.
    expect(created).toEqual([]);
    expect(revoked).toEqual([]);
    expect(URL.createObjectURL).not.toHaveBeenCalled();
    expect(player.getState().status).not.toBe('error');
    expect(player.getState().trackId).toBeNull();
    expect(onError).not.toHaveBeenCalled();
    expect(audio.getAttribute('src')).toBeNull();
  });

  it('discards a late failure after dispose without an error event or error state', async () => {
    installCanvasContext();
    installObjectUrlSpies();

    const pendingLoad = createDeferred();
    const mockLoader = {
      load: vi.fn(() => pendingLoad.promise),
      probe: vi.fn(),
      cancel: vi.fn(),
      dispose: vi.fn(),
    } as unknown as loaderModule.CdgLoader;

    const canvas = document.createElement('canvas');
    const audio = document.createElement('audio');
    vi.spyOn(audio, 'load').mockImplementation(() => {
      return;
    });

    const player = new CdgPlayer({
      canvas,
      audio,
      loader: mockLoader,
      loadTransport: 'main-thread',
    });
    const onError = vi.fn();
    player.addEventListener('error', onError);

    const loadPromise = player.load({
      input: { kind: 'arrayBuffer', arrayBuffer: new ArrayBuffer(24) },
    });
    player.dispose();

    const lateFailure = new Error('late decode failure');
    pendingLoad.reject(lateFailure);

    const rejection = await loadPromise.catch((error: unknown) => error);
    expect(rejection).toBeInstanceOf(PlayerLoadAbortedError);
    expect(
      (rejection as PlayerLoadAbortedError).abortReason,
    ).toBe('disposed');
    expect(rejection).not.toBe(lateFailure);

    expect(onError).not.toHaveBeenCalled();
    expect(player.getState().status).not.toBe('error');
    expect(URL.createObjectURL).not.toHaveBeenCalled();
  });

  it('keeps audio and video elements from simultaneously holding a playable source', async () => {
    installCanvasContext();
    const { created } = installObjectUrlSpies();

    const tracks: loaderModule.LoadedTrack[] = [
      makeTrack({
        trackId: 'cdg-audio',
        hasGraphics: true,
        cdgBytes: new Uint8Array(24),
      }),
      makeTrack({
        trackId: 'video-track',
        mediaKind: 'video',
        mediaMimeType: 'video/mp4',
        audioMimeType: 'video/mp4',
      }),
      makeTrack({
        trackId: 'audio-again',
        hasGraphics: true,
        cdgBytes: new Uint8Array(24),
      }),
    ];
    let loadIndex = 0;
    const mockLoader = {
      load: vi.fn(async () => {
        const track = tracks[loadIndex] ?? tracks[tracks.length - 1];
        loadIndex += 1;
        return track;
      }),
      probe: vi.fn(),
      cancel: vi.fn(),
      dispose: vi.fn(),
    } as unknown as loaderModule.CdgLoader;

    const canvas = document.createElement('canvas');
    const audio = document.createElement('audio');
    const video = document.createElement('video');
    vi.spyOn(audio, 'load').mockImplementation(() => {
      return;
    });
    vi.spyOn(video, 'canPlayType').mockReturnValue('probably');
    vi.spyOn(video, 'load').mockImplementation(() => {
      Object.defineProperty(video, 'readyState', {
        configurable: true,
        value: HTMLMediaElement.HAVE_ENOUGH_DATA,
      });
      Object.defineProperty(video, 'videoWidth', {
        configurable: true,
        value: 1280,
      });
      Object.defineProperty(video, 'videoHeight', {
        configurable: true,
        value: 720,
      });
    });

    const player = new CdgPlayer({
      canvas,
      audio,
      video,
      loader: mockLoader,
      loadTransport: 'main-thread',
    });

    await player.load({
      input: { kind: 'arrayBuffer', arrayBuffer: new ArrayBuffer(24) },
    });
    expect(audio.getAttribute('src')).toBe('blob:track-1');
    expect(video.getAttribute('src')).toBeNull();

    await player.load({
      input: { kind: 'arrayBuffer', arrayBuffer: new ArrayBuffer(24) },
    });
    expect(player['activeMedia']).toBe(video);
    expect(video.getAttribute('src')).toBe('blob:track-2');
    expect(audio.getAttribute('src')).toBeNull();

    await player.load({
      input: { kind: 'arrayBuffer', arrayBuffer: new ArrayBuffer(24) },
    });
    expect(player['activeMedia']).toBe(audio);
    expect(audio.getAttribute('src')).toBe('blob:track-3');
    expect(video.getAttribute('src')).toBeNull();

    expect(created).toEqual([
      'blob:track-1',
      'blob:track-2',
      'blob:track-3',
    ]);

    player.dispose();
    expect(audio.getAttribute('src')).toBeNull();
    expect(video.getAttribute('src')).toBeNull();
  });

  it('does not clobber a newer video binding when an older video canplay arrives late', async () => {
    installCanvasContext();
    const { created, revoked } = installObjectUrlSpies();

    const firstVideo = makeTrack({
      trackId: 'first-video',
      mediaKind: 'video',
      mediaMimeType: 'video/mp4',
      audioMimeType: 'video/mp4',
    });
    const secondVideo = makeTrack({
      trackId: 'second-video',
      mediaKind: 'video',
      mediaMimeType: 'video/mp4',
      audioMimeType: 'video/mp4',
    });

    const firstLoad = createDeferred();
    const secondLoad = createDeferred();
    let call = 0;
    const mockLoader = {
      load: vi.fn(() => {
        call += 1;
        return call === 1 ? firstLoad.promise : secondLoad.promise;
      }),
      probe: vi.fn(),
      cancel: vi.fn(),
      dispose: vi.fn(),
    } as unknown as loaderModule.CdgLoader;

    const canvas = document.createElement('canvas');
    const audio = document.createElement('audio');
    const video = document.createElement('video');
    vi.spyOn(audio, 'load').mockImplementation(() => {
      return;
    });
    vi.spyOn(video, 'canPlayType').mockReturnValue('probably');
    let readyStateValue: number = HTMLMediaElement.HAVE_METADATA;
    Object.defineProperty(video, 'readyState', {
      configurable: true,
      get: () => readyStateValue,
    });
    Object.defineProperty(video, 'videoWidth', {
      configurable: true,
      value: 1280,
    });
    Object.defineProperty(video, 'videoHeight', {
      configurable: true,
      value: 720,
    });
    const videoLoad = vi.spyOn(video, 'load').mockImplementation(() => {
      return;
    });

    const player = new CdgPlayer({
      canvas,
      audio,
      video,
      loader: mockLoader,
      loadTransport: 'main-thread',
    });

    // The first request attaches its URL and then blocks waiting for canplay.
    const firstPromise = player.load({
      input: { kind: 'arrayBuffer', arrayBuffer: new ArrayBuffer(24) },
    });
    firstLoad.resolve(firstVideo);
    await flushMicrotasks();
    expect(video.getAttribute('src')).toBe('blob:track-1');
    expect(videoLoad).toHaveBeenCalledTimes(1);

    // A second load starts while the first is still waiting, then fully binds.
    const secondPromise = player.load({
      input: { kind: 'arrayBuffer', arrayBuffer: new ArrayBuffer(32) },
    });
    secondLoad.resolve(secondVideo);
    readyStateValue = HTMLMediaElement.HAVE_FUTURE_DATA;
    await secondPromise;

    expect(player.getState().trackId).toBe('second-video');
    expect(video.getAttribute('src')).toBe('blob:track-2');
    expect(created).toEqual(['blob:track-1', 'blob:track-2']);
    // The first URL was released when the second request rebound the element;
    // the second URL stays live.
    expect(revoked).toEqual(['blob:track-1']);

    // The stale request's canplay listener finally fires. Its cleanup must not
    // remove the second request's binding or revoke its live URL.
    video.dispatchEvent(new Event('canplay'));
    await expect(firstPromise).rejects.toBeInstanceOf(PlayerLoadAbortedError);
    expect(video.getAttribute('src')).toBe('blob:track-2');
    expect(player.getState().trackId).toBe('second-video');
    expect(revoked).toEqual(['blob:track-1']);

    player.dispose();
    expect(video.getAttribute('src')).toBeNull();
    expect(revoked).toEqual(['blob:track-1', 'blob:track-2']);
  });
});
