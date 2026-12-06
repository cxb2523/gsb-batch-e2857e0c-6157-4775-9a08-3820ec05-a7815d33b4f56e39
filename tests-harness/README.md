# Rebuild engine test harness

The app normally runs under Meteor with a browser AudioContext. This harness
exercises the **real** engine sources
(`imports/client/components/player/tones.js`, `sounds.js` and
`code/updateParamsInCode.js`) with tiny in-process mocks for Tone.js,
Meteor, Mongo and lodash — no Meteor install or browser needed.

Run it with plain Node:

```
node tests-harness/run-tests.js
```

It verifies the acceptance criteria of the rebuild chain:

- `window.tones` always mirrors the current sound set exactly
- leaving / muted sounds are fully stopped and disposed (live Tone node
  count decreases, no undisposed nodes remain)
- every `Tone.Transport` event a sound registered is cleared on rebuild, so
  repeated song switches never accumulate duplicate scheduling
- adding one sound or muting one sound leaves every other sound's live
  nodes and transport events untouched (selective rebuild)
- renaming a sound never rebuilds it
- knob changes apply to the live tone and persist into the `tones`
  collection, including both `Tone.Param`-style (`.value`) and plain
  numeric-property targets
- a knob change that arrives while a rebuild is in flight is buffered and
  applied to the rebuilt tone
- knob / save operations on a deleted sound or tone are safe no-ops
- mixer "save" writes the current knob value back into the sound's code and
  a rebuild from that code restores the same value
- a syntax error in one sound is reported without tearing the others down
- `teardownAll` releases every node and transport event while the
  Transport's loop configuration stays usable
