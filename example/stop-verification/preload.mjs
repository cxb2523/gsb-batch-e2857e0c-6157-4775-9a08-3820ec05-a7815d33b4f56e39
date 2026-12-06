// Preload entry: installs the Web Audio / AudioWorklet globals before any
// library module is imported (ESM imports evaluate before the test body runs).
import { installWorkletGlobals } from './mocks.mjs'

installWorkletGlobals()
