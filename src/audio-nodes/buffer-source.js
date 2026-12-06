import React from 'react';
import RScheduledSource from './../base/scheduled-source.js';

export default class RBufferSource extends RScheduledSource {
  constructor(props) {
    super(props);

    this.params = {
      buffer: props.buffer || null,
      detune: props.detune || 0,
      loop: props.loop || false,
      loopStart: props.loopStart || 0,
      loopEnd: props.loopEnd || 0,
      playbackRate: props.playbackRate || 1
    };

    this.instantiateNode = this.instantiateNode.bind(this);
  }

  /**
   * Creates a brand new AudioBufferSourceNode for the current props.
   *
   * The RScheduledSource lifecycle calls this both on mount and whenever the
   * current node has to be replaced (natural end or a scheduling-prop change);
   * the caller is responsible for disposing the previous node first.
   */
  instantiateNode() {
    const node = this.context.audio.createBufferSource();

    this.node = node;
    this.attachEndedListener(node);
    this.context.nodes.set(this.props.identifier, node);

    this.updateParams(this.props);

    return node;
  }

  // RScheduledSource rebuilds the node and reconnects it on natural end;
  // here we only forward the consumer-facing callback.
  onEnded(e) {
    super.onEnded(e);
    if (this.props.onEnded) this.props.onEnded(e);
  }

  componentWillMount() {
    super.componentWillMount();
    this.instantiateNode();
  }

  componentDidMount() {
    this.readyToPlay = !!this.props.buffer;
    super.componentDidMount();
  }

  // we need to make a new AudioBufferSourceNode after playback ends
  shouldStartWithPropsChange(prevProps, currentProps) {
    return prevProps.buffer !== currentProps.buffer;
  }

  componentDidUpdate(prevProps, prevState) {
    this.readyToPlay = !!this.props.buffer;
    super.componentDidUpdate(prevProps, prevState);
  }
}
