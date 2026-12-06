import React from 'react';

import styled from 'styled-components';

import { Meteor } from 'meteor/meteor'

import Knob from './knob/Knob';
import { updateParamsInCode } from '../code/updateParamsInCode';
import { Sounds } from '/imports/api/sounds';
import { findEntryBySoundId, bufferParamChange, applyParamToEntry } from '../player/tones';

Meteor.subscribe('sounds');

export default class MixTable extends React.Component {
  // A knob was moved. The value must always reach the *current* live tone of
  // the sound:
  //  - live entry present           -> apply to the audible Tone object AND
  //                                    persist through the plain collection doc
  //  - rebuild in flight            -> buffer, the rebuilt tone picks it up
  //  - sound deleted                -> ignore safely
  changeValue = (tone, i, value) => {
    const variable = tone.options && tone.options.vars && tone.options.vars[i]
    if (!variable) return

    const nameProp = variable[0]
    const live = findEntryBySoundId(tone.soundId)

    if (live) {
      // 1. audible change on the real Tone object
      applyParamToEntry(live, nameProp, value)

      // 2. mirror the value onto the plain collection document before
      //    persisting it (never send live Tone nodes over the wire)
      const docTarget = variable[1]
      if (docTarget && typeof docTarget === 'object' && ('value' in docTarget)) {
        docTarget.value = value
        docTarget.persistedValue = value
      } else {
        docTarget[nameProp] = value
      }
      Meteor.call('tones.update', tone)
    } else if (Sounds.findOne(tone.soundId)) {
      // the sound still exists but is being rebuilt (or muted): keep the
      // latest knob value for its next live entry
      bufferParamChange(tone.soundId, nameProp, value)
    }
    // otherwise the sound was deleted: ignore the knob move safely
  }

  saveParamsTone = tone => {
    // deleted sound / tone: ignore safely
    if (!tone || !tone._id || !tone.soundId) return
    updateParamsInCode(tone.soundId, tone._id)
  }

	render() {
		return (
      <Table>
        {this.props.tones.map(tone => (
          <SoundMixer key={tone.soundId}>
            <SoundName>{tone.name}</SoundName>
            <div>
               {(tone.options && tone.options.vars) && tone.options.vars.map((v,i) => {
                  const target = v[1]
                  const isParam = target && typeof target === 'object' && ('value' in target)
                  const displayVal = isParam
                    ? (target.persistedValue != null ? target.persistedValue : target.value)
                    : target[v[0]]
                  return (
                    <Knob
                      key={`${tone._id}-${i}`}
                      name={v[0]}
                      val={displayVal}
                      min={v[2]}
                      max={v[3]}
                      step={v[4]}
                      initVal={v[5]}
                      onValueChange={this.changeValue.bind(this, tone, i)} />
                  )
               })}
            </div>
            <div onClick={this.saveParamsTone.bind(this, tone)}>save</div>
          </SoundMixer>
          )
        )}
        <Clear></Clear>
      </Table>
    )
  }
}

//
// CSS
//

const Table = styled.div`

`;

const Clear = styled.div`
  clear: both;
`;

const SoundName = styled.div`
  padding: 10px;
  background: #dfdfdf;
  text-align: center;
`;

const SoundMixer = styled.div`
  background: #f3f3f3;
  max-width: 50%;
  margin: 5px;
  float: left;
`;
