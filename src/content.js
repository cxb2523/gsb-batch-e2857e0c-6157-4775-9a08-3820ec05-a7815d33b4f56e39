/**
 * B站音量均衡器 - 内容脚本
 *
 * 思路：
 *   1. 只接管 B 站网页播放器的主 <video>；
 *   2. 用 AudioWorklet 按 EBU R128 实时测量视频本身的响度；
 *   3. 用一个 GainNode 把整体响度拉向目标值，后面接一个限幅器保护峰值；
 *   4. 把测量结果按视频 / UP 主缓存在本机，下次打开直接校准。
 *
 * 不做动态压缩（那会改变视频的动态范围），只做整体增益 + 安全限幅。
 */

(() => {
  'use strict';

  if (window.__BVB_LOADED__) return;
  window.__BVB_LOADED__ = true;

  const IS_TEST = Boolean(window.__BVB_TEST__);
  const LOG_PREFIX = '[B站音量均衡]';

  /**
   * 扩展 API 适配：
   *   - Firefox 内容脚本里 `browser.*` 是 promise 风格，`chrome.*` 只有回调风格；
   *   - Chrome / Edge 只有 `chrome.*`（回调最稳，MV3 的 storage 也支持 promise）；
   *   - 页面里直接注入 content.js（端到端测试）时两个都不存在，退化为 localStorage。
   */
  function detectExtApi() {
    try {
      if (typeof browser !== 'undefined' && browser && browser.runtime && browser.runtime.id) {
        return { api: browser, promises: true, name: 'firefox' };
      }
    } catch {
      // 跨域/权限异常时继续尝试 chrome
    }
    try {
      if (typeof chrome !== 'undefined' && chrome && chrome.runtime && chrome.runtime.id) {
        return { api: chrome, promises: false, name: 'chromium' };
      }
    } catch {
      // 两端都不可用，按普通页面处理
    }
    return null;
  }

  const extApi = detectExtApi();
  const DEFAULT_TARGET_LUFS = -16;
  const TARGET_PRESETS = [-20, -18, -16, -14];
  const MIN_TARGET_LUFS = -40;
  const MAX_TARGET_LUFS = 0;
  const MIN_PANEL_OPACITY = 0.3;
  const DOCK_PEEK = 16;
  const DOCK_GAP = 8;
  const MAX_GAIN_DB = 15;
  const MIN_GAIN_DB = -24;
  const CACHE_MAX_ENTRIES = 800;
  const CACHE_MAX_AGE_MS = 180 * 24 * 60 * 60 * 1000;

  const state = {
    ctx: null,
    video: null,
    attachedVideo: null,
    source: null,
    gain: null,
    limiter: null,
    meter: null,
    meterPort: null,
    silentNode: null,
    fallbackTimer: null,
    fallbackBuffer: null,
    fallbackBlocks: 0,
    fallbackLufs: null,
    meterData: null,
    appliedDb: 0,
    targetLufs: DEFAULT_TARGET_LUFS,
    targetMode: 'preset',
    customTargetLufs: DEFAULT_TARGET_LUFS,
    enabled: true,
    key: null,
    contextInfo: null,
    // 上下文纪元：每发生一次 key 变化或同一 video 元素换源就 +1。
    // 所有 worklet / 兼容模式消息与缓存套用都带这个标记，
    // 纪元不一致的迟到结果一律丢弃，保证“当前播放上下文”是唯一可信来源。
    contextEpoch: 0,
    switchReason: '',
    staleMessagesDropped: 0,
    lastStableLufs: null,
    cache: {},
    lastCacheBlocks: 0,
    lastCacheWriteAt: 0,
    status: 'idle',
    statusDetail: '',
    unsupportedReason: '',
    cachedLufs: null,
    usingCache: '',
    lastAdaptAt: 0,
    forceNeutralUntil: 0,
    volumeChanging: false,
    volumeTimer: null,
    sourceCache: new WeakMap(),
    fallbackMode: false,
    workletMode: '',
    panel: null,
    els: null,
    tickTimer: null,
    currentSrc: '',
    attaching: false,
    gestureBusy: false,
    lastUI: {},
    panelOpacity: 1,
    panelCollapsed: false,
    autoMinimized: false,
    autoMinimizeDone: false,
    autoMinimizeTimer: null,
    fullscreenExpanded: false,
    isFullscreen: false,
    preFullscreen: null,
    dockSide: null,
    dockHidden: false,
    dockTimer: null,
    panelPos: { x: null, y: null },
    drag: null,
    suppressMiniClick: false,
    suppressMiniTimer: null,
    saveTimer: null,
    resizeTimer: null,
  };

  // ---------------------------------------------------------------------------
  // 存储
  // ---------------------------------------------------------------------------

  function storageArea() {
    if (IS_TEST || !extApi) return null;
    return (extApi.api.storage && extApi.api.storage.local) || null;
  }

  function areaGet(area, keys) {
    if (extApi.promises) return area.get(keys);
    return new Promise((resolve) => {
      area.get(keys, (value) => {
        void (extApi.api.runtime && extApi.api.runtime.lastError);
        resolve(value || {});
      });
    });
  }

  function areaSet(area, items) {
    if (extApi.promises) return area.set(items);
    return new Promise((resolve) => {
      area.set(items, () => {
        void (extApi.api.runtime && extApi.api.runtime.lastError);
        resolve();
      });
    });
  }

  const storage = {
    async get(key, fallback) {
      const area = storageArea();
      if (area) {
        try {
          const result = await areaGet(area, [key]);
          return Object.prototype.hasOwnProperty.call(result, key) ? result[key] : fallback;
        } catch (error) {
          console.warn(LOG_PREFIX, '读取设置失败', error);
        }
      }
      try {
        const raw = localStorage.getItem(`bvb:${key}`);
        return raw ? JSON.parse(raw) : fallback;
      } catch {
        return fallback;
      }
    },

    async set(key, value) {
      const area = storageArea();
      if (area) {
        try {
          await areaSet(area, { [key]: value });
          return;
        } catch (error) {
          console.warn(LOG_PREFIX, '保存设置失败', error);
        }
      }
      try {
        localStorage.setItem(`bvb:${key}`, JSON.stringify(value));
      } catch {
        // 本地存储不可用时不影响播放
      }
    },
  };

  // ---------------------------------------------------------------------------
  // 面板
  // ---------------------------------------------------------------------------

  const PANEL_CSS = `
    :host {
      all: initial;
      position: fixed;
      right: 18px;
      bottom: 78px;
      z-index: 2147483647;
      pointer-events: auto;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei", "PingFang SC", sans-serif;
      color: #f4f5f7;
    }
    *, *::before, *::after { box-sizing: border-box; }
    .panel {
      width: 302px;
      overflow: hidden;
      border: 1px solid rgba(255, 255, 255, 0.11);
      border-radius: 16px;
      background:
        radial-gradient(130% 120% at 100% 0%, rgba(251, 114, 153, 0.16), transparent 55%),
        linear-gradient(160deg, rgba(31, 33, 41, 0.97), rgba(15, 16, 21, 0.97));
      box-shadow: 0 14px 42px rgba(0, 0, 0, 0.46), inset 0 1px 0 rgba(255, 255, 255, 0.06);
      backdrop-filter: blur(18px) saturate(1.1);
      transition: opacity 180ms ease, transform 180ms ease;
      user-select: none;
    }
    .panel[data-disabled="true"] { opacity: 0.76; }
    .head {
      display: flex;
      align-items: center;
      gap: 10px;
      padding: 13px 14px 9px;
    }
    .logo {
      width: 34px;
      height: 34px;
      flex: 0 0 auto;
      display: grid;
      place-items: center;
      border-radius: 11px;
      background: linear-gradient(135deg, #fb7299, #ff9fb7);
      box-shadow: 0 5px 16px rgba(251, 114, 153, 0.3);
    }
    .logo svg { width: 19px; height: 19px; display: block; }
    .titles { min-width: 0; flex: 1; }
    .title {
      font-size: 13px;
      line-height: 1.2;
      font-weight: 650;
      letter-spacing: 0.02em;
    }
    .status {
      margin-top: 3px;
      max-width: 205px;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      color: #9ba1af;
      font-size: 10.5px;
      line-height: 1.2;
    }
    .status[data-tone="active"] { color: #8fe0b7; }
    .status[data-tone="warn"] { color: #f4c56a; }
    .status[data-tone="error"] { color: #ff9d9d; }
    .switch {
      position: relative;
      width: 39px;
      height: 23px;
      flex: 0 0 auto;
      margin-left: 2px;
      padding: 0;
      border: 1px solid rgba(255, 255, 255, 0.12);
      border-radius: 999px;
      background: #3a3f4b;
      cursor: pointer;
      outline: none;
      transition: background 160ms ease, border-color 160ms ease;
    }
    .switch::after {
      content: "";
      position: absolute;
      top: 3px;
      left: 3px;
      width: 15px;
      height: 15px;
      border-radius: 50%;
      background: #fff;
      box-shadow: 0 1px 4px rgba(0, 0, 0, 0.35);
      transition: transform 160ms cubic-bezier(0.2, 0.9, 0.3, 1.2);
    }
    .switch[aria-checked="true"] {
      background: #fb7299;
      border-color: #fb7299;
    }
    .switch[aria-checked="true"]::after { transform: translateX(16px); }
    .switch:focus-visible { box-shadow: 0 0 0 2px rgba(251, 114, 153, 0.5); }
    .meter { padding: 1px 14px 0; }
    .bar {
      position: relative;
      height: 5px;
      overflow: hidden;
      border-radius: 999px;
      background: rgba(255, 255, 255, 0.075);
    }
    .fill {
      width: 0%;
      height: 100%;
      border-radius: inherit;
      background: linear-gradient(90deg, #62d3a4 0%, #f5c451 56%, #fb7299 100%);
      transition: width 120ms linear;
    }
    .target {
      position: absolute;
      top: -2px;
      left: 60%;
      width: 2px;
      height: 9px;
      border-radius: 2px;
      background: rgba(255, 255, 255, 0.9);
      box-shadow: 0 0 5px rgba(255, 255, 255, 0.5);
      transition: left 160ms ease;
    }
    .readout {
      display: flex;
      align-items: baseline;
      justify-content: space-between;
      gap: 8px;
      margin-top: 7px;
      font-variant-numeric: tabular-nums;
    }
    .lufs {
      font-size: 15px;
      font-weight: 650;
      letter-spacing: 0.01em;
    }
    .lufs .unit { font-size: 9.5px; font-weight: 500; color: #8d93a1; margin-left: 3px; }
    .gain { font-size: 10.5px; color: #9ba1af; white-space: nowrap; }
    .controls {
      display: flex;
      align-items: center;
      gap: 7px;
      padding: 10px 14px 11px;
    }
    .controls label { color: #8d93a1; font-size: 10.5px; }
    select {
      appearance: none;
      padding: 4px 21px 4px 7px;
      border: 1px solid rgba(255, 255, 255, 0.1);
      border-radius: 7px;
      outline: none;
      background-color: #242833;
      background-image: linear-gradient(45deg, transparent 50%, #9ba1af 50%), linear-gradient(135deg, #9ba1af 50%, transparent 50%);
      background-position: calc(100% - 10px) 50%, calc(100% - 7px) 50%;
      background-size: 3px 3px, 3px 3px;
      background-repeat: no-repeat;
      color: #e9ebef;
      font: inherit;
      font-size: 10.5px;
      cursor: pointer;
    }
    select:focus-visible { border-color: rgba(251, 114, 153, 0.65); }
    .reset {
      margin-left: auto;
      padding: 4px 8px;
      border: 1px solid rgba(251, 114, 153, 0.24);
      border-radius: 7px;
      background: rgba(251, 114, 153, 0.1);
      color: #ff9db6;
      font: inherit;
      font-size: 10.5px;
      cursor: pointer;
      transition: background 140ms ease;
    }
    .reset:hover { background: rgba(251, 114, 153, 0.18); }
    .reset:active { transform: translateY(1px); }
    .foot {
      padding: 0 14px 11px;
      color: #737987;
      font-size: 9.8px;
      line-height: 1.45;
    }
    @media (max-width: 560px) {
      :host { right: 10px; bottom: 64px; }
      .panel { width: 274px; }
      .status { max-width: 178px; }
    }
    @media (prefers-reduced-motion: reduce) {
      .panel, .switch, .switch::after, .fill, .target { transition: none; }
    }

    /* ---- 可拖动 / 可收起 / 全屏贴边 ---- */
    :host {
      display: block;
      left: 0;
      top: 0;
      right: auto;
      bottom: auto;
      transition: left 180ms ease, top 180ms ease, opacity 160ms ease;
      will-change: left, top, opacity;
    }
    :host(.dragging) { transition: none; }
    :host([data-collapsed="true"]) .panel { display: none; }
    :host([data-collapsed="true"]) .mini { display: grid; }
    .panel { width: 312px; }
    .head {
      cursor: grab;
      touch-action: none;
    }
    .head:active { cursor: grabbing; }
    .status { max-width: 168px; }
    .icon-btn {
      width: 24px;
      height: 24px;
      flex: 0 0 auto;
      display: grid;
      place-items: center;
      padding: 0;
      border: 0;
      border-radius: 7px;
      background: transparent;
      color: #9ba1af;
      cursor: pointer;
      outline: none;
    }
    .icon-btn:hover { background: rgba(255, 255, 255, 0.08); color: #fff; }
    .icon-btn:focus-visible { box-shadow: 0 0 0 2px rgba(251, 114, 153, 0.5); }
    .icon-btn svg { width: 15px; height: 15px; display: block; }
    [hidden] { display: none !important; }

    .controls { flex-wrap: wrap; }
    .target-custom {
      width: 52px;
      padding: 4px 5px;
      border: 1px solid rgba(251, 114, 153, 0.4);
      border-radius: 7px;
      outline: none;
      background: #242833;
      color: #e9ebef;
      font: inherit;
      font-size: 10.5px;
      font-variant-numeric: tabular-nums;
      text-align: center;
    }
    .target-custom:focus { border-color: rgba(251, 114, 153, 0.85); }
    .target-unit { color: #8d93a1; font-size: 9px; margin-left: -2px; }

    .opacity-row {
      display: flex;
      align-items: center;
      gap: 8px;
      padding: 0 14px 9px;
      color: #8d93a1;
      font-size: 9.8px;
    }
    .opacity-row label { white-space: nowrap; }
    .opacity-row input[type="range"] {
      flex: 1;
      min-width: 0;
      height: 4px;
      margin: 0;
      appearance: none;
      -webkit-appearance: none;
      border-radius: 999px;
      outline: none;
      background: rgba(255, 255, 255, 0.14);
      cursor: pointer;
    }
    .opacity-row input[type="range"]::-webkit-slider-thumb {
      width: 12px;
      height: 12px;
      appearance: none;
      -webkit-appearance: none;
      border: 0;
      border-radius: 50%;
      background: #fb7299;
      box-shadow: 0 1px 4px rgba(0, 0, 0, 0.4);
    }
    .opacity-row input[type="range"]::-moz-range-thumb {
      width: 12px;
      height: 12px;
      border: 0;
      border-radius: 50%;
      background: #fb7299;
    }
    .opacity-value {
      width: 30px;
      text-align: right;
      color: #9ba1af;
      font-variant-numeric: tabular-nums;
    }

    .mini {
      display: none;
      position: relative;
      width: 46px;
      height: 46px;
      place-items: center;
      padding: 0;
      border: 1px solid rgba(255, 255, 255, 0.18);
      border-radius: 15px;
      background:
        radial-gradient(120% 120% at 100% 0%, rgba(251, 114, 153, 0.28), transparent 58%),
        linear-gradient(145deg, #2b2d37, #14151b);
      box-shadow: 0 10px 28px rgba(0, 0, 0, 0.45), inset 0 1px 0 rgba(255, 255, 255, 0.08);
      cursor: grab;
      touch-action: none;
      outline: none;
    }
    .mini:active { cursor: grabbing; }
    .mini:focus-visible { box-shadow: 0 0 0 2px rgba(251, 114, 153, 0.55); }
    .mini-logo {
      width: 30px;
      height: 30px;
      display: grid;
      place-items: center;
      border-radius: 10px;
      background: linear-gradient(135deg, #fb7299, #ff9fb7);
      box-shadow: 0 4px 12px rgba(251, 114, 153, 0.28);
    }
    .mini-logo svg { width: 17px; height: 17px; display: block; }
    .mini-dot {
      position: absolute;
      right: 3px;
      bottom: 3px;
      width: 9px;
      height: 9px;
      border: 2px solid #16171d;
      border-radius: 50%;
      background: #8fe0b7;
    }
    .mini[data-tone="warn"] .mini-dot { background: #f4c56a; }
    .mini[data-tone="error"] .mini-dot { background: #ff9d9d; }
    .mini[data-tone="muted"] .mini-dot { background: #737987; }
    :host([data-docked="true"]) .mini {
      border-color: rgba(251, 114, 153, 0.45);
      box-shadow: 0 8px 24px rgba(0, 0, 0, 0.5), 0 0 0 1px rgba(251, 114, 153, 0.12);
    }
    @media (max-width: 560px) {
      .panel { width: 286px; }
      .status { max-width: 140px; }
    }
    @media (prefers-reduced-motion: reduce) {
      :host { transition: none; }
    }
  `;

  const PANEL_HTML = `
    <div class="panel" data-disabled="false">
      <div class="head">
        <div class="logo" aria-hidden="true">
          <svg viewBox="0 0 24 24" fill="none">
            <path d="M4 14V10" stroke="white" stroke-width="2.2" stroke-linecap="round"/>
            <path d="M8.5 17V7" stroke="white" stroke-width="2.2" stroke-linecap="round"/>
            <path d="M13 15.5V8.5" stroke="white" stroke-width="2.2" stroke-linecap="round"/>
            <path d="M17.5 19V5" stroke="white" stroke-width="2.2" stroke-linecap="round"/>
            <path d="M22 13V11" stroke="white" stroke-width="2.2" stroke-linecap="round"/>
          </svg>
        </div>
        <div class="titles">
          <div class="title">B站音量均衡</div>
          <div class="status" id="bvb-status" data-tone="muted">正在寻找播放器</div>
        </div>
        <button class="icon-btn" id="bvb-collapse" type="button" title="收起面板" aria-label="收起面板">
          <svg viewBox="0 0 24 24" fill="none" aria-hidden="true">
            <path d="M6 14.5 12 8.5l6 6" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>
          </svg>
        </button>
        <button class="switch" id="bvb-toggle" type="button" role="switch" aria-checked="true" aria-label="启用音量均衡"></button>
      </div>
      <div class="meter">
        <div class="bar">
          <div class="fill" id="bvb-fill"></div>
          <div class="target" id="bvb-target-mark"></div>
        </div>
        <div class="readout">
          <span class="lufs" id="bvb-lufs"><span id="bvb-lufs-value">--</span><span class="unit">LUFS</span></span>
          <span class="gain" id="bvb-gain">0.0 dB</span>
        </div>
      </div>
      <div class="controls">
        <label for="bvb-target">目标</label>
        <select id="bvb-target" aria-label="目标响度">
          <option value="-20">夜间 -20</option>
          <option value="-18">偏轻 -18</option>
          <option value="-16">标准 -16</option>
          <option value="-14">偏响 -14</option>
          <option value="custom">手动</option>
        </select>
        <input class="target-custom" id="bvb-target-custom" type="number" min="-40" max="0" step="0.5" inputmode="decimal" aria-label="手动目标响度 LUFS" hidden>
        <span class="target-unit" id="bvb-target-unit" hidden>LUFS</span>
        <button class="reset" id="bvb-reset" type="button">重新测量</button>
      </div>
      <div class="opacity-row">
        <label for="bvb-opacity">透明度</label>
        <input id="bvb-opacity" type="range" min="30" max="100" step="5" value="100" aria-label="面板透明度">
        <span class="opacity-value" id="bvb-opacity-value">100%</span>
      </div>
      <div class="foot" id="bvb-foot">自动把不同视频拉齐到同一响度，不改动 B 站原音量。</div>
    </div>
    <button class="mini" id="bvb-mini" type="button" data-tone="muted" title="展开音量均衡面板" aria-label="展开音量均衡面板">
      <span class="mini-logo" aria-hidden="true">
        <svg viewBox="0 0 24 24" fill="none">
          <path d="M4 14V10" stroke="white" stroke-width="2.2" stroke-linecap="round"/>
          <path d="M8.5 17V7" stroke="white" stroke-width="2.2" stroke-linecap="round"/>
          <path d="M13 15.5V8.5" stroke="white" stroke-width="2.2" stroke-linecap="round"/>
          <path d="M17.5 19V5" stroke="white" stroke-width="2.2" stroke-linecap="round"/>
          <path d="M22 13V11" stroke="white" stroke-width="2.2" stroke-linecap="round"/>
        </svg>
      </span>
      <span class="mini-dot" aria-hidden="true"></span>
    </button>
  `;

  function ensurePanel() {
    if (state.panel) return;
    const host = document.createElement('div');
    host.id = 'bvb-panel-host';
    const shadow = host.attachShadow({ mode: 'open' });
    // 用 DOMParser 而不是 shadow.innerHTML：AMO 的自动校验会把 innerHTML 赋值
    // 标成 "Unsafe assignment to innerHTML"，触发人工审核时的额外解释成本。
    // style 单独创建：DOMParser 可能把 <style> 放进 head，导致 shadow 根里没有样式。
    const style = document.createElement('style');
    style.textContent = PANEL_CSS;
    shadow.appendChild(style);
    const parsed = new DOMParser().parseFromString(PANEL_HTML, 'text/html');
    shadow.append(...Array.from(parsed.body.childNodes));
    (document.body || document.documentElement).appendChild(host);

    const $ = (id) => shadow.getElementById(id);
    state.panel = host;
    state.els = {
      shadow,
      panel: shadow.querySelector('.panel'),
      head: shadow.querySelector('.head'),
      mini: $('bvb-mini'),
      status: $('bvb-status'),
      toggle: $('bvb-toggle'),
      collapse: $('bvb-collapse'),
      fill: $('bvb-fill'),
      targetMark: $('bvb-target-mark'),
      lufs: $('bvb-lufs'),
      lufsValue: $('bvb-lufs-value'),
      gain: $('bvb-gain'),
      target: $('bvb-target'),
      targetCustom: $('bvb-target-custom'),
      targetUnit: $('bvb-target-unit'),
      reset: $('bvb-reset'),
      opacity: $('bvb-opacity'),
      opacityValue: $('bvb-opacity-value'),
      foot: $('bvb-foot'),
    };

    state.panelPos = defaultPosition();
    setPosition(state.panelPos.x, state.panelPos.y);
    host.style.opacity = '0';

    state.els.toggle.addEventListener('click', async () => {
      state.enabled = !state.enabled;
      state.els.toggle.setAttribute('aria-checked', String(state.enabled));
      state.els.panel.dataset.disabled = String(!state.enabled);
      if (!state.enabled) {
        applyGain(0, false);
      } else {
        reapplyBestGain();
      }
      updateUI(true);
      await saveSettings();
    });

    state.els.collapse.addEventListener('click', () => {
      setCollapsed(true);
    });

    state.els.mini.addEventListener('click', () => {
      if (state.suppressMiniClick) {
        state.suppressMiniClick = false;
        if (state.suppressMiniTimer) {
          clearTimeout(state.suppressMiniTimer);
          state.suppressMiniTimer = null;
        }
        return;
      }
      setCollapsed(false);
    });

    state.els.target.addEventListener('change', () => {
      if (state.els.target.value === 'custom') {
        state.targetMode = 'custom';
        state.targetLufs = clampTarget(state.customTargetLufs);
        refreshTargetUI();
        reapplyBestGain();
        updateUI(true);
        saveSettingsSoon();
        requestAnimationFrame(() => {
          state.els.targetCustom.focus();
          state.els.targetCustom.select();
        });
        return;
      }

      const value = Number(state.els.target.value);
      if (TARGET_PRESETS.includes(value)) {
        state.targetMode = 'preset';
        state.targetLufs = value;
        refreshTargetUI();
        reapplyBestGain();
        updateUI(true);
        saveSettingsSoon();
      }
    });

    const onCustomTarget = () => {
      const raw = state.els.targetCustom.value.trim();
      if (!raw) return;
      const value = Number(raw);
      if (!Number.isFinite(value)) return;
      state.targetMode = 'custom';
      state.customTargetLufs = clampTarget(value);
      state.targetLufs = state.customTargetLufs;
      reapplyBestGain();
      updateUI(true);
      saveSettingsSoon();
    };
    state.els.targetCustom.addEventListener('input', onCustomTarget);
    state.els.targetCustom.addEventListener('change', () => {
      onCustomTarget();
      state.els.targetCustom.value = state.targetLufs.toFixed(1);
    });

    state.els.opacity.addEventListener('input', () => {
      const value = Number(state.els.opacity.value);
      if (!Number.isFinite(value)) return;
      state.panelOpacity = Math.max(MIN_PANEL_OPACITY, Math.min(1, value / 100));
      state.els.opacityValue.textContent = `${Math.round(state.panelOpacity * 100)}%`;
      applyHostOpacity();
      saveSettingsSoon();
    });

    state.els.reset.addEventListener('click', () => {
      resetMeter(true);
      clearTimeout(ensurePanel.resetTimer);
      ensurePanel.resetTimer = setTimeout(() => {
        state.forceNeutralUntil = 0;
        reapplyBestGain();
      }, 1500);
      state.forceNeutralUntil = performance.now() + 1500;
      applyGain(0, false);
      state.usingCache = '';
      state.cachedLufs = null;
      state.lastCacheBlocks = 0;
      updateUI(true);
    });

    setupDrag(state.els.head, false);
    setupDrag(state.els.mini, true);

    state.els.mini.dataset.tone = 'muted';
    host.addEventListener('pointerdown', notePanelInteraction, true);
    state.els.panel.addEventListener('input', notePanelInteraction);
    state.els.panel.addEventListener('keydown', notePanelInteraction);
    host.addEventListener('pointerenter', () => {
      clearDockTimer();
      if (state.isFullscreen && effectiveCollapsed() && state.dockHidden) {
        setDockHidden(false);
      }
    });
    host.addEventListener('pointerleave', () => {
      if (state.isFullscreen && effectiveCollapsed() && state.dockSide) {
        scheduleDockHide(900);
      }
    });
  }

  function setText(el, text) {
    if (el && el.textContent !== text) el.textContent = text;
  }

  function setStatus(text, tone = 'muted') {
    if (!state.els) return;
    setText(state.els.status, text);
    if (state.els.status.dataset.tone !== tone) state.els.status.dataset.tone = tone;
  }

  function gainFor(lufs) {
    return Math.max(MIN_GAIN_DB, Math.min(MAX_GAIN_DB, state.targetLufs - lufs));
  }

  function clampTarget(value) {
    const clamped = Math.max(MIN_TARGET_LUFS, Math.min(MAX_TARGET_LUFS, value));
    return Math.round(clamped * 10) / 10;
  }

  function refreshTargetUI() {
    if (!state.els) return;
    const custom = state.targetMode === 'custom';
    const selectValue = custom ? 'custom' : String(state.targetLufs);
    if (state.els.target.value !== selectValue) state.els.target.value = selectValue;
    state.els.targetCustom.hidden = !custom;
    state.els.targetUnit.hidden = !custom;
    if (custom && document.activeElement !== state.els.targetCustom) {
      state.els.targetCustom.value = state.targetLufs.toFixed(1);
    }
    if (state.els.opacity.value !== String(Math.round(state.panelOpacity * 100))) {
      state.els.opacity.value = String(Math.round(state.panelOpacity * 100));
    }
    state.els.opacityValue.textContent = `${Math.round(state.panelOpacity * 100)}%`;
    state.els.targetMark.style.left = `${lufsToPercent(state.targetLufs)}%`;
  }

  /**
   * MediaElementAudioSourceNode 的输出会带上 <video>.volume。
   * 测量值除以用户音量，才能得到视频本身的响度；这样用户调小 B 站音量时，
   * 我们不会反过来把它补回去。
   */
  function volumeCompensatedLufs(lufs) {
    if (!Number.isFinite(lufs)) return lufs;
    const volume = state.video ? state.video.volume : 1;
    if (!Number.isFinite(volume) || volume <= 0) return lufs;
    return lufs - 20 * Math.log10(volume);
  }

  function formatDb(db) {
    const value = Math.abs(db) < 0.05 ? 0 : db;
    if (value === 0) return '0.0 dB';
    return `${value > 0 ? '+' : '−'}${Math.abs(value).toFixed(1)} dB`;
  }

  function lufsToPercent(lufs) {
    return Math.max(0, Math.min(100, ((lufs + 40) / 40) * 100));
  }

  function updateUI(force = false) {
    if (!state.els) return;
    const m = state.meterData;
    const video = state.video;
    const blocks = m && Number.isFinite(m.blocks) ? m.blocks : 0;
    const measured = m && Number.isFinite(m.integrated)
      ? volumeCompensatedLufs(m.integrated)
      : (m && Number.isFinite(m.shortTerm) ? volumeCompensatedLufs(m.shortTerm) : null);

    const lufsText = measured == null ? '--' : measured.toFixed(1);
    const lufsKey = `${lufsText}`;
    if (force || state.lastUI.lufs !== lufsKey) {
      state.els.lufsValue.textContent = lufsText;
      state.lastUI.lufs = lufsKey;
    }

    const gainText = state.enabled ? formatDb(state.appliedDb) : '已关闭';
    if (force || state.lastUI.gain !== gainText) {
      setText(state.els.gain, gainText);
      state.lastUI.gain = gainText;
    }

    const fill = measured == null ? 0 : lufsToPercent(measured);
    state.els.fill.style.width = `${fill.toFixed(1)}%`;

    let status = '';
    let tone = 'muted';
    if (!state.enabled) {
      status = '均衡已关闭';
    } else if (!state.ctx) {
      status = '点击页面空白处启用';
      tone = 'warn';
    } else if (!video) {
      status = '等待视频播放';
    } else if (video.muted || video.volume === 0) {
      status = '视频已静音';
      tone = 'warn';
    } else if (state.unsupportedReason && !state.fallbackMode) {
      status = state.unsupportedReason;
      tone = 'error';
    } else if (state.attaching) {
      // 切换后新的音频图 / worklet 尚未接好：明确显示测量中，绝不能显示“已均衡”。
      status = '测量中 · 正在接入播放器…';
      tone = 'warn';
    } else if (blocks >= 25 && measured != null) {
      status = `已均衡 · 参考 ${measured.toFixed(1)} LUFS`;
      tone = 'active';
    } else if (blocks > 0) {
      status = `测量中 · ${(0.4 + blocks * 0.1).toFixed(1)} 秒`;
      tone = 'warn';
    } else {
      // 上下文刚切换、旧读数已清空、新消息还没到：保持“测量中”，
      // 面板 LUFS 读数由上方逻辑渲染为 "--"。
      status = '测量中 · 正在采集…';
      tone = 'warn';
    }
    setStatus(status, tone);
    state.els.mini.dataset.tone = tone;
    refreshTargetUI();

    let foot = '自动把不同视频拉齐到同一响度，不改动 B 站原音量。';
    if (!state.enabled) {
      foot = '开关关闭时不会改动声音；测量结果仍会保留。';
    } else if (state.contextInfo && state.contextInfo.live) {
      foot = '直播流会持续校准，不缓存房间响度。';
    } else if (state.usingCache === 'up') {
      foot = '已按这位 UP 主的历史响度校准，播放几秒后会再精调。';
    } else if (state.usingCache === 'video') {
      foot = '已应用这个视频上次的测量结果。';
    } else if (state.fallbackMode) {
      foot = '当前使用兼容测量模式，精度略低于标准模式。';
    } else if (blocks >= 25) {
      foot = '测量只在本机进行，不会上传任何数据。';
    }
    if (state.els.foot.textContent !== foot) state.els.foot.textContent = foot;
    syncAutoMinimize();
  }

  // ---------------------------------------------------------------------------
  // 面板位置 / 收起 / 全屏贴边
  // ---------------------------------------------------------------------------

  function effectiveCollapsed() {
    if (state.isFullscreen) return !state.fullscreenExpanded;
    return state.panelCollapsed || state.autoMinimized;
  }

  function isBalancedReady() {
    if (!state.enabled || state.isFullscreen) return false;
    if (!state.ctx || state.ctx.state !== 'running' || !state.video) return false;
    if (state.video.muted || state.video.volume <= 0) return false;
    if (state.unsupportedReason && !state.fallbackMode) return false;
    const meter = state.meterData;
    if (!meter || !Number.isFinite(meter.blocks) || meter.blocks < 25) return false;
    const measured = Number.isFinite(meter.integrated) ? meter.integrated : meter.shortTerm;
    return Number.isFinite(measured) && meter.peak > 1e-5;
  }

  function clearAutoMinimizeTimer() {
    if (state.autoMinimizeTimer) {
      clearTimeout(state.autoMinimizeTimer);
      state.autoMinimizeTimer = null;
    }
  }

  function syncAutoMinimize() {
    if (state.autoMinimizeDone) {
      clearAutoMinimizeTimer();
      return;
    }
    if (!isBalancedReady() || effectiveCollapsed()) {
      clearAutoMinimizeTimer();
      return;
    }
    if (!state.autoMinimizeTimer) {
      state.autoMinimizeTimer = setTimeout(fireAutoMinimize, 5000);
    }
  }

  function fireAutoMinimize() {
    state.autoMinimizeTimer = null;
    if (state.autoMinimizeDone || !isBalancedReady() || effectiveCollapsed()) return;

    const focused = state.els && state.els.shadow ? state.els.shadow.activeElement : null;
    const focusedInside = focused && focused !== state.els.panel;
    if (state.drag || (state.panel && state.panel.matches(':hover')) || focusedInside) {
      state.autoMinimizeTimer = setTimeout(fireAutoMinimize, 2000);
      return;
    }

    state.autoMinimizeDone = true;
    state.autoMinimized = true;
    applyPanelState();
    requestAnimationFrame(() => {
      if (!state.isFullscreen) setPosition(state.panelPos.x, state.panelPos.y);
      refreshTargetUI();
    });
  }

  function notePanelInteraction() {
    if (state.autoMinimizeDone) return;
    clearAutoMinimizeTimer();
    syncAutoMinimize();
  }

  function resetAutoMinimize() {
    clearAutoMinimizeTimer();
    state.autoMinimized = false;
    state.autoMinimizeDone = false;
  }

  function hostSize() {
    if (!state.panel) return { width: 312, height: 190 };
    const rect = state.panel.getBoundingClientRect();
    return {
      width: rect.width || 312,
      height: rect.height || 190,
    };
  }

  function clampPosition(x, y) {
    const { width, height } = hostSize();
    const maxX = Math.max(4, window.innerWidth - width - 4);
    const maxY = Math.max(4, window.innerHeight - height - 4);
    return {
      x: Math.min(Math.max(4, Number.isFinite(x) ? x : maxX), maxX),
      y: Math.min(Math.max(4, Number.isFinite(y) ? y : maxY), maxY),
    };
  }

  function defaultPosition() {
    const { width, height } = hostSize();
    return {
      x: Math.max(4, window.innerWidth - width - 18),
      y: Math.max(4, window.innerHeight - height - 78),
    };
  }

  function setPosition(x, y) {
    if (!state.panel) return;
    const pos = clampPosition(x, y);
    state.panelPos = pos;
    state.panel.style.left = `${Math.round(pos.x)}px`;
    state.panel.style.top = `${Math.round(pos.y)}px`;
  }

  function dockX(side, hidden) {
    const { width } = hostSize();
    if (side === 'left') {
      return hidden ? -(width - DOCK_PEEK) : DOCK_GAP;
    }
    return hidden ? window.innerWidth - DOCK_PEEK : window.innerWidth - width - DOCK_GAP;
  }

  function applyHostOpacity() {
    if (!state.panel) return;
    const factor = state.dockHidden && state.isFullscreen && effectiveCollapsed() ? 0.55 : 1;
    state.panel.style.opacity = String(Math.max(0.08, state.panelOpacity * factor));
  }

  function clearDockTimer() {
    if (state.dockTimer) {
      clearTimeout(state.dockTimer);
      state.dockTimer = null;
    }
  }

  function scheduleDockHide(delay = 1600) {
    clearDockTimer();
    if (!state.isFullscreen || !effectiveCollapsed() || !state.dockSide) return;
    state.dockTimer = setTimeout(() => {
      state.dockTimer = null;
      if (state.isFullscreen && effectiveCollapsed() && state.dockSide) setDockHidden(true);
    }, delay);
  }

  function setDockHidden(hidden) {
    if (!state.panel) return;
    if (!state.dockSide || !state.isFullscreen || !effectiveCollapsed()) {
      state.dockHidden = false;
      applyHostOpacity();
      return;
    }
    state.dockHidden = Boolean(hidden);
    state.panel.dataset.docked = 'true';
    state.panel.dataset.dockHidden = String(state.dockHidden);
    const { height } = hostSize();
    const y = Math.max(4, Math.min(state.panelPos.y, window.innerHeight - height - 4));
    state.panelPos.y = y;
    state.panel.style.left = `${Math.round(dockX(state.dockSide, state.dockHidden))}px`;
    state.panel.style.top = `${Math.round(y)}px`;
    applyHostOpacity();
  }

  function applyPanelState() {
    if (!state.panel) return;
    state.panel.dataset.collapsed = String(effectiveCollapsed());
    state.panel.dataset.fullscreen = String(state.isFullscreen);

    if (state.isFullscreen && state.dockSide && effectiveCollapsed()) {
      state.panel.dataset.docked = 'true';
      setDockHidden(state.dockHidden);
      return;
    }

    delete state.panel.dataset.docked;
    delete state.panel.dataset.dockHidden;
    state.dockHidden = false;
    if (!Number.isFinite(state.panelPos.x) || !Number.isFinite(state.panelPos.y)) {
      state.panelPos = defaultPosition();
    }
    setPosition(state.panelPos.x, state.panelPos.y);
    applyHostOpacity();
  }

  function clampPanelPosition() {
    if (!state.panel || (state.isFullscreen && state.dockSide)) return;
    setPosition(state.panelPos.x, state.panelPos.y);
  }

  function dockToNearestSide() {
    if (!state.isFullscreen || !effectiveCollapsed()) return;
    const { width } = hostSize();
    state.dockSide = state.panelPos.x + width / 2 < window.innerWidth / 2 ? 'left' : 'right';
    state.dockHidden = false;
    applyPanelState();
    scheduleDockHide(1600);
  }

  function setCollapsed(collapsed) {
    if (state.isFullscreen) {
      state.fullscreenExpanded = !collapsed;
    } else {
      state.autoMinimizeDone = true;
      state.autoMinimized = false;
      clearAutoMinimizeTimer();
      state.panelCollapsed = collapsed;
    }
    state.dockHidden = false;
    applyPanelState();
    requestAnimationFrame(() => {
      if (!state.isFullscreen) {
        setPosition(state.panelPos.x, state.panelPos.y);
      } else if (!effectiveCollapsed()) {
        const { width } = hostSize();
        const x = state.dockSide === 'left' ? DOCK_GAP : window.innerWidth - width - DOCK_GAP;
        setPosition(x, state.panelPos.y);
      } else if (!state.dockSide) {
        dockToNearestSide();
      } else {
        scheduleDockHide(1500);
      }
      refreshTargetUI();
    });
    saveSettingsSoon();
  }

  function setupDrag(handle, allowButton) {
    if (!handle) return;
    handle.addEventListener('pointerdown', (event) => {
      if (event.button !== 0) return;
      if (!allowButton && event.target.closest('button, select, input, label, a')) return;
      beginDrag(event, handle);
    });
  }

  function beginDrag(event, handle) {
    if (!state.panel) return;
    const rect = state.panel.getBoundingClientRect();
    state.drag = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      left: rect.left,
      top: rect.top,
      moved: false,
    };
    state.dockHidden = false;
    applyHostOpacity();
    try { handle.setPointerCapture(event.pointerId); } catch {}
    state.panel.classList.add('dragging');
    document.addEventListener('pointermove', onDragMove, true);
    document.addEventListener('pointerup', endDrag, true);
    document.addEventListener('pointercancel', endDrag, true);
  }

  function onDragMove(event) {
    if (!state.drag || event.pointerId !== state.drag.pointerId) return;
    const dx = event.clientX - state.drag.startX;
    const dy = event.clientY - state.drag.startY;
    if (!state.drag.moved && Math.hypot(dx, dy) < 4) return;
    state.drag.moved = true;
    if (state.dockSide) {
      state.dockSide = null;
      delete state.panel.dataset.docked;
      delete state.panel.dataset.dockHidden;
      state.dockHidden = false;
      applyHostOpacity();
    }
    setPosition(state.drag.left + dx, state.drag.top + dy);
    event.preventDefault();
  }

  function endDrag(event) {
    if (!state.drag || (event && event.pointerId !== state.drag.pointerId)) return;
    const moved = state.drag.moved;
    state.drag = null;
    state.panel.classList.remove('dragging');
    document.removeEventListener('pointermove', onDragMove, true);
    document.removeEventListener('pointerup', endDrag, true);
    document.removeEventListener('pointercancel', endDrag, true);
    if (!moved) return;
    state.suppressMiniClick = true;
    if (state.suppressMiniTimer) clearTimeout(state.suppressMiniTimer);
    state.suppressMiniTimer = setTimeout(() => {
      state.suppressMiniClick = false;
      state.suppressMiniTimer = null;
    }, 400);
    saveSettingsSoon();
    if (state.isFullscreen && effectiveCollapsed()) {
      dockToNearestSide();
    } else {
      setPosition(state.panelPos.x, state.panelPos.y);
    }
  }

  function placePanel() {
    if (!state.panel) return;
    const fs = document.fullscreenElement;

    // 直播播放器可能位于同源 iframe 内。iframe 全屏时，顶层文档的
    // fullscreenElement 是 iframe 本身，把面板 append 到 iframe 元素上不会渲染；
    // 同源时直接把面板 adopt 到 iframe 文档里，退出全屏后再移回顶层。
    if (fs && fs.tagName === 'IFRAME') {
      try {
        const frameDocument = fs.contentDocument;
        if (frameDocument && frameDocument.body) {
          if (state.panel.ownerDocument !== frameDocument) {
            frameDocument.body.appendChild(frameDocument.adoptNode(state.panel));
          } else if (state.panel.parentElement !== frameDocument.body) {
            frameDocument.body.appendChild(state.panel);
          }
          return;
        }
      } catch {
        // 跨域 iframe 只能在顶层保留面板
      }
    }

    const parent = fs && fs.tagName !== 'VIDEO' ? fs : (document.body || document.documentElement);
    if (state.panel.ownerDocument !== document) {
      try {
        document.body.appendChild(document.adoptNode(state.panel));
      } catch {
        // iframe 文档已经销毁时保持现状，下一次 tick 会再尝试
      }
    } else if (state.panel.parentElement !== parent) {
      parent.appendChild(state.panel);
    }
  }

  function isWebFullscreen() {
    const selector = '.bpx-player-container[data-screen="full"], .bpx-player-container[data-screen="web"], ' +
      '.bilibili-player-video-wrap[data-screen="full"], .bilibili-player-video-wrap[data-screen="web"], ' +
      '#bilibili-player[data-screen="full"]';
    if (document.querySelector(selector)) return true;
    for (const frame of Array.from(document.querySelectorAll('iframe'))) {
      try {
        const frameDocument = frame.contentDocument;
        if (frameDocument && (frameDocument.fullscreenElement || frameDocument.querySelector(selector))) {
          return true;
        }
      } catch {
        // 跨域 iframe 跳过
      }
    }
    return false;
  }

  function detectFullscreen() {
    return Boolean(document.fullscreenElement) || isWebFullscreen();
  }

  function handleFullscreenChange(next = detectFullscreen()) {
    if (next === state.isFullscreen) {
      if (next) placePanel();
      return;
    }
    if (next) {
      state.preFullscreen = {
        collapsed: state.panelCollapsed,
        x: state.panelPos.x,
        y: state.panelPos.y,
      };
      state.isFullscreen = true;
      state.fullscreenExpanded = false;
      state.dockHidden = false;
      clearAutoMinimizeTimer();
      placePanel();
      const { width } = hostSize();
      state.dockSide = state.panelPos.x + width / 2 < window.innerWidth / 2 ? 'left' : 'right';
      applyPanelState();
      requestAnimationFrame(() => {
        const { height } = hostSize();
        state.panelPos.y = Math.min(Math.max(12, state.panelPos.y), Math.max(12, window.innerHeight - height - 12));
        setDockHidden(false);
        scheduleDockHide(1800);
      });
    } else {
      clearDockTimer();
      state.isFullscreen = false;
      state.fullscreenExpanded = false;
      state.dockSide = null;
      state.dockHidden = false;
      if (state.preFullscreen) {
        state.panelCollapsed = state.preFullscreen.collapsed;
        if (Number.isFinite(state.preFullscreen.x) && Number.isFinite(state.preFullscreen.y)) {
          state.panelPos = { x: state.preFullscreen.x, y: state.preFullscreen.y };
        }
      }
      state.preFullscreen = null;
      placePanel();
      applyPanelState();
      requestAnimationFrame(clampPanelPosition);
    }
  }

  // ---------------------------------------------------------------------------
  // 设置与缓存
  // ---------------------------------------------------------------------------

  async function loadSettings() {
    const saved = await storage.get('settings', {});
    if (saved && typeof saved === 'object') {
      state.enabled = saved.enabled !== false;

      const savedTarget = Number(saved.targetLufs);
      if (Number.isFinite(savedTarget)) state.targetLufs = clampTarget(savedTarget);

      const savedCustom = Number(saved.customTargetLufs);
      if (Number.isFinite(savedCustom)) {
        state.customTargetLufs = clampTarget(savedCustom);
      } else {
        state.customTargetLufs = state.targetLufs;
      }

      state.targetMode = saved.targetMode === 'custom' || !TARGET_PRESETS.includes(state.targetLufs)
        ? 'custom'
        : 'preset';
      if (state.targetMode === 'custom') state.targetLufs = state.customTargetLufs;

      const opacity = Number(saved.opacity);
      if (Number.isFinite(opacity)) {
        state.panelOpacity = Math.max(MIN_PANEL_OPACITY, Math.min(1, opacity));
      }

      state.panelCollapsed = saved.collapsed === true;

      const pos = saved.panelPos;
      if (pos && Number.isFinite(pos.x) && Number.isFinite(pos.y)) {
        state.panelPos = { x: pos.x, y: pos.y };
      }
    }

    const cache = await storage.get('loudnessCache', {});
    if (cache && typeof cache === 'object') {
      const now = Date.now();
      const entries = Object.entries(cache).filter(([, value]) => {
        return value && Number.isFinite(value.lufs) && Number.isFinite(value.ts) && now - value.ts < CACHE_MAX_AGE_MS;
      });
      entries.sort((a, b) => b[1].ts - a[1].ts);
      state.cache = Object.fromEntries(entries.slice(0, CACHE_MAX_ENTRIES));
    }
    if (state.els) {
      state.els.toggle.setAttribute('aria-checked', String(state.enabled));
      state.els.panel.dataset.disabled = String(!state.enabled);
      applyPanelState();
      refreshTargetUI();
    }
  }

  async function saveSettings() {
    if (state.saveTimer) {
      clearTimeout(state.saveTimer);
      state.saveTimer = null;
    }
    await storage.set('settings', {
      enabled: state.enabled,
      targetLufs: state.targetLufs,
      targetMode: state.targetMode,
      customTargetLufs: state.customTargetLufs,
      opacity: state.panelOpacity,
      collapsed: state.panelCollapsed,
      panelPos: {
        x: Number.isFinite(state.panelPos.x) ? Math.round(state.panelPos.x) : null,
        y: Number.isFinite(state.panelPos.y) ? Math.round(state.panelPos.y) : null,
      },
    });
  }

  function saveSettingsSoon() {
    if (state.saveTimer) clearTimeout(state.saveTimer);
    state.saveTimer = setTimeout(() => {
      state.saveTimer = null;
      saveSettings().catch(() => {});
    }, 350);
  }

  function cacheKeyList(info = state.contextInfo) {
    if (!info || info.live) return [];
    const keys = [];
    if (info.bv) keys.push(`v:${info.bv}`);
    if (info.mid) keys.push(`u:${info.mid}`);
    return keys;
  }

  function lookupCache(info = state.contextInfo) {
    const now = Date.now();
    for (const key of cacheKeyList(info)) {
      const entry = state.cache[key];
      if (entry && Number.isFinite(entry.lufs) && now - entry.ts < CACHE_MAX_AGE_MS) {
        return { ...entry, key };
      }
    }
    return null;
  }

  function pruneCache() {
    const entries = Object.entries(state.cache).sort((a, b) => (b[1].ts || 0) - (a[1].ts || 0));
    if (entries.length > CACHE_MAX_ENTRIES) {
      state.cache = Object.fromEntries(entries.slice(0, CACHE_MAX_ENTRIES));
    }
  }

  async function writeCache(lufs, epoch = state.contextEpoch) {
    const info = state.contextInfo;
    // 直播上下文（l: 键）不读也不写房间缓存；视频上下文才按 v:/u: 键写入。
    if (!info || info.live) return;
    // 测量来自旧上下文（纪元已推进 / key 已变化）时，绝不能写进新视频缓存。
    if (epoch !== state.contextEpoch || state.key !== info.key) return;
    if (!Number.isFinite(lufs)) return;
    const now = Date.now();
    const value = {
      lufs: Math.round(lufs * 10) / 10,
      ts: now,
      title: (info.title || '').slice(0, 120),
      up: (info.upName || '').slice(0, 60),
    };
    const keys = cacheKeyList(info);
    if (!keys.length) return;
    for (const key of keys) state.cache[key] = value;
    pruneCache();
    state.lastCacheWriteAt = now;
    await storage.set('loudnessCache', state.cache);
  }

  function flushCacheSoon(lufs) {
    if (!Number.isFinite(lufs)) return;
    // 捕获这条测量所属的纪元；8 秒节流窗口内若发生切换，writeCache 会自我丢弃。
    const epoch = state.contextEpoch;
    const now = Date.now();
    if (now - state.lastCacheWriteAt < 8000) return;
    writeCache(lufs, epoch).catch(() => {});
  }

  // ---------------------------------------------------------------------------
  // 播放器与页面上下文
  // ---------------------------------------------------------------------------

  function getLiveRoomId() {
    if (location.hostname === 'live.bilibili.com') {
      const match = location.pathname.match(/^\/(?:blanc\/)?(\d+)/i);
      if (match) return match[1];
    }
    if (location.pathname.startsWith('/blackboard/live/') || location.pathname.startsWith('/live/')) {
      const pathMatch = location.pathname.match(/\/(\d+)(?:\/|$)/);
      if (pathMatch) return pathMatch[1];
      const queryMatch = location.search.match(/[?&](?:room_id|roomId)=(\d+)/i);
      if (queryMatch) return queryMatch[1];
    }
    return '';
  }

  function readContext() {
    const match = location.pathname.match(/\/video\/(BV[0-9A-Za-z]+)/i)
      || location.search.match(/[?&]bvid=(BV[0-9A-Za-z]+)/i);
    const bv = match ? match[1] : '';
    const roomId = getLiveRoomId();
    const live = Boolean(roomId);

    let mid = '';
    let upName = '';
    const upLink = document.querySelector(
      live
        ? '#head-info-vm .up-name, .room-owner-username, .up-name, a[href*="space.bilibili.com"]'
        : '.up-name, .up-info-container .up-name, .up-detail .up-name, a.up-name'
    ) || document.querySelector('a[href*="space.bilibili.com"]');
    if (upLink) {
      const anchor = upLink.closest('a') || upLink;
      const href = anchor.getAttribute('href') || anchor.href || '';
      const midMatch = href.match(/space\.bilibili\.com\/(\d+)/);
      if (midMatch) mid = midMatch[1];
      upName = (upLink.textContent || '').trim();
    }

    const titleEl = document.querySelector(
      live
        ? 'h1.live-room-title, .room-title, #live-title, h1[title]'
        : 'h1.video-title, .video-title, h1[title]'
    );
    const title = titleEl
      ? (titleEl.getAttribute('title') || titleEl.textContent || '').trim()
      : (document.title || '').replace(/[_\-|]\s*(哔哩哔哩直播|哔哩哔哩).*$/, '').trim();

    let key;
    if (live) key = `l:${roomId}`;
    else if (bv) key = `v:${bv}`;
    else key = `p:${location.pathname}${location.search}`;

    return {
      key,
      bv,
      mid,
      upName,
      title,
      live,
      roomId,
    };
  }

  function isVisible(el) {
    if (!el || !el.isConnected) return false;
    const view = el.ownerDocument && el.ownerDocument.defaultView ? el.ownerDocument.defaultView : window;
    const style = view.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) return false;
    return true;
  }

  function collectVideosFromDocument(doc, depth = 0, videos = []) {
    videos.push(...Array.from(doc.querySelectorAll('video')));
    if (depth >= 2) return videos;
    for (const frame of Array.from(doc.querySelectorAll('iframe'))) {
      try {
        const frameDocument = frame.contentDocument;
        if (frameDocument) collectVideosFromDocument(frameDocument, depth + 1, videos);
      } catch {
        // 跨域 iframe 跳过
      }
    }
    return videos;
  }

  function collectVideos() {
    // B 站直播的播放器可能放在同源的 blanc iframe（甚至嵌套 iframe）里，
    // 顶层脚本仍然可以直接拿到 video 元素并接入 Web Audio。
    return collectVideosFromDocument(document);
  }

  function bindFrameGestures(doc = document, depth = 0) {
    for (const frame of Array.from(doc.querySelectorAll('iframe'))) {
      let frameDocument;
      try {
        frameDocument = frame.contentDocument;
      } catch {
        continue;
      }
      if (!frameDocument) continue;
      if (frame.__bvbGestureBound !== frameDocument) {
        frame.__bvbGestureBound = frameDocument;
        frameDocument.addEventListener('pointerdown', onGesture, true);
        frameDocument.addEventListener('keydown', onGesture, true);
        frameDocument.addEventListener('touchstart', onGesture, true);
      }
      if (depth < 2) bindFrameGestures(frameDocument, depth + 1);
    }
  }

  function findMainVideo() {
    const videos = collectVideos();
    let best = null;
    let bestScore = -Infinity;

    for (const video of videos) {
      if (!isVisible(video)) continue;
      const rect = video.getBoundingClientRect();
      if (rect.width < 160 || rect.height < 90) continue;

      let score = rect.width * rect.height;
      if (!video.paused && !video.ended) score += 100000000;
      if (!video.muted && video.volume > 0) score += 50000000;
      if (video.closest('#bilibili-player, .bpx-player-container, .bilibili-player-video, .bpx-player-video-area, #live-player, .live-player, .live-player-mount, #player-wrap, .web-player')) {
        score += 200000000;
      }
      if (score > bestScore) {
        bestScore = score;
        best = video;
      }
    }
    return best;
  }

  function bindVideo(video) {
    if (!video || video.__bvbBound) return;
    video.__bvbBound = true;
    video.addEventListener('play', () => {
      ensureContext().then((ok) => {
        if (ok) attach(video);
      }).catch(() => {});
      updateUI();
    });
    video.addEventListener('seeking', () => {
      resetMeter(true);
      state.lastCacheBlocks = 0;
      updateUI(true);
    });
    video.addEventListener('volumechange', () => {
      // 音量条会改变 source 的输出电平。历史块是在旧音量下测的，
      // 直接拿新音量去补偿旧 integrated 会算出错误的增益。
      // 所以音量变化后先停用自适应，等 250 ms 稳定后清空测量历史重测。
      state.volumeChanging = true;
      if (state.volumeTimer) clearTimeout(state.volumeTimer);
      state.volumeTimer = setTimeout(() => {
        state.volumeChanging = false;
        state.volumeTimer = null;
        resetMeter(true);
        state.lastCacheBlocks = 0;
        updateUI(true);
      }, 250);
      updateUI(true);
    });
    // 同一 <video> 换源（currentSrc 变化，例如 B 站播放器内切集 / 清晰度切换）
    // 必须和 URL key 变化走同一条失效链路：纪元 +1、清空读数与缓存套用、
    // reset worklet，再按新源重新测量 / 套用历史值。
    const onSourceChanged = () => {
      const nextSrc = video.currentSrc || video.src || '';
      if (!nextSrc || nextSrc === state.currentSrc) return;
      handleVideoSourceChanged(video, nextSrc);
    };
    video.addEventListener('loadedmetadata', onSourceChanged);
    video.addEventListener('srcchange', onSourceChanged);
  }

  // ---------------------------------------------------------------------------
  // 音频图
  // ---------------------------------------------------------------------------

  function getWorkletUrl() {
    if (window.__BVB_WORKLET_URL__) return window.__BVB_WORKLET_URL__;
    const runtime = extApi && extApi.api.runtime;
    if (runtime && runtime.getURL) {
      // Chromium 得到 chrome-extension://…，Firefox 得到 moz-extension://…
      return runtime.getURL('src/loudness-worklet.js');
    }
    return new URL('loudness-worklet.js', location.href).href;
  }

  async function fetchWorkletCode(url) {
    const response = await fetch(url);
    if (!response.ok) throw new Error(`读取 worklet 失败：HTTP ${response.status}`);
    return response.text();
  }

  /**
   * 加载 AudioWorklet 模块。
   *
   * Chromium 可以直接把扩展 URL 交给 addModule；Firefox 对 worklet 模块的取源
   * 和 blob 的 principal 更严格，所以按顺序退让：
   *   1. 扩展 URL（chrome-extension:// / moz-extension://）；
   *   2. 先用扩展权限 fetch 源码，再转成 Blob URL 加载。
   * 两条路径都失败时，调用方会退到 AnalyserNode 兼容测量。
   */
  async function loadWorklet(ctx) {
    if (ctx.__bvbWorkletLoaded) return state.workletMode || 'direct';
    const url = getWorkletUrl();
    const failures = [];

    try {
      await ctx.audioWorklet.addModule(url);
      ctx.__bvbWorkletLoaded = true;
      state.workletMode = 'direct';
      return 'direct';
    } catch (error) {
      failures.push(`直接加载：${(error && error.message) || error}`);
      console.warn(LOG_PREFIX, 'AudioWorklet 直接加载失败，改用 Blob URL', error);
    }

    try {
      const code = await fetchWorkletCode(url);
      const blobUrl = URL.createObjectURL(new Blob([code], { type: 'text/javascript' }));
      try {
        await ctx.audioWorklet.addModule(blobUrl);
      } finally {
        setTimeout(() => URL.revokeObjectURL(blobUrl), 10000);
      }
      ctx.__bvbWorkletLoaded = true;
      state.workletMode = 'blob';
      return 'blob';
    } catch (error) {
      failures.push(`Blob 加载：${(error && error.message) || error}`);
      console.warn(LOG_PREFIX, 'AudioWorklet Blob 加载也失败', error);
    }

    throw new Error(failures.join('；'));
  }

  async function ensureContext() {
    if (state.ctx) {
      if (state.ctx.state === 'suspended') {
        try {
          await state.ctx.resume();
        } catch {
          // 浏览器仍要求用户手势
        }
      }
      return state.ctx.state === 'running';
    }

    const AudioContextClass = window.AudioContext || window.webkitAudioContext;
    if (!AudioContextClass) {
      state.unsupportedReason = '浏览器不支持 Web Audio';
      updateUI(true);
      return false;
    }

    try {
      state.ctx = new AudioContextClass({ latencyHint: 'interactive' });
      if (state.ctx.state === 'suspended') {
        try {
          await state.ctx.resume();
        } catch {
          // 等待用户手势
        }
      }
    } catch (error) {
      console.warn(LOG_PREFIX, '创建 AudioContext 失败', error);
      state.unsupportedReason = '无法启动音频处理';
      updateUI(true);
      return false;
    }

    return state.ctx.state === 'running';
  }

  function getSource(video) {
    if (state.sourceCache.has(video)) return state.sourceCache.get(video);
    const source = state.ctx.createMediaElementSource(video);
    state.sourceCache.set(video, source);
    return source;
  }

  function detachAudio() {
    if (state.volumeTimer) {
      clearTimeout(state.volumeTimer);
      state.volumeTimer = null;
    }
    state.volumeChanging = false;
    if (state.fallbackTimer) {
      clearInterval(state.fallbackTimer);
      state.fallbackTimer = null;
    }
    if (state.meterPort) {
      try { state.meterPort.onmessage = null; } catch {}
      state.meterPort = null;
    }
    if (state.meter) {
      try { state.meter.disconnect(); } catch {}
      state.meter = null;
    }
    if (state.silentNode) {
      try { state.silentNode.disconnect(); } catch {}
      state.silentNode = null;
    }
    if (state.gain) {
      try { state.gain.disconnect(); } catch {}
      state.gain = null;
    }
    if (state.limiter) {
      try { state.limiter.disconnect(); } catch {}
      state.limiter = null;
    }
    if (state.source) {
      try { state.source.disconnect(); } catch {}
      state.source = null;
    }
    state.attachedVideo = null;
    state.meterData = null;
    state.appliedDb = 0;
    state.fallbackBuffer = null;
    state.fallbackBlocks = 0;
    state.fallbackLufs = null;
  }

  function createLimiter() {
    const limiter = state.ctx.createDynamicsCompressor();
    limiter.threshold.value = -2.5;
    limiter.knee.value = 0;
    limiter.ratio.value = 20;
    limiter.attack.value = 0.002;
    limiter.release.value = 0.25;
    return limiter;
  }

  function setupAnalyserMeter(source) {
    const analyser = state.ctx.createAnalyser();
    analyser.fftSize = 8192;
    analyser.smoothingTimeConstant = 0;
    source.connect(analyser);

    const silent = state.ctx.createGain();
    silent.gain.value = 0;
    analyser.connect(silent);
    silent.connect(state.ctx.destination);

    state.meter = analyser;
    state.silentNode = silent;
    const buffer = new Float32Array(analyser.fftSize);
    state.fallbackBuffer = buffer;
    state.fallbackBlocks = 0;
    state.fallbackLufs = null;
    state.fallbackMode = true;
    state.unsupportedReason = '';

    state.fallbackTimer = setInterval(() => {
      analyser.getFloatTimeDomainData(buffer);
      let sum = 0;
      let peak = 0;
      for (let i = 0; i < buffer.length; i += 1) {
        const sample = buffer[i];
        sum += sample * sample;
        const abs = sample < 0 ? -sample : sample;
        if (abs > peak) peak = abs;
      }
      const rms = Math.sqrt(sum / buffer.length);
      if (rms > 1e-6) {
        const instant = -0.691 + 20 * Math.log10(rms);
        state.fallbackLufs = state.fallbackLufs == null ? instant : state.fallbackLufs * 0.82 + instant * 0.18;
      }
      state.fallbackBlocks += 1;
      if (state.fallbackLufs != null) {
        handleMeter({
          type: 'loudness',
          // 兼容模式消息同样带上当前上下文纪元，切换后旧定时器的迟到结果会被丢弃。
          epoch: state.contextEpoch,
          integrated: state.fallbackLufs,
          shortTerm: state.fallbackLufs,
          recent: state.fallbackLufs,
          blocks: state.fallbackBlocks,
          peak,
          fallback: true,
        });
      }
    }, 100);
    return true;
  }

  async function setupMeter(source, epoch = state.contextEpoch) {
    try {
      await loadWorklet(state.ctx);
      const node = new AudioWorkletNode(state.ctx, 'bvb-loudness', {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        outputChannelCount: [1],
        channelCount: 2,
        channelCountMode: 'explicit',
        channelInterpretation: 'speakers',
      });
      node.port.onmessage = (event) => handleMeter(event.data);
      // 立刻把本次 attach 所属纪元写给 worklet：它发出的每条消息都会带该纪元，
      // 即使 attach 收尾前就有报告，也能被主线程的纪元守卫正确识别。
      try { node.port.postMessage({ type: 'reset', epoch }); } catch {}
      source.connect(node);

      const silent = state.ctx.createGain();
      silent.gain.value = 0;
      node.connect(silent);
      silent.connect(state.ctx.destination);

      state.meter = node;
      state.meterPort = node.port;
      state.silentNode = silent;
      state.unsupportedReason = '';
      return true;
    } catch (error) {
      console.warn(LOG_PREFIX, 'AudioWorklet 不可用，改用兼容模式', error);
      try {
        return setupAnalyserMeter(source);
      } catch (fallbackError) {
        console.warn(LOG_PREFIX, '兼容测量也失败', fallbackError);
        state.unsupportedReason = '无法测量此视频的音频';
        return false;
      }
    }
  }

  // attach 串行队列：首次加载 worklet 可能跨越多个 500 ms tick，
  // 重叠的 tick / play / 手势触发必须排队，避免两个 attach 交叉安装音频图。
  let attachQueue = Promise.resolve();

  function attach(video) {
    if (!video) return Promise.resolve();
    const run = attachQueue.then(() => attachLocked(video));
    // 单次 attach 失败不应打断后续队列。
    attachQueue = run.catch(() => {});
    return run;
  }

  async function attachLocked(video) {
    if (!state.ctx || state.ctx.state !== 'running') {
      state.video = video;
      return;
    }
    if (state.source && state.gain && state.attachedVideo === video) return;

    // 本次 attach 所服务的上下文身份。await（加载 worklet）期间若发生切换，
    // 下面会用这组标记识别“过期 attach”并自我拆除，绝不把旧图的测量/缓存
    // 收尾到新上下文上。
    const epoch = state.contextEpoch;
    const key = state.key;

    state.attaching = true;
    try {
      detachAudio();
      state.video = video;
      state.unsupportedReason = '';
      state.fallbackMode = false;
      state.currentSrc = video.currentSrc;

      let source;
      try {
        source = getSource(video);
      } catch (error) {
        console.warn(LOG_PREFIX, '无法接管视频音频', error);
        state.unsupportedReason = '无法接管此视频的音频';
        state.attachedVideo = video;
        updateUI(true);
        return;
      }

      state.source = source;
      state.gain = state.ctx.createGain();
      state.gain.gain.value = 1;
      state.limiter = createLimiter();

      source.connect(state.gain);
      state.gain.connect(state.limiter);
      state.limiter.connect(state.ctx.destination);
      state.attachedVideo = video;

      // attach 尚未完成（worklet 模块可能还在加载）时立刻把面板切到
      // “测量中 · 正在接入播放器”，避免继续显示上一上下文的“已均衡”。
      updateUI(true);

      const meterOk = await setupMeter(source, epoch);

      // await 期间上下文已切换（连续切 BV、视频转直播、同元素换源或换了视频
      // 元素）：本次 attach 属于旧上下文。拆掉刚建的旧图并放弃收尾；
      // 队列里排在后面的新 attach / 下一次 tick 会按新上下文重新接管。
      if (state.contextEpoch !== epoch || state.key !== key || state.video !== video) {
        detachAudio();
        updateUI(true);
        return;
      }

      if (!meterOk) {
        // 至少让声音按原样播放
        state.unsupportedReason = '无法测量此视频的音频';
        applyGain(0, true);
        updateUI(true);
        return;
      }

      state.lastCacheBlocks = 0;
      // 以当前纪元套用新上下文的历史缓存（直播无 v:/u: 键，返回 null）。
      const cached = primeCacheForContext(epoch);
      if (!state.enabled || !cached) applyGain(0, true);
      resetMeter(true, epoch);
      state.status = 'measuring';
      updateUI(true);
    } finally {
      state.attaching = false;
    }
  }

  // ---------------------------------------------------------------------------
  // 测量结果与增益控制
  // ---------------------------------------------------------------------------

  function handleMeter(message) {
    if (!message || message.type !== 'loudness') return;
    if (!Number.isFinite(message.blocks)) return;

    // 上下文纪元守卫（核心竞态防线）：
    // 切换后旧上下文迟到的 worklet / 兼容模式消息带着旧纪元，必须在此丢弃，
    // 不得更新面板读数、不得触发增益、不得写入缓存。
    const messageEpoch = Number.isInteger(message.epoch) ? message.epoch : state.contextEpoch;
    if (messageEpoch !== state.contextEpoch) {
      state.staleMessagesDropped += 1;
      return;
    }

    state.meterData = message;

    if (message.blocks >= 25 && Number.isFinite(message.integrated)) {
      state.lastStableLufs = message.integrated;
    }

    maybeAdapt(message);
    if (message.blocks >= 60 && message.blocks - state.lastCacheBlocks >= 60) {
      if (Number.isFinite(message.integrated) && message.peak > 1e-4) {
        state.lastCacheBlocks = message.blocks;
        flushCacheSoon(volumeCompensatedLufs(message.integrated));
      }
    }
    updateUI();
  }

  function maybeAdapt(message) {
    if (!state.enabled || !state.gain) return;
    if (state.volumeChanging) return;
    const now = performance.now();
    if (now < state.forceNeutralUntil) return;
    if (now - state.lastAdaptAt < 400) return;

    let reference = null;
    if (message.blocks >= 60 && Number.isFinite(message.integrated)) {
      reference = message.integrated;
    } else if (message.blocks >= 25) {
      reference = Number.isFinite(message.recent)
        ? message.recent
        : (Number.isFinite(message.shortTerm) ? message.shortTerm : null);
    }
    if (reference == null || !Number.isFinite(reference)) return;
    if (message.peak <= 1e-5) return;

    reference = volumeCompensatedLufs(reference);
    if (!Number.isFinite(reference)) return;

    if (state.usingCache && message.blocks < 60) return;

    const desired = gainFor(reference);
    if (Math.abs(desired - state.appliedDb) < 1.0) return;

    state.usingCache = '';
    state.lastAdaptAt = now;
    applyGain(desired, false);
  }

  function applyGain(db, immediate) {
    if (!state.gain || !state.ctx) return;
    const clamped = Math.max(MIN_GAIN_DB, Math.min(MAX_GAIN_DB, db));
    const linear = Math.pow(10, clamped / 20);
    const now = state.ctx.currentTime;
    const param = state.gain.gain;

    try {
      if (immediate) {
        param.cancelScheduledValues(now);
        param.setValueAtTime(linear, now);
      } else if (typeof param.cancelAndHoldAtTime === 'function') {
        param.cancelAndHoldAtTime(now);
        param.setTargetAtTime(linear, now, 0.22);
      } else {
        param.cancelScheduledValues(now);
        param.setTargetAtTime(linear, now, 0.22);
      }
    } catch {
      param.value = linear;
    }
    state.appliedDb = clamped;
  }

  function reapplyBestGain() {
    if (!state.enabled) {
      applyGain(0, false);
      return;
    }
    if (state.meterData && Number.isFinite(state.meterData.integrated) && state.meterData.blocks >= 25) {
      applyGain(gainFor(volumeCompensatedLufs(state.meterData.integrated)), false);
      return;
    }
    if (state.cachedLufs != null) {
      applyGain(gainFor(state.cachedLufs), false);
    }
  }

  function resetMeter(sendToWorklet, epoch = state.contextEpoch) {
    state.meterData = null;
    state.lastStableLufs = null;
    state.lastCacheBlocks = 0;
    if (state.fallbackTimer) {
      state.fallbackBlocks = 0;
      state.fallbackLufs = null;
    }
    if (sendToWorklet && state.meterPort) {
      try { state.meterPort.postMessage({ type: 'reset', epoch }); } catch {}
    }
  }

  // ---------------------------------------------------------------------------
  // 导航与生命周期
  // ---------------------------------------------------------------------------

  /**
   * 上下文失效的唯一入口。URL key 变化（连续切 BV、视频转直播）与同一 video
   * 元素换源都必须经过这里：
   *   1. 纪元 +1 —— 旧上下文迟到的 worklet 消息 / 缓存结果由此被识别并丢弃；
   *   2. 立即清空 meterData、lastStableLufs、lastCacheBlocks、usingCache 及
   *      cachedLufs / 兼容测量状态，面板读数回到 "--"；
   *   3. 旧增益立刻回到中性 0 dB，不得继续保留上一个视频的校正；
   *   4. 给仍存活的 meter 发 reset（携带新纪元），worklet 清空测量历史并换标。
   * 返回新的纪元值，供随后的缓存套用 / attach 做身份核对。
   */
  function invalidateContext(info, reason) {
    state.contextEpoch += 1;
    const epoch = state.contextEpoch;
    state.contextInfo = info;
    state.key = info.key;
    state.switchReason = reason || 'key';

    // 立即清空全部旧测量与旧缓存套用状态（验收要求的四项 + 关联状态）。
    state.meterData = null;
    state.lastStableLufs = null;
    state.lastCacheBlocks = 0;
    state.usingCache = '';
    state.cachedLufs = null;
    state.lastCacheWriteAt = 0;
    state.fallbackBlocks = 0;
    state.fallbackLufs = null;
    state.volumeChanging = false;
    if (state.volumeTimer) {
      clearTimeout(state.volumeTimer);
      state.volumeTimer = null;
    }

    // 旧增益先失效：音频图还在就立刻拉回 0 dB；图已拆则只重置账面值。
    if (state.gain && state.ctx) {
      applyGain(0, true);
    } else {
      state.appliedDb = 0;
    }

    // 复位仍存活的 meter，并把它的消息纪元切到新上下文。
    resetMeter(true, epoch);

    resetAutoMinimize();
    applyPanelState();
    updateUI(true);
    return epoch;
  }

  /**
   * 按当前上下文的键套用历史缓存。
   *   - 直播（info.live，key 为 l: 形式）没有 v:/u: 键，永远不读缓存；
   *   - 视频上下文按 v:<BV> 优先、u:<mid> 兜底；
   *   - 用纪元 + key 双重核对，调用期间若再次切换，结果一律作废。
   */
  function primeCacheForContext(epoch = state.contextEpoch) {
    const info = state.contextInfo;
    if (!info || info.live) {
      state.usingCache = '';
      state.cachedLufs = null;
      return null;
    }
    if (epoch !== state.contextEpoch || state.key !== info.key) return null;

    const cached = lookupCache(info);
    if (!cached) {
      state.usingCache = '';
      state.cachedLufs = null;
      return null;
    }
    state.cachedLufs = cached.lufs;
    state.usingCache = cached.key.startsWith('u:') ? 'up' : 'video';
    if (state.enabled && state.gain) applyGain(gainFor(cached.lufs), true);
    return cached;
  }

  async function onNewContext(info) {
    const epoch = invalidateContext(info, 'key');
    // 先记录新上下文的历史缓存标记（直播会清空）；音频图已存在时立即套用增益，
    // 图尚未建立时由 attach 收尾用同一纪元再套用一次。
    primeCacheForContext(epoch);
    updateUI(true);
  }

  /**
   * 同一 <video> 元素 currentSrc 变化（换源 / 切集 / 清晰度切换）：
   * 与 key 变化完全相同的失效流程，并确保音频链路按新源重新就绪。
   */
  function handleVideoSourceChanged(video, nextSrc) {
    const info = readContext();
    // invalidateContext 已写入 state.contextInfo / state.key 并完成清空与纪元 +1。
    const epoch = invalidateContext(info, 'src');
    state.currentSrc = nextSrc;
    primeCacheForContext(epoch);
    // 图已绑定同一元素时 attach 会直接复用；若旧 attach 正在飞，
    // 队列会在其过期自拆后为新源重新建立链路。
    if (state.ctx && state.ctx.state === 'running') attach(video);
    updateUI(true);
  }

  async function tick() {
    ensurePanel();
    bindFrameGestures();
    const fullscreen = detectFullscreen();
    if (fullscreen !== state.isFullscreen) handleFullscreenChange(fullscreen);

    const info = readContext();
    if (info.key !== state.key) {
      await onNewContext(info);
    } else if (info.mid || info.upName) {
      state.contextInfo = info;
    }

    const video = findMainVideo();
    if (!video) {
      if (state.video) {
        // 不主动拆掉音频图：findMainVideo 可能只是播放器重排时短暂找不到。
        // 拆除 MediaElementSource 会让正在播放的视频直接静音。
        state.video = null;
        state.currentSrc = '';
        resetMeter(false);
        updateUI(true);
      }
      updateUI();
      return;
    }

    bindVideo(video);
    if (video !== state.video) {
      state.video = video;
      state.currentSrc = video.currentSrc || '';
      resetAutoMinimize();
      applyPanelState();
    }

    // 同一元素换源的兜底检测：bindVideo 的事件监听通常会先处理，
    // 这里再按 currentSrc 基线核对一次，覆盖事件遗漏 / 时序竞争。
    const currentSrc = video.currentSrc || '';
    if (currentSrc && state.currentSrc && currentSrc !== state.currentSrc) {
      handleVideoSourceChanged(video, currentSrc);
    }

    if (state.ctx && state.ctx.state === 'running' && state.attachedVideo !== video) {
      await attach(video);
    }
    updateUI();
  }

  async function onGesture() {
    if (state.gestureBusy) return;
    state.gestureBusy = true;
    try {
      const ok = await ensureContext();
      if (ok) {
        if (state.video && state.attachedVideo !== state.video) {
          await attach(state.video).catch((error) => {
            console.warn(LOG_PREFIX, '接入播放器失败', error);
          });
        }
      }
      updateUI(true);
    } finally {
      state.gestureBusy = false;
    }
  }

  function installGestureHandlers() {
    document.addEventListener('pointerdown', onGesture, true);
    document.addEventListener('keydown', onGesture, true);
    document.addEventListener('touchstart', onGesture, true);
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden && state.ctx && state.ctx.state === 'suspended') {
        state.ctx.resume().catch(() => {});
      }
    });
    document.addEventListener('fullscreenchange', () => handleFullscreenChange());
    document.addEventListener('webkitfullscreenchange', () => handleFullscreenChange());
    window.addEventListener('resize', () => {
      if (state.resizeTimer) clearTimeout(state.resizeTimer);
      state.resizeTimer = setTimeout(() => {
        state.resizeTimer = null;
        if (state.isFullscreen && state.dockSide) {
          setDockHidden(state.dockHidden);
        } else {
          clampPanelPosition();
        }
      }, 120);
    });
    window.addEventListener('pagehide', () => {
      if (state.saveTimer) {
        clearTimeout(state.saveTimer);
        state.saveTimer = null;
      }
      saveSettings().catch(() => {});
      if (state.meterData && Number.isFinite(state.meterData.integrated)) {
        writeCache(volumeCompensatedLufs(state.meterData.integrated)).catch(() => {});
      }
    });
  }

  async function boot() {
    ensurePanel();
    await loadSettings();
    applyPanelState();
    installGestureHandlers();
    updateUI(true);
    state.tickTimer = setInterval(() => {
      tick().catch((error) => console.warn(LOG_PREFIX, 'tick 失败', error));
    }, 500);
    tick().catch(() => {});
  }

  if (IS_TEST) {
    window.__bvbDebug = () => ({
      ctxState: state.ctx ? state.ctx.state : null,
      video: state.video ? state.video.currentSrc : null,
      source: Boolean(state.source),
      appliedDb: state.appliedDb,
      targetLufs: state.targetLufs,
      enabled: state.enabled,
      meterData: state.meterData,
      usingCache: state.usingCache,
      cachedLufs: state.cachedLufs,
      statusText: state.els ? state.els.status.textContent : '',
      lufsText: state.els ? state.els.lufsValue.textContent : '',
      gainText: state.els ? state.els.gain.textContent : '',
      footText: state.els ? state.els.foot.textContent : '',
      workletMode: state.workletMode,
      fallbackMode: state.fallbackMode,
      extApi: extApi ? extApi.name : 'page',
      unsupportedReason: state.unsupportedReason,
      live: Boolean(state.contextInfo && state.contextInfo.live),
      key: state.key,
      epoch: state.contextEpoch,
      switchReason: state.switchReason,
      currentSrcBaseline: state.currentSrc,
      lastStableLufs: state.lastStableLufs,
      staleMessagesDropped: state.staleMessagesDropped,
      attaching: state.attaching,
      lastCacheBlocks: state.lastCacheBlocks,
      cacheKeys: Object.keys(state.cache),
      cache: state.cache,
      panel: state.els
        ? {
          collapsed: state.panel.dataset.collapsed,
          fullscreen: state.panel.dataset.fullscreen,
          docked: state.panel.dataset.docked || '',
          dockHidden: state.panel.dataset.dockHidden || '',
          opacity: state.panel.style.opacity,
          left: state.panel.style.left,
          top: state.panel.style.top,
          miniDisplay: getComputedStyle(state.els.mini).display,
          targetMode: state.targetMode,
          targetLufs: state.targetLufs,
          autoMinimized: state.autoMinimized,
          autoMinimizeDone: state.autoMinimizeDone,
        }
        : null,
    });
    window.__bvbForceAttach = () => {
      if (state.video) return attach(state.video);
      return null;
    };
    // 测试专用：立即跑一次 tick（不必等 500 ms 轮询），驱动 readContext/切换链路。
    window.__bvbTick = () => tick();
    // 测试专用：直接注入一条“到达主线程的 meter 消息”，走与真实 worklet
    // port.onmessage 完全相同的 handleMeter 纪元守卫，用于构造旧上下文迟到消息。
    window.__bvbInjectMeter = (message) => handleMeter(message);
    // 测试专用：模拟一次异步缓存查询返回后套用（可传旧纪元，验证过期结果被丢弃）。
    window.__bvbPrimeCache = (epoch) => primeCacheForContext(epoch);
    // 测试专用：模拟用户手势，启动 AudioContext 并接入当前 video。
    window.__bvbGesture = () => onGesture();
    // 测试专用：停止轮询定时器，避免 Node vm 测试进程挂住。
    window.__bvbStop = () => {
      if (state.tickTimer) {
        clearInterval(state.tickTimer);
        state.tickTimer = null;
      }
    };
  }

  boot().catch((error) => console.warn(LOG_PREFIX, '启动失败', error));
})();
