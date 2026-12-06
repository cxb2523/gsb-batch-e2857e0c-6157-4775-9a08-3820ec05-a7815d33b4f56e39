import { Meteor } from 'meteor/meteor'
import { each, isNumber } from 'lodash'

import { Tones } from '/imports/api/tones';
Meteor.subscribe('tones');

import { Sounds } from '/imports/api/sounds';
Meteor.subscribe('sounds');

// Take the code that generates a tone and inject into the o/options array the
// current value of each parameter (the knob values held in the tones doc).
// Every lookup is defensive so a "save" click on a sound that was deleted or
// is being rebuilt is ignored safely instead of throwing.
export let updateParamsInCode = (soundId, toneId) => {
  const sound = Sounds.findOne(soundId)
  const tone = Tones.findOne(toneId)

  // deleted sound or tone: nothing to save
  if (!sound || !tone || !tone.options || !tone.options.vars) return false

  let newCode = sound.code
  each(tone.options.vars, v => {
    if (!v || !v[0] || !v[1]) return

    const regString = `\\[(\\'|\\")${v[0]}(\\'|\\")\\,(.+)\\,(.+)\\,(.+)\\,(.+)(\\,(.+))*\\]`
    const regex = new RegExp(regString, "gi")

    const nameProp = v[0]
    const newValue = isNumber(v[1].persistedValue) ? v[1].persistedValue : v[1][nameProp]

    newCode = newCode.replace(regex, `['${v[0]}',$3,$4,$5,${newValue}]`)
  })

  Meteor.call('sounds.updateCode', soundId, newCode)
  return true
}
