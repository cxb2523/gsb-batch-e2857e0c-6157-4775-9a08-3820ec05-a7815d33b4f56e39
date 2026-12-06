import React from 'react';
import RScheduledSource from './../base/scheduled-source.js';

export default class RConstantSource extends RScheduledSource {
  constructor(props) {
    super(props);

    this.params = {
      offset: props.offset
    };

    this.instantiateNode = this.instantiateNode.bind(this);
    this.readyToPlay = true;
  }

  onEnded(e) {
    super.onEnded(e);
    if (this.props.onEnded) this.props.onEnded(e);
  }

  instantiateNode() {
    const node = this.context.audio.createConstantSource();

    this.node = node;
    this.attachEndedListener(node);

    this.context.nodes.set(this.props.identifier, node);

    this.updateParams(this.props);

    return node;
  }

  componentWillMount() {
    super.componentWillMount();
    this.instantiateNode();
  }
}
