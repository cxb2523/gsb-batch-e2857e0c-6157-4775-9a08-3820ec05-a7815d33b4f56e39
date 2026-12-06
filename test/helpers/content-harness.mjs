/**
 * 内容脚本的 Node vm 测试夹具。
 *
 * 不依赖真实浏览器 / 网络：用最小的 DOM / BOM / Web Audio 模拟加载
 * src/content.js（IS_TEST 模式），并暴露确定性的驱动入口：
 *   - setLocation()        改 location.pathname/search/hostname（模拟 SPA 导航）
 *   - tick()               立即跑一次 content 的 tick
 *   - gesture()            模拟用户手势（创建 AudioContext 并 attach）
 *   - emitPortMessage()    向最新 worklet 节点的 port 投递消息（走真实 onmessage）
 *   - injectMeter()         直接走 handleMeter 守卫注入消息
 *   - debug()              window.__bvbDebug() 快照
 *   - storageCache()       读取 localStorage 里持久化的 loudnessCache
 *
 * 所有定时器都是真实的 Node 定时器，但夹具会跟踪 content 创建的 interval，
 * 测试结束时统一清理，避免进程挂住。
 */

import fs from 'node:fs';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '..', '..');
const CONTENT_PATH = resolve(REPO_ROOT, 'src', 'content.js');

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

export async function flushMicrotasks(times = 5) {
  for (let i = 0; i < times; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    await new Promise((r) => setImmediate(r));
  }
}

export function createHarness(options = {}) {
  const contentCode = fs.readFileSync(CONTENT_PATH, 'utf8');

  const intervalIds = new Set();
  const timeoutIds = new Set();
  const trackedSetInterval = (fn, ms, ...args) => {
    const id = setInterval(fn, ms, ...args);
    intervalIds.add(id);
    return id;
  };
  const trackedClearInterval = (id) => {
    intervalIds.delete(id);
    clearInterval(id);
  };
  const trackedSetTimeout = (fn, ms, ...args) => {
    const id = setTimeout(fn, ms, ...args);
    timeoutIds.add(id);
    return id;
  };
  const trackedClearTimeout = (id) => {
    timeoutIds.delete(id);
    clearTimeout(id);
  };

  const localStorageMap = new Map();
  if (options.seedCache) {
    localStorageMap.set('bvb:loudnessCache', JSON.stringify(options.seedCache));
  }
  if (options.seedSettings) {
    localStorageMap.set('bvb:settings', JSON.stringify(options.seedSettings));
  }
  const localStorageMock = {
    getItem(key) {
      return localStorageMap.has(key) ? localStorageMap.get(key) : null;
    },
    setItem(key, value) {
      localStorageMap.set(key, String(value));
    },
    removeItem(key) {
      localStorageMap.delete(key);
    },
    clear() {
      localStorageMap.clear();
    },
    _map: localStorageMap,
  };

  const locationMock = {
    href: 'http://127.0.0.1:8765/test/e2e/context-harness.html',
    origin: 'http://127.0.0.1:8765',
    protocol: 'http:',
    hostname: '127.0.0.1',
    host: '127.0.0.1:8765',
    pathname: '/test/e2e/context-harness.html',
    search: '',
    hash: '',
  };

  const env = {
    videos: [],
    iframes: [],
    docQuery: null,
    workletNodes: [],
    portMessages: [],
    audioContexts: [],
    deferWorklet: Boolean(options.deferWorklet),
    workletGate: null,
    stalePortHandlers: [],
  };

  function makeEventTarget(tagName) {
    const target = {
      tagName: String(tagName || 'div').toUpperCase(),
      nodeType: 1,
      id: '',
      className: '',
      textContent: '',
      isConnected: true,
      style: {},
      dataset: {},
      attributes: {},
      children: [],
      childNodes: [],
      _listeners: new Map(),
      ownerDocument: null,
      addEventListener(type, fn) {
        if (!this._listeners.has(type)) this._listeners.set(type, new Set());
        this._listeners.get(type).add(fn);
      },
      removeEventListener(type, fn) {
        this._listeners.get(type)?.delete(fn);
      },
      dispatchEvent(event) {
        const listeners = this._listeners.get(event?.type) || [];
        for (const fn of Array.from(listeners)) fn.call(this, event);
        return true;
      },
      dispatch(type, eventInit = {}) {
        return this.dispatchEvent({ type, bubbles: true, cancelable: true, ...eventInit });
      },
      setAttribute(name, value) {
        this.attributes[name] = String(value);
        if (name.startsWith('data-')) {
          const key = name.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
          this.dataset[key] = String(value);
        }
        if (name === 'id') this.id = String(value);
      },
      getAttribute(name) {
        return Object.prototype.hasOwnProperty.call(this.attributes, name) ? this.attributes[name] : null;
      },
      appendChild(child) {
        this.children.push(child);
        this.childNodes.push(child);
        return child;
      },
      append(...nodes) {
        for (const node of nodes) {
          this.children.push(node);
          this.childNodes.push(node);
        }
      },
      remove() {
        this.isConnected = false;
      },
      querySelector() {
        return null;
      },
      querySelectorAll() {
        return [];
      },
      closest() {
        return null;
      },
      getBoundingClientRect() {
        return { x: 0, y: 0, top: 0, left: 0, right: 640, bottom: 360, width: 640, height: 360 };
      },
      setPointerCapture() {},
      releasePointerCapture() {},
      focus() {},
      select() {},
      click() {
        this.dispatch('click');
      },
    };
    return target;
  }

  function makeVideo(overrides = {}) {
    const video = makeEventTarget('video');
    video.currentSrc = 'http://127.0.0.1:8765/test/e2e/level-test.webm';
    video.src = video.currentSrc;
    video.paused = false;
    video.ended = false;
    video.muted = false;
    video.volume = 1;
    video.play = async () => {
      video.paused = false;
      return undefined;
    };
    video.pause = () => {
      video.paused = true;
    };
    video.load = () => {};
    video.canPlayType = () => 'probably';
    Object.assign(video, overrides);
    if (overrides.currentSrc && !overrides.src) video.src = overrides.currentSrc;
    return video;
  }

  const bodyEl = makeEventTarget('body');
  const documentEl = makeEventTarget('html');
  bodyEl.ownerDocument = null;

  const shadowRoot = {
    mode: 'open',
    _ids: new Map(),
    activeElement: null,
    append(...nodes) {
      for (const node of nodes) this._register(node);
    },
    appendChild(node) {
      this._register(node);
      return node;
    },
    _register(node) {
      if (!node) return;
      if (node.id) this._ids.set(node.id, node);
      for (const child of node.childNodes || []) this._register(child);
    },
    getElementById(id) {
      return this._ids.get(id) || null;
    },
    querySelector(selector) {
      if (selector === '.panel') return panelEl;
      if (selector === '.head') return headEl;
      return null;
    },
    querySelectorAll() {
      return [];
    },
  };

  const panelEl = makeEventTarget('div');
  panelEl.className = 'panel';
  const headEl = makeEventTarget('div');
  headEl.className = 'head';

  const hostEl = makeEventTarget('div');
  hostEl.id = 'bvb-panel-host';
  hostEl.attachShadow = () => shadowRoot;
  hostEl.getBoundingClientRect = () => ({
    x: 1280 - 312 - 18, y: 800 - 190 - 78, top: 800 - 190 - 78,
    left: 1280 - 312 - 18, right: 1280 - 18, bottom: 800 - 78, width: 312, height: 190,
  });

  const documentMock = {
    title: 'B站测试页',
    fullscreenElement: null,
    hidden: false,
    body: bodyEl,
    documentElement: documentEl,
    createElement(tag) {
      const el = makeEventTarget(tag);
      el.ownerDocument = documentMock;
      if (String(tag).toLowerCase() === 'div') {
        // ensurePanel 创建的面板 host 需要 Shadow DOM；所有 div 共用同一个
        // shadow 注册表即可（content 只创建一个面板 host）。
        el.attachShadow = () => shadowRoot;
      }
      return el;
    },
    addEventListener(type, fn, options) {
      documentEl.addEventListener(type, fn, options);
    },
    removeEventListener(type, fn) {
      documentEl.removeEventListener(type, fn);
    },
    dispatchEvent(event) {
      return documentEl.dispatchEvent(event);
    },
    querySelector(selector) {
      if (typeof env.docQuery === 'function') return env.docQuery(selector) || null;
      return null;
    },
    querySelectorAll(selector) {
      if (selector === 'video') return env.videos;
      if (selector === 'iframe') return env.iframes;
      return [];
    },
  };
  bodyEl.ownerDocument = documentMock;
  documentEl.ownerDocument = documentMock;

  class MockDOMParser {
    parseFromString(html) {
      const nodes = [];
      const idRe = /id="([^"]+)"/g;
      let match;
      while ((match = idRe.exec(html || '')) !== null) {
        const el = makeEventTarget('div');
        el.id = match[1];
        nodes.push(el);
      }
      return { body: { childNodes: nodes } };
    }
  }

  class MockAudioParam {
    constructor(value = 1) {
      this.value = value;
      this.lastSetValue = null;
      this.lastTarget = null;
    }
    cancelScheduledValues() {}
    cancelAndHoldAtTime() {}
    setValueAtTime(value) {
      this.value = value;
      this.lastSetValue = value;
    }
    setTargetAtTime(value) {
      this.value = value;
      this.lastTarget = value;
    }
  }

  class MockAudioNode {
    constructor() {
      this.connectCalls = [];
      this.disconnectCalls = 0;
    }
    connect(target) {
      this.connectCalls.push(target);
      return target;
    }
    disconnect() {
      this.disconnectCalls += 1;
    }
  }

  class MockGainNode extends MockAudioNode {
    constructor() {
      super();
      this.gain = new MockAudioParam(1);
    }
  }

  class MockLimiterNode extends MockAudioNode {
    constructor() {
      super();
      this.threshold = new MockAudioParam(-2.5);
      this.knee = new MockAudioParam(0);
      this.ratio = new MockAudioParam(20);
      this.attack = new MockAudioParam(0.002);
      this.release = new MockAudioParam(0.25);
    }
  }

  class MockAnalyserNode extends MockAudioNode {
    constructor() {
      super();
      this.fftSize = 2048;
      this.smoothingTimeConstant = 0.8;
    }
    getFloatTimeDomainData() {}
  }

  class MockAudioWorkletPort {
    constructor(node) {
      this.node = node;
      this.onmessage = null;
      this.postMessages = [];
    }
    postMessage(message) {
      this.postMessages.push(message);
      env.portMessages.push({ node: this.node, message });
    }
  }

  class MockAudioWorkletNode extends MockAudioNode {
    constructor(ctx, name, options) {
      super();
      this.ctx = ctx;
      this.name = name;
      this.options = options;
      this.port = new MockAudioWorkletPort(this);
      env.workletNodes.push(this);
    }
  }

  class MockAudioContext {
    constructor() {
      env.audioContexts.push(this);
      this.state = 'running';
      this.currentTime = 0;
      this.destination = new MockAudioNode();
      this.__bvbWorkletLoaded = false;
      this._sourceCache = new WeakMap();
      this.audioWorklet = {
        addModule: (url) => {
          env.lastWorkletUrl = url;
          if (env.deferWorklet) {
            if (!env.workletGate) {
              let resolveGate;
              const promise = new Promise((resolve) => {
                resolveGate = resolve;
              });
              env.workletGate = { promise, resolve: resolveGate };
            }
            return env.workletGate.promise;
          }
          return Promise.resolve();
        },
      };
    }
    resume() {
      this.state = 'running';
      return Promise.resolve();
    }
    createGain() {
      return new MockGainNode();
    }
    createDynamicsCompressor() {
      return new MockLimiterNode();
    }
    createAnalyser() {
      return new MockAnalyserNode();
    }
    createMediaElementSource(video) {
      if (this._sourceCache.has(video)) return this._sourceCache.get(video);
      const source = new MockAudioNode();
      this._sourceCache.set(video, source);
      return source;
    }
  }

  const windowMock = {
    innerWidth: 1280,
    innerHeight: 800,
    devicePixelRatio: 1,
    __BVB_TEST__: true,
    __BVB_WORKLET_URL__: 'mock://bvb/loudness-worklet.js',
    addEventListener(type, fn) {
      documentEl.addEventListener(`window:${type}`, fn);
    },
    removeEventListener(type, fn) {
      documentEl.removeEventListener(`window:${type}`, fn);
    },
    getComputedStyle() {
      return { display: 'block', visibility: 'visible', opacity: '1' };
    },
    AudioContext: MockAudioContext,
    webkitAudioContext: undefined,
    AudioWorkletNode: MockAudioWorkletNode,
    DOMParser: MockDOMParser,
    localStorage: localStorageMock,
    location: locationMock,
    performance: globalThis.performance,
    requestAnimationFrame: () => 0,
    cancelAnimationFrame: () => {},
    fetch: async () => {
      throw new Error('content harness should not fetch worklet code');
    },
    setTimeout: trackedSetTimeout,
    clearTimeout: trackedClearTimeout,
    setInterval: trackedSetInterval,
    clearInterval: trackedClearInterval,
  };
  // content.js 里的 window 就是全局对象本身。
  const sandbox = {
    ...windowMock,
    window: windowMock,
    document: documentMock,
    location: locationMock,
    localStorage: localStorageMock,
    DOMParser: MockDOMParser,
    AudioContext: MockAudioContext,
    AudioWorkletNode: MockAudioWorkletNode,
    console,
    performance: globalThis.performance,
    setTimeout: trackedSetTimeout,
    clearTimeout: trackedClearTimeout,
    setInterval: trackedSetInterval,
    clearInterval: trackedClearInterval,
    requestAnimationFrame: () => 0,
    fetch: windowMock.fetch,
    Date,
    Math,
  };
  windowMock.window = windowMock;
  windowMock.document = documentMock;

  vm.createContext(sandbox);
  vm.runInContext(contentCode, sandbox, { filename: 'content.js (harness)' });

  const win = windowMock;

  return {
    win,
    env,
    sandbox,
    localStorage: localStorageMock,
    setLocation(patch) {
      Object.assign(locationMock, patch);
      return locationMock;
    },
    setVideos(videos) {
      env.videos.length = 0;
      env.videos.push(...videos);
    },
    makeVideo,
    async ready() {
      // 等 boot 里的 loadSettings / 首次 tick 跑完。
      await sleep(20);
      await flushMicrotasks(4);
      try { win.__bvbStop?.(); } catch {}
      return this;
    },
    async tick() {
      await win.__bvbTick();
      await flushMicrotasks(2);
    },
    async gesture() {
      await win.__bvbGesture();
      await flushMicrotasks(4);
    },
    debug() {
      return win.__bvbDebug();
    },
    injectMeter(message) {
      return win.__bvbInjectMeter(message);
    },
    primeCache(epoch) {
      return win.__bvbPrimeCache(epoch);
    },
    emitPortMessage(message, nodeIndex = -1) {
      const nodes = env.workletNodes;
      const node = nodeIndex === -1 ? nodes[nodes.length - 1] : nodes[nodeIndex];
      if (!node || typeof node.port.onmessage !== 'function') {
        throw new Error('没有可投递的 worklet port handler');
      }
      node.port.onmessage({ data: message });
    },
    lastPortReset() {
      for (let i = env.portMessages.length - 1; i >= 0; i -= 1) {
        const msg = env.portMessages[i].message;
        if (msg && msg.type === 'reset') return msg;
      }
      return null;
    },
    portResets() {
      return env.portMessages.filter((entry) => entry.message?.type === 'reset').map((e) => e.message);
    },
    resolveWorklet() {
      if (env.workletGate) env.workletGate.resolve();
    },
    storageCache() {
      const raw = localStorageMap.get('bvb:loudnessCache');
      return raw ? JSON.parse(raw) : null;
    },
    async flushStorage() {
      await flushMicrotasks(6);
      await sleep(5);
    },
    cleanup() {
      try { win.__bvbStop?.(); } catch {}
      for (const id of Array.from(intervalIds)) clearInterval(id);
      for (const id of Array.from(timeoutIds)) clearTimeout(id);
      intervalIds.clear();
      timeoutIds.clear();
    },
    sleep,
  };
}

export { sleep };
