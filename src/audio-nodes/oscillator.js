import React from 'react';
import RScheduledSource from './../base/scheduled-source.js';

export default class ROscillator extends RScheduledSource {
  constructor(props) {
    super(props);

    this.params = {
      frequency: props.frequency,
      detune: props.detune,
      type: props.type,
      periodicWave: props.periodicWave
    };

    this.instantiateNode = this.instantiateNode.bind(this);
    this.readyToPlay = true;
  }

  onEnded(e) {
    super.onEnded(e);
    if (this.props.onEnded) this.props.onEnded(e);
  }

  instantiateNode() {
    const node = this.context.audio.createOscillator();

    this.node = node;
    this.attachEndedListener(node);

    if (this.props.periodicWave) {
      node.setPeriodicWave(this.props.periodicWave);
    }

    this.context.nodes.set(this.props.identifier, node);

    this.updateParams(this.props);

    return node;
  }

  componentWillMount() {
    super.componentWillMount();
    this.instantiateNode();
  }

  componentWillReceiveProps(nextProps) {
    super.componentWillReceiveProps(nextProps);

    if (this.props.periodicWave !== nextProps.periodicWave && this.node) {
      this.node.setPeriodicWave(nextProps.periodicWave);
    }
  }
}
