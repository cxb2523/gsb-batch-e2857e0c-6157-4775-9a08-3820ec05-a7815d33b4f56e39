// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createSeslen, SeslenError } from "../src/index.ts"
import type { PlayHandle, PlayOptions } from "../src/index.ts"

/* ------------------------------------------------------------------ fakes */

function param(): {
  value: number
  setValueAtTime: ReturnType<typeof vi.fn>
  linearRampToValueAtTime: ReturnType<typeof vi.fn>
  exponentialRampToValueAtTime: ReturnType<typeof vi.fn>
  cancelScheduledValues: ReturnType<typeof vi.fn>
} {
  return {
    value: 0,
    setValueAtTime: vi.fn(),
    linearRampToValueAtTime: vi.fn(),
    exponentialRampToValueAtTime: vi.fn(),
    cancelScheduledValues: vi.fn(),
  }
}
function makeNode(): { connect: ReturnType<typeof vi.fn>; disconnect: ReturnType<typeof vi.fn> } {
  const node = {
    connect: vi.fn(() => node),
    disconnect: vi.fn(),
  }
  return node
}
function makeGain(): ReturnType<typeof makeNode> & { gain: ReturnType<typeof param> } {
  return Object.assign(makeNode(), { gain: param() })
}
function makeSource(): ReturnType<typeof makeNode> & {
  buffer: unknown
  loop: boolean
  playbackRate: ReturnType<typeof param>
  detune: ReturnType<typeof param>
  onended: (() => void) | null
  start: ReturnType<typeof vi.fn>
  stop: ReturnType<typeof vi.fn>
} {
  return Object.assign(makeNode(), {
    buffer: null,
    loop: false,
    playbackRate: param(),
    detune: param(),
    onended: null,
    start: vi.fn(),
    stop: vi.fn(),
  })
}
function makeAnalyser(): ReturnType<typeof makeNode> & {
  fftSize: number
  smoothingTimeConstant: number
  getByteTimeDomainData: ReturnType<typeof vi.fn>
  getByteFrequencyData: ReturnType<typeof vi.fn>
} {
  return Object.assign(makeNode(), {
    fftSize: 1024,
    smoothingTimeConstant: 0.8,
    getByteTimeDomainData: vi.fn(),
    getByteFrequencyData: vi.fn(),
  })
}
function makeAudioBuffer(frames = 100, channels = 2, sampleRate = 44100): AudioBuffer {
  const data = Array.from({ length: channels }, () => new Float32Array(frames))
  for (let c = 0; c < channels; c++) {
    for (let i = 0; i < frames; i++) (data[c] as Float32Array)[i] = Math.sin(i * 0.1) * 0.5
  }
  return {
    duration: frames / sampleRate,
    length: frames,
    numberOfChannels: channels,
    sampleRate,
    getChannelData: (c: number) => data[c] as Float32Array,
  } as AudioBuffer
}

const liveContexts: FakeAudioContext[] = []
const offlineContexts: FakeOfflineAudioContext[] = []
const deferredRenderings: Array<{ resolve: (b: AudioBuffer) => void }> = []
let deferRendering = false

class FakeAudioContext {
  state: "suspended" | "running" | "closed" = "suspended"
  destination = makeNode()
  currentTime = 0
  sampleRate = 44100
  resume = vi.fn(async () => {
    this.state = "running"
  })
  suspend = vi.fn(async () => {
    this.state = "suspended"
  })
  close = vi.fn(async () => {
    this.state = "closed"
  })
  decodeAudioData = vi.fn(async () => makeAudioBuffer())
  createBufferSource = vi.fn(() => makeSource())
  createGain = vi.fn(() => makeGain())
  createAnalyser = vi.fn(() => makeAnalyser())
  baseLatency = 0
  outputLatency = 0
  constructor() {
    liveContexts.push(this)
  }
}

class FakeOfflineAudioContext {
  destination = makeNode()
  currentTime = 0
  sampleRate: number
  length: number
  numberOfChannels: number
  createBufferSource = vi.fn(() => makeSource())
  createGain = vi.fn(() => makeGain())
  decodeAudioData = vi.fn(async () => makeAudioBuffer())
  startRendering = vi.fn(() => {
    if (!deferRendering) return Promise.resolve(makeAudioBuffer())
    return new Promise<AudioBuffer>((resolve) => {
      deferredRenderings.push({ resolve })
    })
  })
  constructor(channels: number, length: number, sampleRate: number) {
    this.numberOfChannels = channels
    this.length = length
    this.sampleRate = sampleRate
    offlineContexts.push(this)
  }
}

function flushRendering(): void {
  const d = deferredRenderings.shift()
  if (!d) throw new Error("no pending offline rendering")
  d.resolve(makeAudioBuffer())
}

/** A SoundFactory that records the options it was called with. */
function recordingFactory() {
  const factory = vi.fn(
    (_ctx: AudioContext, _destination: AudioNode, _opts: PlayOptions): PlayHandle => ({
      stop: vi.fn(),
      get done() {
        return false
      },
      get duration() {
        return null
      },
      onEnded: vi.fn(),
    }),
  )
  return {
    factory,
    lastOpts: () => factory.mock.calls.at(-1)?.[2] as PlayOptions,
  }
}

beforeEach(() => {
  liveContexts.length = 0
  offlineContexts.length = 0
  deferredRenderings.length = 0
  deferRendering = false
  ;(globalThis as { AudioContext?: unknown }).AudioContext = FakeAudioContext
  ;(globalThis as { OfflineAudioContext?: unknown }).OfflineAudioContext = FakeOfflineAudioContext
  ;(globalThis as { fetch?: unknown }).fetch = vi.fn(async () => ({
    ok: true,
    arrayBuffer: async () => new ArrayBuffer(8),
  }))
})

afterEach(() => {
  delete (globalThis as { AudioContext?: unknown }).AudioContext
  delete (globalThis as { OfflineAudioContext?: unknown }).OfflineAudioContext
  delete (globalThis as { fetch?: unknown }).fetch
})

/* ------------------------------------------------------------------ tests */

describe("render() audible-state export", () => {
  it("renders at full recipe gain when master is at unity", async () => {
    const { factory, lastOpts } = recordingFactory()
    const ses = createSeslen({ sources: { synth: factory } })
    const wav = (await ses.render("synth")) as Blob
    expect(wav).toBeInstanceOf(Blob)
    expect(lastOpts().gain).toBe(1)
  })

  it("applies the current master volume to the export", async () => {
    const { factory, lastOpts } = recordingFactory()
    const ses = createSeslen({ sources: { synth: factory }, volume: 0.5 })
    await ses.render("synth")
    expect(lastOpts().gain).toBeCloseTo(0.5, 6)
  })

  it("multiplies an explicit opts.gain with the master volume", async () => {
    const { factory, lastOpts } = recordingFactory()
    const ses = createSeslen({ sources: { synth: factory }, volume: 0.5 })
    await ses.render("synth", { gain: 0.4 })
    expect(lastOpts().gain).toBeCloseTo(0.2, 6)
  })

  it("exports silence while the master is muted", async () => {
    const { factory, lastOpts } = recordingFactory()
    const ses = createSeslen({ sources: { synth: factory } })
    ses.mute()
    expect(ses.isMuted()).toBe(true)
    await ses.render("synth")
    expect(lastOpts().gain).toBe(0)
  })

  it("scales a buffer source by the master volume inside the offline graph", async () => {
    const ses = createSeslen({ sources: { tone: makeAudioBuffer() }, volume: 0.5 })
    await ses.render("tone", { gain: 0.4 })
    const offline = offlineContexts[0]!
    const gainNode = offline.createGain.mock.results[0]?.value as ReturnType<typeof makeGain>
    expect(gainNode.gain.value).toBeCloseTo(0.2, 6)
  })

  it("preserves rate / sprite / durationSeconds / sampleRate semantics", async () => {
    const ses = createSeslen({ sources: { tone: "/tone.mp3" } })
    await ses.render("tone", {
      rate: 2,
      sprite: [0.5, 0.25],
      durationSeconds: 1,
      sampleRate: 22050,
    })
    const offline = offlineContexts[0]!
    expect(offline.sampleRate).toBe(22050)
    expect(offline.length).toBe(22050) // 1 s at 22050 Hz
    const src = offline.createBufferSource.mock.results[0]?.value as ReturnType<typeof makeSource>
    expect(src.playbackRate.value).toBe(2)
    expect(src.start).toHaveBeenCalledWith(0, 0.5, 0.25)
  })

  it("throws SeslenError for an unknown sound", async () => {
    const ses = createSeslen<string>({ sources: {} })
    await expect(ses.render("missing")).rejects.toBeInstanceOf(SeslenError)
  })

  it("does not boot the live AudioContext just to render", async () => {
    const { factory } = recordingFactory()
    const ses = createSeslen({ sources: { synth: factory } })
    await ses.render("synth")
    expect(ses.state()).toBe("idle")
    expect(liveContexts.length).toBe(0)
    expect(offlineContexts.length).toBe(1)
  })
})

describe("render() with buses", () => {
  it("scales the export by the bus volume (× master volume)", async () => {
    const { factory, lastOpts } = recordingFactory()
    const ses = createSeslen({ sources: { synth: factory }, volume: 0.5 })
    ses.bus("ui").setVolume(0.4)
    await ses.render("synth", { bus: "ui" })
    expect(lastOpts().gain).toBeCloseTo(0.2, 6)
  })

  it("exports silence for a muted bus", async () => {
    const { factory, lastOpts } = recordingFactory()
    const ses = createSeslen({ sources: { synth: factory } })
    ses.bus("ui").mute()
    await ses.render("synth", { bus: "ui" })
    expect(lastOpts().gain).toBe(0)
  })

  it("uses the ducked target gain while a duck hold is in flight", async () => {
    const { factory, lastOpts } = recordingFactory()
    const ses = createSeslen({ sources: { synth: factory } })
    const ui = ses.bus("ui")
    ui.setVolume(0.8)
    ui.duck({ target: 0.2, holdSeconds: 5, attackSeconds: 0 })
    await ses.render("synth", { bus: "ui" })
    // Ducked target (0.2), not the bus's nominal volume (0.8).
    expect(lastOpts().gain).toBeCloseTo(0.2, 6)
  })

  it("falls back to the declared bus config when the context isn't booted", async () => {
    const { factory, lastOpts } = recordingFactory()
    const ses = createSeslen({
      sources: { synth: factory },
      buses: { music: { volume: 0.6 } },
    })
    await ses.render("synth", { bus: "music" })
    expect(lastOpts().gain).toBeCloseTo(0.6, 6)
    expect(liveContexts.length).toBe(0)
  })

  it("treats an undeclared bus as unity gain", async () => {
    const { factory, lastOpts } = recordingFactory()
    const ses = createSeslen({ sources: { synth: factory } })
    await ses.render("synth", { bus: "nope" })
    expect(lastOpts().gain).toBe(1)
  })
})

describe("render() isolation from the live graph", () => {
  it("leaves master, buses and the analyser untouched", async () => {
    const { factory } = recordingFactory()
    const ses = createSeslen({ sources: { synth: factory, tone: makeAudioBuffer() }, volume: 0.8 })
    await ses.play("tone") // boot the live context
    const live = liveContexts[0]!
    const master = live.createGain.mock.results[0]?.value as ReturnType<typeof makeGain>
    const ui = ses.bus("ui")
    ui.setVolume(0.4)
    const tap = ses.analyser()

    // Snapshot live wiring after the analyser tap is installed.
    const masterGain = master.gain.value
    const disconnectCalls = master.disconnect.mock.calls.length
    const connectCalls = master.connect.mock.calls.length
    const liveGainNodes = live.createGain.mock.calls.length

    await ses.render("synth", { bus: "ui" })
    await ses.render("tone", { bus: "ui" })

    // Nothing on the live graph was created, disconnected or re-wired.
    expect(live.createGain.mock.calls.length).toBe(liveGainNodes)
    expect(master.disconnect.mock.calls.length).toBe(disconnectCalls)
    expect(master.connect.mock.calls.length).toBe(connectCalls)
    expect(master.gain.value).toBe(masterGain)
    expect(ui.getVolume()).toBeCloseTo(0.4, 6)

    // The analyser tap still delivers data.
    tap.getWaveform(new Uint8Array(8))
    const analyserNode = live.createAnalyser.mock.results[0]?.value as ReturnType<
      typeof makeAnalyser
    >
    expect(analyserNode.getByteTimeDomainData).toHaveBeenCalledTimes(1)

    // Live playback still works afterwards.
    const h = await ses.play("tone")
    expect(h).not.toBeNull()
    expect(h!.done).toBe(false)
  })

  it("uses the snapshot taken at render start even if the mixer changes mid-render", async () => {
    const { factory, lastOpts } = recordingFactory()
    const ses = createSeslen({ sources: { synth: factory }, volume: 0.5 })
    const ui = ses.bus("ui")
    ui.setVolume(0.4)

    deferRendering = true
    const p = ses.render("synth", { bus: "ui" })
    // The offline render is parked inside startRendering — change the live
    // mixer while it's in flight.
    ses.setVolume(0.1)
    ui.setVolume(0.05)
    ses.mute()
    flushRendering()

    const wav = (await p) as Blob
    expect(wav).toBeInstanceOf(Blob)
    // Snapshot at render start: master 0.5 × bus 0.4 — not the mid-render values.
    expect(lastOpts().gain).toBeCloseTo(0.2, 6)

    // The live mixer kept the post-render state.
    expect(ses.isMuted()).toBe(true)
    expect(ui.getVolume()).toBeCloseTo(0.05, 6)
  })
})
