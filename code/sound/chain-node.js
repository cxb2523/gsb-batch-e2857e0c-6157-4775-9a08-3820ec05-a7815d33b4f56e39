// Microtonal Fabric
//
// Copyright (c) Sergey A Kryukov, 2017-2021
//
// http://www.SAKryukov.org
// http://www.codeproject.com/Members/SAKryukov
// https://github.com/SAKryukov
// https://github.com/SAKryukov/microtonal-fabric

// ChainNode owns an ordered chain of AudioNodes (the filter chain) between a
// stable upstream node (the instrument master gain) and a stable target
// (AudioContext.destination).
//
// The three lifecycle paths are unified here so that repeated rebuilds,
// bypass/reenable toggles and instrument destruction never leak nodes or
// edges:
//
//   populate(nodeList)  - build/replace: the new nodes are already ordered by
//                         the caller; their internal edges are wired first,
//                         then the previous chain is fully disconnected and
//                         removed, and the boundary edges are routed.
//   isEnabled = false   - bypass: upstream is connected straight to target;
//                         the configured nodes and their internal order are
//                         retained so enabling restores the same chain.
//   isEnabled = true    - enable: only the two boundary edges are routed back;
//                         existing internal edges are never re-connected.
//   deactivate()        - destroy: every chain node and every boundary edge is
//                         disconnected and the node list is released.
class ChainNode {

    #implementation = {
        collection: [],
        upstream: undefined,
        target: undefined,
        isEnabled: true,
        destroyed: false,
    };

    constructor(upstream, target) {
        this.#implementation.upstream = upstream;
        this.#implementation.target = target;
        // Disconnect every outgoing edge of every stored node (this removes the
        // internal adjacency as well as the last-node -> target boundary) and
        // the upstream -> chain-head (or upstream -> target bypass) boundary.
        this.#implementation.disconnectCollection = list => {
            for (let node of list)
                node.disconnect();
            this.#implementation.upstream.disconnect();
        }; //this.#implementation.disconnectCollection
        // Route only the boundary edges according to the current collection and
        // enabled flag. Internal edges between collection nodes are owned by
        // populate() and stay intact across bypass/reenable, so this never
        // connects an edge that already exists.
        this.#implementation.route = () => {
            const implementation = this.#implementation;
            const list = implementation.collection;
            // Cut the previous upstream boundary (chain head or bypass direct).
            implementation.upstream.disconnect();
            if (!implementation.isEnabled || list.length < 1) {
                // Bypass (or an empty filter set): upstream feeds target directly.
                if (list.length > 0)
                    list[list.length - 1].disconnect(); // cut last filter -> target
                implementation.upstream.connect(implementation.target);
                return;
            } //bypass
            // Enabled chain: upstream -> first node, last node -> target.
            implementation.upstream.connect(list[0]);
            const last = list[list.length - 1];
            last.disconnect(); // remove any stale target edge before re-routing
            last.connect(implementation.target);
        }; //this.#implementation.route
        this.#implementation.populate = nodeList => {
            const implementation = this.#implementation;
            if (implementation.destroyed) return;
            const next = Array.isArray(nodeList) ? nodeList.filter(node => node != undefined && node != null) : [];
            // 1) Wire the new order first. The freshly constructed nodes have no
            //    connections yet, so every internal edge here is new.
            for (let index = 0; index < next.length; ++index) {
                if (index + 1 < next.length)
                    next[index].connect(next[index + 1]);
            } //loop
            // 2) Replace the old chain: disconnect the replaced nodes and the old
            //    upstream boundary, then drop all references to the old nodes.
            this.#implementation.disconnectCollection(implementation.collection);
            implementation.collection.length = 0;
            for (let node of next)
                implementation.collection.push(node);
            // 3) Route the boundaries for the current enable/bypass state.
            this.#implementation.route();
        }; //this.#implementation.populate
        this.#implementation.setEnabled = doEnable => {
            const implementation = this.#implementation;
            if (implementation.destroyed) return;
            // Record the switch state even when the collection is empty, so a
            // later populate() while bypassed does not accidentally wire the chain.
            implementation.isEnabled = doEnable;
            this.#implementation.route();
        }; //this.#implementation.setEnabled
        this.#implementation.deactivate = _ => {
            const implementation = this.#implementation;
            this.#implementation.disconnectCollection(implementation.collection);
            implementation.collection.length = 0;
            implementation.isEnabled = false;
            implementation.destroyed = true;
        }; //this.#implementation.deactivate

    } //constructor

    populate(nodeList) { this.#implementation.populate(nodeList); }

    get isEnabled() { return this.#implementation.isEnabled; }
    set isEnabled(value) { this.#implementation.setEnabled(value); }

    get nodeCount() { return this.#implementation.collection.length; }
    get nodes() { return this.#implementation.collection.slice(); }

    deactivate() { this.#implementation.deactivate(); }

} //class ChainNode
