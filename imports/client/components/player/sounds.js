import { evalCode } from '../code/evalCode';
import {
  rebuildEngine,
  buildSoundEntry,
  removeSoundEntry,
  teardownAll
} from './tones';

// `window.tones` is created and owned by ./tones (the rebuild engine).
// This module only forwards the legacy entry points used by Player so all
// mutations go through the single rebuild chain.

// Rebuild the whole live set. Called on mount and whenever the selected
// song's sound set changes (song switch, add/remove, mute, code update).
export let updateAllSounds = (sounds, callbacks) =>
  rebuildEngine(sounds, evalCode, callbacks)

// Legacy entry point used by the per-sound watcher: tear the sound down and
// rebuild only that sound through the same primitives as the full chain.
// A muted sound is simply removed from the set.
export let updateSound = (sound) => {
  if (sound.muted) {
    removeSoundEntry(sound)
    return { status: 'ok' }
  }

  removeSoundEntry(sound)
  return buildSoundEntry(sound, evalCode)
}

// Legacy entry point: fully release a sound. Safe when already gone.
export let removeSound = (sound) => removeSoundEntry(sound)

// Release the whole live set (Player unmount).
export let teardownAllSounds = () => teardownAll()
