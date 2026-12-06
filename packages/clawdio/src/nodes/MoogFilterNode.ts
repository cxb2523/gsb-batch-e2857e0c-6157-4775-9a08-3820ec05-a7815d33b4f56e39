import MoogWorklet from "@/workers/moog.ts?worker&url";
import "clawdio-moog/clawdio_moog_bg.wasm?no-inline";
import MoogWasmPath from "clawdio-moog/clawdio_moog_bg.wasm?url&no-inline";
import { CustomAudioWorkletNode } from "./types";
import { assertNode, createWorkletNode } from "./utils";

export type MoogNodeParams = {
  cutoff: number;
  resonance: number;
};

export type MoogNode = CustomAudioWorkletNode & {
  setResonance: (resonance: number) => void;
  setCutoff: (cutoff: number) => void;
  /**
   * Last values passed to the setters. These are the values the worklet has
   * been told about - not necessarily the ones the WASM module has applied
   * yet, since it clamps them and may not have finished initialising.
   */
  getParams: () => MoogNodeParams;
};

const DEFAULT_CUTOFF = 0.065;
const DEFAULT_RESONANCE = 3.5;

/**
 * Creates a Moog audio worklet node and initializes it's WASM module.
 * Returns the AudioWorkletNode and helpful setter functions for parameters
 *
 * Cutoff and resonance can be changed at any time after this resolves. The
 * messages are sent to the worklet, which writes them into the WASM module
 * (applied on the next processing batch) or caches them until the module is
 * ready, so updates never reset the filter state or get lost.
 * @returns MoogNode
 */
const createMoogNode = async (
  audioCtx: AudioContext,
  cutoff = DEFAULT_CUTOFF,
  resonance = DEFAULT_RESONANCE
) => {
  let nodeRef: AudioWorkletNode | null = null;

  let params: MoogNodeParams = { cutoff, resonance };

  // Setter functions to communicate with worklet params
  const setResonance = (newResonance: number) => {
    params = { ...params, resonance: newResonance };
    nodeRef?.port.postMessage({ type: "set-resonance", data: newResonance });
  };

  const setCutoff = (newCutoff: number) => {
    params = { ...params, cutoff: newCutoff };
    nodeRef?.port.postMessage({ type: "set-cutoff", data: newCutoff });
  };

  const getParams = () => ({ ...params });

  // Create the node and return it
  nodeRef = await createWorkletNode(
    audioCtx,
    MoogWasmPath,
    MoogWorklet,
    "clawdio-moog",
    {
      resonance,
      cutoff,
    }
  );

  assertNode(nodeRef, "Moog");

  return {
    node: nodeRef,
    setResonance,
    setCutoff,
    getParams,
  } as MoogNode;
};

export default createMoogNode;
