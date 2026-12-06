import Tone from 'tone';
import { Meteor } from 'meteor/meteor'

import { Tones } from '/imports/api/tones';
import { each, find, get, isNumber, round, filter, isFunction, keyBy } from 'lodash';

Meteor.subscribe('tones');

// ---------------------------------------------------------------------------
// LIVE TONE REGISTRY
// ---------------------------------------------------------------------------
// `window.tones` is the unique, authoritative registry of the sounds that are
// currently playing. Every entry is rebuilt from the "current sound set" by
// rebuildEngine() and every entry holds:
//   {
//     soundId, name, tone, options, elementsToDispose,
//     transportEvents: [ids],   // Transport callbacks owned by this sound
//     scheduledJobs:  [ids],    // stop/dispose jobs scheduled for this sound
//   }
//
// The same array instance is kept for the whole lifetime of the app and is
// mutated in place (splice) so that references handed to the mixer UI never
// silently point at a stale array.
tones = []
window.tones = tones

export let getToneType = tone => {
  if (typeof tone === 'number') return 'transport-event'
  else if (typeof tone === 'object') return 'loop'

  return false
}

// ---------------------------------------------------------------------------
// TRANSPORT EVENT TRACKING
// ---------------------------------------------------------------------------
// User sound code (and our own start/stop jobs) registers callbacks on the
// shared Tone.Transport. To be able to fully release a sound we need to know
// every event it registered, so the scheduling entry points are wrapped once.
let transportWrapped = false

export let ensureTransportTracking = () => {
  if (transportWrapped) return
  transportWrapped = true

  const rawSchedule = Tone.Transport.schedule.bind(Tone.Transport)
  const rawScheduleRepeat = Tone.Transport.scheduleRepeat.bind(Tone.Transport)
  const rawScheduleOnce = Tone.Transport.scheduleOnce.bind(Tone.Transport)
  const rawClear = Tone.Transport.clear.bind(Tone.Transport)

  Tone.Transport.schedule = function (callback, time) {
    const id = rawSchedule(callback, time)
    engine.currentEvents && engine.currentEvents.push(id)
    return id
  }
  if (rawScheduleRepeat) {
    Tone.Transport.scheduleRepeat = function (callback, interval, time) {
      const id = rawScheduleRepeat(callback, interval, time)
      engine.currentEvents && engine.currentEvents.push(id)
      return id
    }
  }
  Tone.Transport.scheduleOnce = function (callback, time) {
    const id = rawScheduleOnce(callback, time)
    engine.currentEvents && engine.currentEvents.push(id)
    return id
  }
  Tone.Transport.clear = function (id) {
    if (id == null) return
    const bucket = engine.currentEvents
    if (bucket) {
      const idx = bucket.indexOf(id)
      if (idx !== -1) bucket.splice(idx, 1)
    }
    return rawClear(id)
  }
}

// ---------------------------------------------------------------------------
// TONE LIFECYCLE HELPERS
// ---------------------------------------------------------------------------

// Stop a sound's main tone and remember the scheduled job so it can be
// cancelled if the sound is rebuilt again before the job runs.
export let stopTone = (entry) => {
  const tone = entry && entry.tone
  if (!tone) return
  const type = getToneType(tone)

  if (type === 'loop') {
    const jobId = Tone.Transport.scheduleOnce(() => {
      try { tone.stop() } catch (e) { console.log('error when stop() :' + e.message) }
    }, 1)
    entry.scheduledJobs.push(jobId)
  } else if (type === 'transport-event') {
    Tone.Transport.clear(tone)
  }
}

export let startTone = (entry) => {
  const tone = entry && entry.tone
  if (!tone) return
  const type = getToneType(tone)
  if (type === 'loop') {
    const jobId = Tone.Transport.scheduleOnce(() => {
      try { tone.start(0) } catch (e) { console.log('error when start() :' + e.message) }
    }, 1)
    entry.scheduledJobs.push(jobId)
  }
}

let safeDispose = element => {
  if (element && isFunction(element.dispose)) {
    try { element.dispose() } catch (e) { console.log('error when dispose() :' + e.message) }
  }
}

// Fully tear one registry entry down: cancel pending jobs, clear every
// Transport event it registered, stop its tone and dispose all its nodes.
export let teardownEntry = (entry) => {
  if (!entry) return

  // 1. cancel stop/dispose jobs that have not fired yet
  each(entry.scheduledJobs, id => Tone.Transport.clear(id))
  entry.scheduledJobs = []

  // 2. clear every repeating/one-shot Transport event the sound created
  each(entry.transportEvents, id => Tone.Transport.clear(id))
  entry.transportEvents = []

  // 3. stop the main tone immediately
  try { stopTone(entry) } catch (e) { console.log('error when stopTone() :' + e.message) }
  // stopTone just scheduled a stop job: cancel it as well, the nodes are
  // going to be disposed right away.
  each(entry.scheduledJobs, id => Tone.Transport.clear(id))
  entry.scheduledJobs = []

  // 4. dispose every Tone node the sound code created (main tone included
  //    when present in elementsToDispose)
  each(entry.elementsToDispose, e => safeDispose(e))
  if (entry.tone && isFunction(entry.tone.dispose) &&
      !(entry.elementsToDispose || []).includes(entry.tone)) {
    safeDispose(entry.tone)
  }
}

// for each option var defined in the o array, apply the init value (v[5])
export let initTonesModifiers = (vars) => {
  each(vars, v => {
    // ['pitchDecay', synth, 0, 0.5, 0.001, 0] -> last item is the init value
    if (isNumber(v[5])) {
      isNumber(v[1][v[0]]) ? v[1][v[0]] = round(v[5], 5) : v[1].value = v[5]
    }
  })
}

// persist the window.tones object to the meteor collection
export let persistTone = entry => {
  if (!get(entry, 'options.vars')) return false
  each(entry.options.vars, (v, i) => {
    if (!v[1]) {
      console.warn(`the options ${v[0]} is not interpreted as its value is null`)
      entry.options.vars.splice(i, 1)
      return false
    }
    if (v[1].value) v[1].persistedValue = v[1].value
  })
  Meteor.call('tones.insert', entry, (err, insertedId) => {
    // remember the collection id so the mixer can update this exact document
    // (and so "save" writes the knob values back to the right sound code)
    if (!err && insertedId) entry._id = insertedId
  })
}

// ---------------------------------------------------------------------------
// REBUILD ENGINE
// ---------------------------------------------------------------------------
// The single code path used by song switching, sound add/remove, mute toggles
// and code updates. The "current sound set" is the only input.
const engine = {
  generation: 0,        // every rebuild gets a new id, stale rebuilds no-op
  currentEvents: null,  // transport events created by the sound being built
  pendingParams: {}     // soundId -> {varName: value} knob changes during rebuild
}

export let getGeneration = () => engine.generation

// Knob changes that arrive while a rebuild is in flight are buffered here so
// they are applied to the freshly built tone instead of being dropped or
// written onto a disposed object.
export let bufferParamChange = (soundId, varName, value) => {
  if (!engine.pendingParams[soundId]) engine.pendingParams[soundId] = {}
  engine.pendingParams[soundId][varName] = value
}

export let applyBufferedParams = (entry) => {
  const buffered = engine.pendingParams[entry.soundId]
  if (!buffered) return
  each(entry.options.vars, v => {
    if (!isNumber(buffered[v[0]])) return
    applyParamToEntry(entry, v[0], buffered[v[0]])
  })
  delete engine.pendingParams[entry.soundId]
}

// Apply one parameter value to a live entry. Shared by buffered changes, the
// mixer and the collection observer; never throws on stale/missing data.
// Routing depends on the target shape, not on persistedValue:
//   - a Tone.Param-like object (has a `value` property) -> write value and
//     remember it as persistedValue so save/rebuild can restore it
//   - a node exposing a plain numeric property           -> write the property
export let applyParamToEntry = (entry, nameProp, value) => {
  if (!entry || !entry.options || !entry.options.vars) return
  const variable = find(entry.options.vars, v => v && v[0] === nameProp)
  if (!variable || !variable[1]) return

  const target = variable[1]
  if (target && typeof target === 'object' && ('value' in target)) {
    target.value = value
    target.persistedValue = value
  } else {
    target[nameProp] = value
  }
}

export let findEntryBySoundId = soundId => find(window.tones, { soundId })

// Remove one sound from the live registry (full release). Safe to call for a
// sound that is not playing anymore.
export let removeSoundEntry = (sound) => {
  const soundId = (sound && sound._id) || sound
  const idx = window.tones.findIndex(t => t.soundId === soundId)
  if (idx === -1) return

  const entry = window.tones[idx]
  teardownEntry(entry)
  window.tones.splice(idx, 1)
  delete engine.pendingParams[soundId]
  Meteor.call('tones.removeFromSoundId', soundId)
}

// Build one sound (eval must be injected to avoid a circular import with
// sounds.js) and register it. Returns {status, body}.
export let buildSoundEntry = (sound, evalCode) => {
  const entry = {
    soundId: sound._id,
    name: sound.name,
    code: sound.code,
    tone: null,
    elementsToDispose: [],
    options: {},
    transportEvents: [],
    scheduledJobs: []
  }

  // Arm transport tracking BEFORE evaluating the user code: every
  // Tone.Transport.schedule*(...) call the sound makes belongs to this entry
  // and must be cleared when the sound is rebuilt.
  engine.currentEvents = entry.transportEvents
  let result
  try {
    result = evalCode(sound.code)
    if (result.status === 'err') return result

    const built = result.body
    entry.tone = built.c
    entry.elementsToDispose = built.e
    entry.options = built.o

    startTone(entry)
    window.tones.push(entry)
    initTonesModifiers(entry.options.vars)
    applyBufferedParams(entry)
    persistTone(entry)
  } finally {
    engine.currentEvents = null
  }
  return { status: 'ok', body: entry }
}

// Rebuild the whole live set from the given sound collection.
//   1. stop & release every sound that no longer belongs to the set
//   2. (re)build every sound in the set (muted sounds are simply not built)
// Rebuilds are serialized with a generation token: any rebuild that gets
// superseded before it finishes aborts without touching the registry.
export let rebuildEngine = (sounds, evalCode, callbacks) => {
  ensureTransportTracking()

  const generation = ++engine.generation
  const alive = (sounds || []).filter(Boolean)
  const desired = keyBy(alive, '_id')
  const cbs = callbacks || {}

  // ---- phase 1: tear down sounds that disappeared or became muted -------
  const staleEntries = filter(window.tones, entry => {
    const sound = desired[entry.soundId]
    return !sound || sound.muted
  })
  each(staleEntries, entry => removeSoundEntry({ _id: entry.soundId }))

  if (generation !== engine.generation) return generation

  // ---- phase 2: build only sounds that are new or whose code changed -----
  each(alive, sound => {
    if (generation !== engine.generation) return false
    if (sound.muted) return

    const existing = findEntryBySoundId(sound._id)
    if (existing) {
      // unchanged sound: keep its nodes and transport events exactly as they
      // are; only keep display metadata in sync (no persistence round-trip,
      // the mixer reads fresh documents and a later code change rebuilds and
      // re-persists the entry anyway)
      if (existing.code === sound.code) {
        existing.name = sound.name
        return
      }
      // code changed: release the old entry before building the new one
      removeSoundEntry(sound)
      if (generation !== engine.generation) return false
    }

    const result = buildSoundEntry(sound, evalCode)
    if (result.status === 'err') {
      isFunction(cbs.onError) && cbs.onError(result.body, sound)
    } else {
      isFunction(cbs.onBuilt) && cbs.onBuilt(result.body, sound)
    }
  })

  return generation
}

// Release everything (Player unmount). The Transport itself keeps running if
// the caller does not stop it; no owned event is left behind either way.
export let teardownAll = () => {
  const generation = ++engine.generation
  each(window.tones.slice(), entry => removeSoundEntry({ _id: entry.soundId }))
  engine.pendingParams = {}
  return generation
}

// ---------------------------------------------------------------------------
// COLLECTION OBSERVER (mixer knob changes persisted by other screens)
// ---------------------------------------------------------------------------
// Every lookup is defensive: a tones document can change while the matching
// sound is being rebuilt or after it was deleted. Such changes must be
// ignored safely, never crash the app, and (when a rebuild is in flight) be
// buffered for the fresh entry.
export let observeTones = () => {
  return Tones.find().observeChanges({
    changed: function (id, field) {
      const doc = Tones.findOne(id)
      if (!doc || !doc.soundId) return

      const vars = field && field.options && field.options.vars
      if (!vars) return

      const entry = findEntryBySoundId(doc.soundId)
      if (!entry) {
        // rebuild in flight (or sound gone): remember latest knob values
        each(vars, v => {
          if (v && v[1] && isNumber(v[1].persistedValue)) {
            bufferParamChange(doc.soundId, v[0], v[1].persistedValue)
          }
        })
        return
      }

      each(vars, (v, i) => {
        if (!v || !entry.options || !entry.options.vars || !entry.options.vars[i]) return
        const nameProp = entry.options.vars[i][0]
        if (v[1] && isNumber(v[1].persistedValue)) {
          applyParamToEntry(entry, nameProp, v[1].persistedValue)
        } else if (v[1] && v[1][nameProp] != null) {
          applyParamToEntry(entry, nameProp, v[1][nameProp])
        }
      })
    }
  })
}
