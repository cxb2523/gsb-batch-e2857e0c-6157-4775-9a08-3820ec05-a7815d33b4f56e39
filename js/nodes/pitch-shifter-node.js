import { DSPNode } from '../core/dsp-node.js';

export class PitchShiftNodeUI extends DSPNode {
    constructor(x, y, app) {
        super(x, y, 'Pitch Shifter', app);
        this.type = 'pitch-shifter';
        this.width = 200;

        this.semitones = 0;
        this.cents = 0;
        this.mix = 1;
        this.pitchRatio = 1;

        this.context = null;
        this.inputGain = null;
        this.outputGain = null;
        this.dryDelay = null;
        this.dryGain = null;
        this.wetGain = null;
        this.bypassGain = null;
        this.workletNode = null;
        this.deferredInit = false;
        this.latencySamples = 0;
        this.latencyFromProcessor = false;
        this._bypassCleanupTimer = null;
        this._bypassFaded = false;
        // Monotonic generation counter: every init/removal invalidates older
        // asynchronous worklet callbacks so they can never touch a retired graph.
        this._audioEpoch = 0;
        this._disposed = false;

        this.fftSize = PitchShiftNodeUI.defaultFFTSize;
        this.overlap = PitchShiftNodeUI.defaultOverlap;
    }

    initAudio(ctx) {
        if (!ctx) return;

        // Any worklet/graph left over from an earlier initialisation belongs to a
        // superseded epoch; drop it before building the new one.
        this._audioEpoch += 1;
        this._disposed = false;
        this.deferredInit = false;
        this.latencyFromProcessor = false;
        this._bypassFaded = false;
        this._clearBypassCleanupTimer();
        if (this.workletNode) {
            try { this.workletNode.port.postMessage({ type: 'reset' }); } catch (e) { }
            try { this.workletNode.port.onmessage = null; } catch (e) { }
            try { this.workletNode.disconnect(); } catch (e) { }
            this.workletNode = null;
        }
        [this.inputGain, this.outputGain, this.dryDelay, this.dryGain, this.wetGain, this.bypassGain]
            .forEach((node) => {
                if (!node) return;
                try { node.disconnect(); } catch (e) { }
            });
        this.bypassGain = null;

        this.context = ctx;

        this.inputGain = ctx.createGain();
        this.outputGain = ctx.createGain();
        this.dryDelay = ctx.createDelay(1.0);
        this.dryGain = ctx.createGain();
        this.wetGain = ctx.createGain();
        this.bypassGain = ctx.createGain();
        this.bypassGain.gain.value = 1;

        this.inputGain.connect(this.dryDelay);
        this.dryDelay.connect(this.dryGain);
        this.dryGain.connect(this.outputGain);

        this.inputGain.connect(this.bypassGain);
        this.bypassGain.connect(this.wetGain);
        this.wetGain.connect(this.outputGain);

        this.inputs = [{ name: 'In', id: 0, node: this.inputGain }];
        this.outputs = [{ name: 'Out', id: 0, node: this.outputGain }];

        this.params = [
            {
                label: 'Semitones',
                type: 'range',
                value: this.semitones,
                min: -24,
                max: 24,
                scale: 'linear',
                onChange: (v) => this.setSemitones(v, ctx)
            },
            {
                label: 'Fine (cents)',
                type: 'range',
                value: this.cents,
                min: -100,
                max: 100,
                scale: 'linear',
                onChange: (v) => this.setFine(v, ctx)
            },
            {
                label: 'Mix',
                type: 'range',
                value: this.mix,
                min: 0,
                max: 1,
                scale: 'linear',
                onChange: (v) => this.setMix(v, ctx)
            }
        ];

        this.initializeParams();
        this.computeHeight();

        this.latencySamples = this.estimateLatency(this.fftSize, this.overlap);
        this.updateDryDelay(ctx);
        this.updateMix(ctx);

        this.prepareWorklet(ctx);
    }

    estimateLatency(fftSize, overlap) {
        const slices = Math.max(2, Math.floor(overlap));
        const hop = Math.max(1, Math.floor(fftSize / slices));
        return Math.max(0, fftSize - hop);
    }

    setSemitones(value, ctx) {
        this.semitones = typeof value === 'number' ? value : 0;
        this.updatePitchParam(ctx);
    }

    setFine(value, ctx) {
        this.cents = typeof value === 'number' ? value : 0;
        this.updatePitchParam(ctx);
    }

    setMix(value, ctx) {
        this.mix = Math.max(0, Math.min(1, value));
        this.updateMix(ctx);
    }

    updateMix(ctx) {
        if (!this.dryGain || !this.wetGain) return;
        const context = ctx || this.context;
        if (context) {
            const now = context.currentTime;
            this.dryGain.gain.setTargetAtTime(1 - this.mix, now, 0.02);
            this.wetGain.gain.setTargetAtTime(this.mix, now, 0.02);
        } else {
            this.dryGain.gain.value = 1 - this.mix;
            this.wetGain.gain.value = this.mix;
        }
    }

    computePitchRatio() {
        const total = this.semitones + (this.cents / 100);
        const ratio = Math.pow(2, total / 12);
        return Math.min(4, Math.max(0.25, ratio));
    }

    updatePitchParam(ctx) {
        this.pitchRatio = this.computePitchRatio();
        const context = ctx || this.context;
        if (this.workletNode) {
            const param = this.workletNode.parameters.get('ratio');
            if (param) {
                if (context) {
                    param.setTargetAtTime(this.pitchRatio, context.currentTime, 0.01);
                } else {
                    param.value = this.pitchRatio;
                }
            }
        }
    }

    updateDryDelay(ctx, immediate) {
        if (this._disposed || !this.dryDelay) return;
        const context = ctx || this.context;
        if (!context || this.context !== context) return;
        const seconds = Math.min(0.9, Math.max(0, this.latencySamples / context.sampleRate));
        const param = this.dryDelay.delayTime;
        const now = context.currentTime;
        if (immediate) {
            // Processor-reported latency is authoritative; apply it exactly.
            if (typeof param.cancelScheduledValues === 'function') {
                param.cancelScheduledValues(now);
            }
            param.setValueAtTime(seconds, now);
        } else {
            param.setTargetAtTime(seconds, now, 0.02);
        }
    }

    /**
     * True only while `ctx` is still the active context for this node and the
     * captured audio epoch has not been superseded. Every asynchronous
     * continuation (module-load callbacks, port messages, cleanup timers)
     * checks this before touching the audio graph.
     */
    isCurrentGraph(ctx, epoch) {
        return !this._disposed
            && this._audioEpoch === epoch
            && this.context === ctx
            && !!this.inputGain
            && !!this.outputGain
            && !!this.wetGain;
    }

    prepareWorklet(ctx) {
        if (!PitchShiftNodeUI.shouldUseWorklet(ctx)) {
            console.warn('Pitch shifter worklet unavailable; wet signal will remain bypassed.');
            return;
        }

        // Capture the epoch owned by this initAudio() call. Everything below
        // may complete later; anything resolved for a newer graph is discarded.
        const epoch = this._audioEpoch;

        const converge = () => {
            if (!this.isCurrentGraph(ctx, epoch)) return;
            this.convergeWorkletReady(ctx, epoch);
            this.deferredInit = false;
        };

        if (PitchShiftNodeUI.isWorkletReady(ctx)) {
            // Shared module already loaded for this context: converge now.
            converge();
            return;
        }

        if (this.deferredInit) {
            // Already waiting on the shared load for this graph.
            return;
        }
        this.deferredInit = true;
        // Module loading is shared per-context: N pitch nodes in the same
        // context await the single addModule() call, then converge independently.
        PitchShiftNodeUI.ensureWorklet(ctx)
            .then(() => {
                if (!this.isCurrentGraph(ctx, epoch)) return;
                converge();
            })
            .catch((err) => {
                // Module-load failure is context-wide state, so record it even if
                // this node was already removed; but a retired node must stay silent.
                PitchShiftNodeUI.markUnsupported(ctx);
                if (!this.isCurrentGraph(ctx, epoch)) return;
                this.deferredInit = false;
                console.error('Pitch shifter worklet load failed', err);
            });
    }

    /**
     * Single convergence point for "worklet is ready". Idempotent: safe to call
     * again if the module was already loaded.
     */
    convergeWorkletReady(ctx, epoch) {
        if (!this.isCurrentGraph(ctx, epoch)) return;
        if (this.workletNode) {
            this.applyProcessorLatency(ctx, epoch);
            this.fadeOutBypass(ctx, epoch);
            return;
        }

        let node = null;
        try {
            node = new AudioWorkletNode(ctx, 'hq-pitch-shifter', {
                numberOfInputs: 1,
                numberOfOutputs: 1,
                outputChannelCount: [2],
                channelCount: 2,
                channelCountMode: 'explicit',
                channelInterpretation: 'speakers',
                parameterData: { ratio: this.pitchRatio },
                processorOptions: {
                    fftSize: this.fftSize,
                    overlap: this.overlap
                }
            });
        } catch (err) {
            console.error('Pitch shifter worklet initialisation failed', err);
            return;
        }

        this.workletNode = node;

        // Install the message handler before posting anything so the processor's
        // constructor latency report and the reply to `configure` are never lost.
        node.port.onmessage = (event) => {
            if (!this.isCurrentGraph(ctx, epoch)) return;
            this.handleWorkletMessage(event.data, ctx, epoch);
        };

        this.inputGain.connect(node);
        node.connect(this.wetGain);

        this.updatePitchParam(ctx);
        this.sendConfiguration();

        // Reconcile latency against the processor's authoritative value; the
        // reply to `configure` always carries a fresh latency report.
        this.applyProcessorLatency(ctx, epoch);
        this.fadeOutBypass(ctx, epoch);
    }

    sendConfiguration() {
        if (!this.workletNode) return;
        try {
            this.workletNode.port.postMessage({
                type: 'configure',
                fftSize: this.fftSize,
                overlap: this.overlap
            });
        } catch (e) { }
    }

    applyProcessorLatency(ctx, epoch) {
        // Align the dry path to whatever latency value is currently authoritative.
        // Until the processor reports, that is the local estimate.
        if (!this.isCurrentGraph(ctx, epoch)) return;
        this.updateDryDelay(ctx, this.latencyFromProcessor);
    }

    handleWorkletMessage(data, ctx, epoch) {
        if (!this.isCurrentGraph(ctx, epoch)) return;
        if (!data || typeof data !== 'object') return;
        if (data.type === 'latency') {
            const samples = Number(data.samples);
            if (Number.isFinite(samples) && samples >= 0) {
                // Processor-reported latency is authoritative over the estimate.
                this.latencySamples = samples;
                this.latencyFromProcessor = true;
                this.updateDryDelay(ctx, true);
                this.fadeOutBypass(ctx, epoch);
            }
        }
    }

    /**
     * Smoothly fade the unprocessed bypass path out once the wet path is live.
     * Runs at most once per epoch; the cleanup timer is owned by this node and
     * cancelled on removal.
     */
    fadeOutBypass(ctx, epoch) {
        if (!this.isCurrentGraph(ctx, epoch)) return;
        if (this._bypassFaded || !this.bypassGain) return;
        this._bypassFaded = true;

        const gainParam = this.bypassGain.gain;
        const now = ctx.currentTime;
        const startValue = typeof gainParam.value === 'number' ? gainParam.value : 1;
        try { gainParam.cancelScheduledValues(now); } catch (e) { }
        gainParam.setValueAtTime(startValue, now);
        gainParam.linearRampToValueAtTime(0, now + 0.05);

        this._clearBypassCleanupTimer();
        this._bypassCleanupTimer = setTimeout(() => {
            this._bypassCleanupTimer = null;
            if (!this.isCurrentGraph(ctx, epoch)) return;
            const bypass = this.bypassGain;
            this.bypassGain = null;
            if (!bypass) return;
            try { this.inputGain.disconnect(bypass); } catch (e) { }
            try { bypass.disconnect(); } catch (e) { }
        }, 80);
    }

    _clearBypassCleanupTimer() {
        if (this._bypassCleanupTimer) {
            clearTimeout(this._bypassCleanupTimer);
            this._bypassCleanupTimer = null;
        }
    }

    onRemoved() {
        // Invalidate every pending async continuation before tearing down.
        this._disposed = true;
        this._audioEpoch += 1;
        this._clearBypassCleanupTimer();
        this.deferredInit = false;
        this.latencyFromProcessor = false;

        if (this.workletNode) {
            try { this.workletNode.port.postMessage({ type: 'reset' }); } catch (e) { }
            try { this.workletNode.port.onmessage = null; } catch (e) { }
            try { this.workletNode.disconnect(); } catch (e) { }
        }
        this.workletNode = null;

        if (this.bypassGain) {
            try { this.bypassGain.disconnect(); } catch (e) { }
            this.bypassGain = null;
        }

        if (this.inputGain) {
            try { this.inputGain.disconnect(); } catch (e) { }
        }
        if (this.dryDelay) {
            try { this.dryDelay.disconnect(); } catch (e) { }
        }
        if (this.dryGain) {
            try { this.dryGain.disconnect(); } catch (e) { }
        }
        if (this.wetGain) {
            try { this.wetGain.disconnect(); } catch (e) { }
        }
        if (this.outputGain) {
            try { this.outputGain.disconnect(); } catch (e) { }
        }

        this.inputGain = null;
        this.outputGain = null;
        this.dryDelay = null;
        this.dryGain = null;
        this.wetGain = null;
        this.context = null;
    }
}

PitchShiftNodeUI.defaultFFTSize = 2048;
PitchShiftNodeUI.defaultOverlap = 4;
PitchShiftNodeUI.workletModulePath = 'js/worklets/hq-pitch-shifter.js';

PitchShiftNodeUI.shouldUseWorklet = function (ctx) {
    if (!ctx) return false;
    if (PitchShiftNodeUI.isWorkletUnsupported(ctx)) return false;
    if (!ctx.audioWorklet) return false;
    if (typeof AudioWorkletNode === 'undefined') return false;
    if (typeof window !== 'undefined') {
        const protocol = window.location && window.location.protocol ? window.location.protocol.toLowerCase() : '';
        if (protocol && protocol !== 'http:' && protocol !== 'https:') return false;
        if (typeof window.isSecureContext !== 'undefined' && window.isSecureContext === false) return false;
    }
    return true;
};

PitchShiftNodeUI.markUnsupported = function (ctx) {
    if (!ctx) return;
    if (!PitchShiftNodeUI._workletStates) {
        PitchShiftNodeUI._workletStates = new WeakMap();
    }
    PitchShiftNodeUI._workletStates.set(ctx, { ready: false, unsupported: true });
};

PitchShiftNodeUI.ensureWorklet = function (ctx) {
    if (!ctx) return Promise.resolve();

    if (!PitchShiftNodeUI._workletStates) {
        PitchShiftNodeUI._workletStates = new WeakMap();
    }

    const state = PitchShiftNodeUI._workletStates.get(ctx);
    if (state && state.ready) {
        return Promise.resolve();
    }
    if (state && state.promise) {
        return state.promise;
    }

    if (!PitchShiftNodeUI.shouldUseWorklet(ctx)) {
        PitchShiftNodeUI.markUnsupported(ctx);
        return Promise.resolve();
    }

    const modulePath = PitchShiftNodeUI.workletModulePath;
    if (!modulePath) {
        PitchShiftNodeUI.markUnsupported(ctx);
        return Promise.resolve();
    }

    const promise = ctx.audioWorklet.addModule(modulePath)
        .then(() => {
            PitchShiftNodeUI._workletStates.set(ctx, { ready: true });
        })
        .catch((err) => {
            PitchShiftNodeUI.markUnsupported(ctx);
            throw err;
        });

    PitchShiftNodeUI._workletStates.set(ctx, { ready: false, promise });
    return promise;
};

PitchShiftNodeUI.isWorkletReady = function (ctx) {
    if (!ctx || !PitchShiftNodeUI._workletStates) return false;
    const state = PitchShiftNodeUI._workletStates.get(ctx);
    return !!(state && state.ready);
};

PitchShiftNodeUI.isWorkletUnsupported = function (ctx) {
    if (!ctx || !PitchShiftNodeUI._workletStates) return false;
    const state = PitchShiftNodeUI._workletStates.get(ctx);
    return !!(state && state.unsupported);
};
