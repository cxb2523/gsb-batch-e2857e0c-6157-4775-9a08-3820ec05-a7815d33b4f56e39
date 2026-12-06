import init, { MoogModule } from "clawdio-moog";
import type {
  AudioWorkletEventMessage,
  AudioWorkletInitWasmEvent,
} from "./types";
import { initWasm } from "./utils";

export interface MoogEventInitModule
  extends AudioWorkletEventMessage<MoogOptions> {
  type: "init-module";
  data: MoogOptions;
}

export interface MoogEventSetCutoff extends AudioWorkletEventMessage<number> {
  type: "set-cutoff";
  data: number;
}
export interface MoogEventSetResonance
  extends AudioWorkletEventMessage<number> {
  type: "set-resonance";
  data: number;
}

export type MoogOptions = {
  cutoff: number;
  resonance: number;
};

const DEFAULT_CUTOFF = 0.065;
const DEFAULT_RESONANCE = 3.5;

class MoogWorklet extends AudioWorkletProcessor {
  worklet: MoogModule | null = null;
  cutoff = DEFAULT_CUTOFF;
  resonance = DEFAULT_RESONANCE;

  /**
   * Parameters received while the WASM module was still being set up.
   * They are replayed when `init-module` creates the module so early
   * parameter updates are never dropped.
   */
  pendingCutoff: number | null = null;
  pendingResonance: number | null = null;

  constructor() {
    super();

    this.port.onmessage = (event) => this.onmessage(event.data);
  }

  onmessage = (
    event:
      | AudioWorkletInitWasmEvent
      | MoogEventInitModule
      | MoogEventSetCutoff
      | MoogEventSetResonance
  ) => {
    // Handle loading WASM module
    initWasm(event as AudioWorkletInitWasmEvent, init, this.port);

    if (event.type === "init-module") {
      const { cutoff = DEFAULT_CUTOFF, resonance = DEFAULT_RESONANCE } =
        event.data ?? {};

      // Any parameter update that arrived before the module existed wins
      // over the values that were used when the node was created.
      this.cutoff = this.pendingCutoff ?? cutoff;
      this.resonance = this.pendingResonance ?? resonance;

      this.worklet = MoogModule.new(this.cutoff, this.resonance);

      // Values are now live inside the module, so cached messages are spent.
      this.pendingCutoff = null;
      this.pendingResonance = null;
    }

    // Setters for internal properties (since we can't mutate this directly)
    if (event.type === "set-cutoff") {
      this.cutoff = event.data;

      // Write through to the WASM module immediately when available so the
      // change applies on the next processing batch. Otherwise cache it and
      // replay during `init-module`.
      if (this.worklet == null) {
        this.pendingCutoff = event.data;
      } else {
        this.worklet.set_cutoff(event.data);
      }
    }
    if (event.type === "set-resonance") {
      this.resonance = event.data;

      if (this.worklet == null) {
        this.pendingResonance = event.data;
      } else {
        this.worklet.set_resonance(event.data);
      }
    }
  };

  process(inputs: Float32Array[][], outputs: Float32Array[][]) {
    // Check if we have worklet initialized
    if (this.worklet == null) return true;

    inputs.forEach((channels, channelIndex) => {
      channels.forEach((inputSamples, sampleIndex) => {
        // We check again since TS insists (and maybe it changes over course of loop?)
        if (this.worklet == null) return true;

        // Process samples using Rust WASM module
        const processing = this.worklet.process(inputSamples);

        // Make sure you loop through each output value and assign it manually
        // can't just assign a whole array
        processing.forEach(
          (val, index) => (outputs[channelIndex][sampleIndex][index] = val)
        );
      });
    });

    // outputs = inputs;

    return true;
  }
}

registerProcessor("clawdio-moog", MoogWorklet);
