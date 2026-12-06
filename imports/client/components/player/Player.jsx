import { Meteor } from 'meteor/meteor'

import React from 'react';

import Tone from 'tone';

import styled from 'styled-components';

import { updateAllSounds, teardownAllSounds } from './sounds';
import { observeTones } from './tones';

// Compact fingerprint of the "current playing sound set". Only the membership,
// mute state and code of a sound affect audio; name/tag changes must not
// trigger a rebuild. Order is normalized so reorderings stay a no-op.
const signatureOf = (sounds) =>
  (sounds || [])
    .filter(Boolean)
    .map(s => `${s._id}|${s.muted ? 1 : 0}|${s.code}`)
    .sort()
    .join(';;')

export default class Player extends React.Component {

  constructor(props){
    super(props)
    this.state = {
      codeErrors: false
    }
    this.lastSignature = null
  }

  componentDidMount () {
    // clean all the meteor collection replication of the window.tones object
    Meteor.call('tones.removeAll')

    Tone.Transport.start('+0.1')
    Tone.Transport.loopEnd = '2m'
    Tone.Transport.loop = true
    window.Tone = Tone

    Tone.context.latencyHint = "interactive"

    this.observerHandle = observeTones()

    // build the initial live set: mount uses the same rebuild chain as every
    // later change
    this.rebuild(this.props.sounds)
  }
  // The "current playing sound set" is the only source of truth: any relevant
  // change (song switch, sound add/remove, mute toggle, code update) goes
  // through the exact same rebuild chain.
  componentWillReceiveProps(nextProps) {
    const nextSignature = signatureOf(nextProps.sounds)
    if (nextSignature === this.lastSignature) return
    this.rebuild(nextProps.sounds)
  }

  rebuild = (sounds) => {
    const errors = []
    updateAllSounds(sounds, {
      onError: (message) => errors.push(message)
    })
    this.lastSignature = signatureOf(sounds)

    this.setState({
      codeErrors: errors.length ? errors.join('\n') : false
    })
  }

  componentWillUnmount () {
    // stop reacting to collection changes before releasing everything
    this.observerHandle && this.observerHandle.stop && this.observerHandle.stop()

    // release every live tone and clear the transport events they own;
    // the transport loop itself is stopped as before
    teardownAllSounds()
    Tone.Transport.stop()
  }

	render() {
    let errors = this.state.codeErrors ? this.state.codeErrors : 'no synthax error'

		return (
      <div>
        <Result error={this.state.codeErrors}> {errors} </Result>
      </div>

    )
  }
}

const Result = styled.p`
  color: ${props => props.error ? 'red' : 'green'};
`;
