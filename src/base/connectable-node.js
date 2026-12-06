import React from 'react';
import RAudioNode from './audio-node.js';

/**
 * Any RAudioNode that can be connected to is a RConnectableNode
 *
 * @class      RConnectableNode (name)
 */
export default class RConnectableNode extends RAudioNode {
  componentWillUnmount() {
    super.componentWillUnmount();

    if (!this.props.parent) return;

    // `parent()` returns an array of parent pointers. Pointers are either
    // Symbols used as keys in context.nodes or live AudioNode references.
    let parentPointers;
    try {
      parentPointers = this.props.parent();
    } catch (e) {
      return;
    }

    if (!parentPointers) return;
    if (!(parentPointers instanceof Array)) parentPointers = [ parentPointers ];

    parentPointers.forEach((pointer) => {
      // Resolve Symbol pointers against the registry to the *current* node.
      // The registry may have been updated by a rebuild (e.g. a scheduled
      // source upstream was replaced after `ended` or a prop change), so a
      // stale identifier simply resolves to nothing and is skipped.
      const parent = typeof pointer === 'symbol'
        ? this.context.nodes.get(pointer)
        : pointer;

      if (!parent || typeof parent.disconnect !== 'function') return;

      try {
        // Remove the edge from the parent to this component's node. The parent
        // may no longer hold this exact node (it was rebuilt/replaced), or the
        // edge may already be gone; disconnect() is a no-op in that case and
        // any implementation-specific throw is tolerated so unmount completes.
        parent.disconnect(this.node);
      } catch (e) {
        // eslint-disable-next-line no-console
        console.warn('RConnectableNode: could not disconnect from parent', e);
      }
    });
  }
}
