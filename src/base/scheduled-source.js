import React from 'react';
import RAudioNode from './audio-node.js';

/**
 * Any RAudioNode that can be scheduled to start/end is a RScheduledSource
 *
 * A scheduled source node (AudioBufferSourceNode / OscillatorNode /
 * ConstantSourceNode) is single-use: it can only be `start()`ed once and it
 * is dead after its `ended` event. This base class therefore owns the whole
 * lifecycle of the *current* node so that a source component always has
 * exactly one live AudioNode connected to the current destinations:
 *
 *   mount        -> instantiateNode() + connect + schedule()
 *   natural end  -> dispose the ended node, build a fresh one, re-connect
 *   start/stop
 *   prop change  -> if a playback was already scheduled, stop/disconnect and
 *                   unregister the old node, build a replacement and schedule
 *                   it exactly once with the new props
 *   unmount      -> flag the component as gone, stop/disconnect the node and
 *                   remove its registry record; late `ended` events are ignored
 *
 * @class      RScheduledSource (name)
 */
export default class RScheduledSource extends RAudioNode {
  constructor(props) {
    super(props);
    this.readyToPlay = false;
    // whether the current `this.node` has already had start() called on it
    this.playbackScheduled = false;
    // set once the component is unmounted; guards all asynchronous callbacks
    this.isUnmounted = false;

    this.onEnded = this.onEnded.bind(this);
    this.schedule = this.schedule.bind(this);
    this.reschedule = this.reschedule.bind(this);
    this.rebuildNode = this.rebuildNode.bind(this);
    this.disposeCurrentNode = this.disposeCurrentNode.bind(this);
    this.attachEndedListener = this.attachEndedListener.bind(this);
    this.detachEndedListener = this.detachEndedListener.bind(this);
  }

  /**
   * Attaches the `ended` listener for a freshly created node.
   *
   * The wrapper is bound to the exact node it was created for and verifies
   * that the component still owns that node when the event fires. This makes
   * late `ended` events from nodes replaced by a prop change (or from a node
   * whose component has unmounted) unable to trigger another rebuild.
   *
   * @param      {AudioScheduledSourceNode} node  The node to listen to
   * @return     {Function}                       The attached listener
   */
  attachEndedListener(node) {
    const handler = (event) => {
      if (this.isUnmounted || this.node !== node) return;
      this.onEnded(event);
    };

    if (node && typeof node.addEventListener === 'function') {
      node.addEventListener('ended', handler);
    }

    // keep a reference so the listener can be removed during disposal
    if (node) node.__rAudioEndedHandler = handler;

    return handler;
  }

  /**
   * Removes the `ended` listener previously attached with attachEndedListener.
   *
   * @param      {AudioScheduledSourceNode} node  The node to detach from
   */
  detachEndedListener(node) {
    if (!node) return;

    const handler = node.__rAudioEndedHandler;
    if (handler && typeof node.removeEventListener === 'function') {
      try {
        node.removeEventListener('ended', handler);
      } catch (e) {
        // the node may already be gone; detachment is best-effort
      }
    }

    try {
      delete node.__rAudioEndedHandler;
    } catch (e) {
      node.__rAudioEndedHandler = null;
    }
  }

  /**
   * Stops, disconnects and unregisters the node currently owned by this
   * component. After this call `this.node` is null and the registry no
   * longer points at the old node.
   *
   * @param      {Object}  options
   * @param      {boolean} options.stop  Whether to call stop() on the old node
   *                                     (true when replacing an active
   *                                     playback, false after natural end)
   * @return     {AudioNode|null}        The disposed node, if any
   */
  disposeCurrentNode({ stop = false } = {}) {
    const oldNode = this.node;

    if (!oldNode) {
      this.playbackScheduled = false;
      return null;
    }

    // Prevent a late `ended` event on this node from rebuilding the replacement.
    this.detachEndedListener(oldNode);

    if (stop && this.playbackScheduled && typeof oldNode.stop === 'function') {
      try {
        oldNode.stop();
      } catch (e) {
        // the source may already have reached its end / been stopped
      }
    }

    if (typeof oldNode.disconnect === 'function') {
      try {
        oldNode.disconnect();
      } catch (e) {
        // no connections (or already disconnected) — nothing to do
      }
    }

    // Synchronise the node registry: remove the old node's record before the
    // replacement registers under the same identifier. Only delete the key
    // when it still resolves to this node, so an in-flight identifier
    // migration performed by RAudioNode is never reverted.
    const registry = this.context && this.context.nodes;
    if (registry && this.props.identifier &&
        registry.get(this.props.identifier) === oldNode) {
      registry.delete(this.props.identifier);
    }

    this.node = null;
    this.playbackScheduled = false;

    return oldNode;
  }

  /**
   * Replaces the current node with a brand new one via the subclass
   * `instantiateNode` hook, registers it in context.nodes and connects it to
   * the current destinations.
   *
   * @param      {Object}  options
   * @param      {boolean} options.stopOldNode  Stop the previous node before
   *                                           disposing it
   * @return     {AudioNode|null}               The new live node
   */
  rebuildNode({ stopOldNode = false } = {}) {
    if (this.isUnmounted) return null;

    this.disposeCurrentNode({ stop: stopOldNode });

    // Overridden by concrete sources: creates the concrete AudioNode,
    // attaches its `ended` listener and registers it in context.nodes.
    this.instantiateNode();

    const newNode = this.node;
    if (!newNode) return null;

    // Guarantee the registry resolves to the live node even if a subclass
    // hook skipped the registration.
    if (this.context && this.context.nodes && this.props.identifier) {
      this.context.nodes.set(this.props.identifier, newNode);
    }

    this.connectToAllDestinations(this.props.destination, newNode);

    return newNode;
  }

  /**
   * Handles the natural end of the current playback. The ended node is
   * single-use, so it is replaced with a fresh node which is immediately
   * connected back to the component's current destinations. The replacement
   * is left unscheduled until the next schedule() call (mount, prop change or
   * buffer change).
   */
  onEnded(event) {
    if (this.isUnmounted) return;

    this.playbackScheduled = false;

    // Defensive guard for listeners attached by legacy subclasses directly
    // with this.onEnded: ignore events that belong to a replaced node.
    if (event && event.target && this.node && event.target !== this.node) return;

    this.rebuildNode({ stopOldNode: false });
  }

  /**
   * Schedules the current (fresh, never-started) node according to the
   * start/stop props. Guards ensure start() is never called twice on the same
   * node.
   */
  schedule() {
    if (this.isUnmounted || !this.node) return;

    const hasStart = typeof this.props.start === 'number';
    const hasStop = typeof this.props.stop === 'number';
    const startBeforeStop = !hasStop || this.props.start < this.props.stop;

    const shouldScheduleStart =
      hasStart &&
      this.readyToPlay &&
      !this.playbackScheduled &&
      startBeforeStop;

    if (shouldScheduleStart) {
      this.node.start(this.props.start || 0, this.props.offset || 0, this.props.duration);
      this.playbackScheduled = true;
    }

    if (hasStop && typeof this.node.stop === 'function') {
      this.node.stop(this.props.stop);
    }
  }

  /**
   * Tears down the already-scheduled node and re-schedules a replacement with
   * the latest props. This is the only path used when start/stop (or the
   * source's data, e.g. buffer) changes after playback was scheduled.
   */
  reschedule() {
    if (this.isUnmounted) return;

    this.rebuildNode({ stopOldNode: true });
    this.schedule();
  }

  /**
  Overriding this method enables sources to specify special conditions when playback should be rescheduled.
  e.g. BufferSource should be rescheduled if a new buffer is provided
  **/
  shouldStartWithPropsChange() {
    return false;
  }

  componentDidMount() {
    super.componentDidMount();
    this.schedule();
  }

  componentDidUpdate(prevProps, prevState) {
    super.componentDidUpdate(prevProps, prevState);

    if (this.isUnmounted) return;

    const schedulingPropsChanged =
      prevProps.start !== this.props.start ||
      prevProps.stop !== this.props.stop ||
      this.shouldStartWithPropsChange(prevProps, this.props);

    if (!schedulingPropsChanged) return;

    if (this.playbackScheduled) {
      // The live node has already been started and source nodes are single-use:
      // stop/disconnect it and schedule a fresh replacement exactly once.
      this.reschedule();
    } else {
      // The current node has never been started (waiting for data, or an idle
      // replacement created after a natural end): schedule it directly.
      this.schedule();
    }
  }

  componentWillUnmount() {
    // No further callbacks or reconnections may touch this component.
    this.isUnmounted = true;
    this.playbackScheduled = false;

    // Detach the ended listener and stop the active source before the base
    // class disconnects the node and removes its registry record.
    if (this.node) {
      this.detachEndedListener(this.node);
      if (typeof this.node.stop === 'function') {
        try {
          this.node.stop();
        } catch (e) {
          // already stopped / never started — cleanup must not throw
        }
      }
    }

    super.componentWillUnmount();
  }
}
