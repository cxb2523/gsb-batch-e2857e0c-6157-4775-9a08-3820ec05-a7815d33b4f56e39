/**
 * 上下文切换链路的确定性竞态测试（不依赖真实 B 站网络 / 浏览器）。
 *
 * 通过 test/helpers/content-harness.mjs 在 vm 里加载真实的 src/content.js
 * （IS_TEST 模式），用 mock DOM / Web Audio 驱动：
 *   - 连续两个 BV 号切换：读数、增益、缓存只反映新视频；
 *   - 旧上下文迟到的 worklet 消息 / 旧缓存查询结果被纪元守卫丢弃；
 *   - 视频 → 直播：不套用 l: 房间缓存，直播测量不写入 loudnessCache；
 *   - 同一 video 元素 currentSrc 变化走同一失效流程（事件 + tick 兜底）；
 *   - attach 未完成时面板显示“测量中”而不是“已均衡”；
 *   - attach 飞行中发生切换时，旧 attach 过期自拆，不污染新上下文。
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import { createHarness, flushMicrotasks } from './helpers/content-harness.mjs';

const TARGET_LUFS = -16; // 与 content.js 默认目标一致

function gainFor(lufs) {
  return Math.max(-24, Math.min(15, TARGET_LUFS - lufs));
}

function meterMessage(epoch, overrides = {}) {
  return {
    type: 'loudness',
    epoch,
    momentary: -20,
    shortTerm: -20,
    recent: -20,
    integrated: -20,
    blocks: 60,
    peak: 0.2,
    ...overrides,
  };
}

async function settleVideo(h, epoch, { integrated = -20, blocks = 60, peak = 0.2, waitAdapt = true } = {}) {
  // maybeAdapt 有 400 ms 节流；等待其过期，确保这条消息能驱动增益。
  if (waitAdapt) await h.sleep(450);
  h.emitPortMessage(meterMessage(epoch, { integrated, shortTerm: integrated, recent: integrated, blocks, peak }));
  await h.flushStorage();
  await flushMicrotasks(3);
}

test('连续切换两个 BV：立即清空旧读数，新读数/增益/缓存只反映新视频，旧纪元消息被丢弃', async () => {
  const seedCache = {
    'v:BV1AAA001': { lufs: -26, ts: Date.now(), title: 'BV1', up: 'UP1' },
    'v:BV2BBB002': { lufs: -14, ts: Date.now(), title: 'BV2', up: 'UP2' },
  };
  const h = createHarness({ seedCache });
  const video = h.makeVideo({ currentSrc: 'http://127.0.0.1/v/bv1.webm' });
  h.setVideos([video]);
  await h.ready();

  // ---- 进入 BV1：缓存先套用 +10 dB（-26 → 目标 -16）----
  h.setLocation({ pathname: '/video/BV1AAA001', search: '' });
  await h.tick();
  let d = h.debug();
  assert.equal(d.key, 'v:BV1AAA001');
  const epochBV1 = d.epoch;
  assert.ok(epochBV1 >= 2, `初始 p: 上下文应占掉纪元 1，实际 ${epochBV1}`);
  assert.equal(d.lufsText, '--');
  assert.equal(d.meterData, null);
  assert.equal(d.lastStableLufs, null);
  assert.equal(d.lastCacheBlocks, 0);
  assert.equal(d.usingCache, 'video');
  assert.equal(d.cachedLufs, -26);

  await h.gesture();
  d = h.debug();
  assert.equal(d.ctxState, 'running');
  assert.equal(d.source, true);
  assert.equal(d.appliedDb, gainFor(-26), 'BV1 缓存增益应立即生效');
  assert.equal(h.lastPortReset().epoch, epochBV1, 'worklet reset 必须携带当前纪元');

  // BV1 实测 -20 LUFS 稳定后，增益收敛到 +4，并把测量写回 v:BV1 缓存。
  await settleVideo(h, epochBV1, { integrated: -20 });
  d = h.debug();
  assert.equal(d.meterData.integrated, -20);
  assert.equal(d.lufsText, '-20.0');
  assert.match(d.statusText, /已均衡/);
  assert.equal(d.appliedDb, gainFor(-20));
  assert.equal(h.storageCache()['v:BV1AAA001'].lufs, -20);

  // ---- 连续切到 BV2（同一 video 元素，URL key 变化）----
  h.setLocation({ pathname: '/video/BV2BBB002' });
  await h.tick();
  d = h.debug();
  const epochBV2 = d.epoch;
  assert.ok(epochBV2 > epochBV1, 'key 变化必须推进纪元');
  assert.equal(d.key, 'v:BV2BBB002');

  // 验收要求 1：四项状态立即清空，面板读数回到 "--"，状态是测量中而非已均衡。
  assert.equal(d.meterData, null);
  assert.equal(d.lastStableLufs, null);
  assert.equal(d.lastCacheBlocks, 0);
  assert.equal(d.usingCache, 'video', '随后应套用的是新 BV2 自己的缓存');
  assert.equal(d.cachedLufs, -14);
  assert.equal(d.lufsText, '--');
  assert.match(d.statusText, /测量中/);
  assert.doesNotMatch(d.statusText, /已均衡/);
  // 旧增益已先失效，再按 BV2 历史值 -14 套用 → -2 dB。
  assert.equal(d.appliedDb, gainFor(-14));
  assert.equal(d.gainText, '−2.0 dB');
  assert.equal(h.lastPortReset().epoch, epochBV2, '切换后 reset 必须换标到新纪元');

  // ---- 构造旧上下文迟到消息（两种投递路径），值刻意具有强误导性 ----
  h.emitPortMessage(meterMessage(epochBV1, { blocks: 120, integrated: -30, peak: 0.5 }));
  h.injectMeter(meterMessage(epochBV1, { blocks: 130, integrated: -8, peak: 0.9 }));
  d = h.debug();
  assert.equal(d.staleMessagesDropped, 2, '两条旧纪元消息都应被丢弃');
  assert.equal(d.meterData, null, '旧消息不得重新填充 meterData');
  assert.equal(d.appliedDb, gainFor(-14), '新上下文增益不得被旧消息改写');
  assert.equal(d.lufsText, '--');

  // 旧缓存查询结果（旧纪元回调）同样不得改变新上下文增益。
  const primed = h.primeCache(epochBV1);
  assert.equal(primed, null);
  d = h.debug();
  assert.equal(d.appliedDb, gainFor(-14));
  assert.equal(d.usingCache, 'video');
  assert.equal(d.cachedLufs, -14);

  // ---- 新上下文自己的测量到达：读数 / 增益 / 缓存全部只反映 BV2 ----
  await settleVideo(h, epochBV2, { integrated: -12 });
  d = h.debug();
  assert.equal(d.meterData.integrated, -12);
  assert.equal(d.lufsText, '-12.0');
  assert.match(d.statusText, /已均衡/);
  assert.equal(d.appliedDb, gainFor(-12));

  const persisted = h.storageCache();
  assert.equal(persisted['v:BV2BBB002'].lufs, -12, '新测量写入新 BV 键');
  assert.equal(
    persisted['v:BV1AAA001'].lufs,
    -20,
    '被丢弃的旧消息（-30/-8）不得把 BV1 缓存改写成旧测量'
  );
  assert.equal(persisted['v:BV2BBB002'].ts > seedCache['v:BV2BBB002'].ts, true);

  h.cleanup();
});

test('视频切到直播：不套用 l: 房间缓存，直播测量不写入 loudnessCache', async () => {
  const seedCache = {
    'v:BV9LIVEFROM': { lufs: -22, ts: Date.now(), title: '视频' },
    'l:777888': { lufs: -18, ts: Date.now(), title: '直播间缓存诱饵' },
  };
  const h = createHarness({ seedCache });
  const video = h.makeVideo({ currentSrc: 'http://127.0.0.1/v/bv9.webm' });
  h.setVideos([video]);
  await h.ready();

  h.setLocation({ pathname: '/video/BV9LIVEFROM' });
  await h.tick();
  await h.gesture();
  let d = h.debug();
  const epochVideo = d.epoch;
  assert.equal(d.appliedDb, gainFor(-22));

  await settleVideo(h, epochVideo, { integrated: -22 });
  assert.equal(h.storageCache()['v:BV9LIVEFROM'].lufs, -22);

  // ---- 同页从视频切到直播房间 ----
  h.setLocation({ hostname: '127.0.0.1', pathname: '/live/777888', search: '' });
  await h.tick();
  d = h.debug();
  const epochLive = d.epoch;
  assert.ok(epochLive > epochVideo);
  assert.equal(d.live, true);
  assert.equal(d.key, 'l:777888');
  assert.equal(d.switchReason, 'key');

  // state.cache 里虽然加载了 l: 诱饵条目，但直播上下文绝不读取它。
  assert.ok(d.cacheKeys.includes('l:777888'), '夹具预置的 l: 条目应已加载进内存缓存');
  assert.equal(d.usingCache, '');
  assert.equal(d.cachedLufs, null);
  assert.equal(d.appliedDb, 0, '旧视频增益先归零，且不得套用 l: 缓存的 +2 dB');
  assert.equal(d.lufsText, '--');
  assert.match(d.statusText, /测量中/);
  assert.match(d.footText, /不缓存房间响度/);

  // 直播自己的测量稳定后会驱动增益，但缓存写入必须被 live 守卫拦下。
  await settleVideo(h, epochLive, { integrated: -10 });
  d = h.debug();
  assert.equal(d.meterData.integrated, -10);
  assert.equal(d.appliedDb, gainFor(-10), '直播仍持续校准增益');
  assert.match(d.statusText, /已均衡/);

  const persisted = h.storageCache();
  assert.equal(persisted['l:777888'].lufs, -18, '直播测量不得覆盖 / 写入房间缓存');
  assert.equal(persisted['v:BV9LIVEFROM'].lufs, -22, '视频缓存保持不变');
  assert.deepEqual(Object.keys(persisted).sort(), ['l:777888', 'v:BV9LIVEFROM'].sort());

  // 旧视频纪元的迟到消息在直播上下文同样被丢弃。
  h.emitPortMessage(meterMessage(epochVideo, { blocks: 200, integrated: -33 }));
  d = h.debug();
  assert.equal(d.staleMessagesDropped, 1);
  assert.equal(d.meterData.integrated, -10, '直播面板仍只显示直播测量');
  h.cleanup();
});

test('同一 video 元素换源（srcchange 事件）走同样的失效流程', async () => {
  const h = createHarness({ seedCache: { 'v:BVSRC01': { lufs: -20, ts: Date.now() } } });
  const video = h.makeVideo({ currentSrc: 'http://127.0.0.1/v/src1.webm' });
  h.setVideos([video]);
  await h.ready();

  h.setLocation({ pathname: '/video/BVSRC01' });
  await h.tick();
  await h.gesture();
  let d = h.debug();
  const epochBefore = d.epoch;
  assert.equal(d.source, true);

  // 模拟播放器在同一元素上换源并触发 srcchange。
  video.currentSrc = 'http://127.0.0.1/v/src2.webm';
  video.src = video.currentSrc;
  video.dispatch('srcchange');
  await flushMicrotasks(3);

  d = h.debug();
  const epochAfter = d.epoch;
  assert.ok(epochAfter > epochBefore, '换源必须推进纪元');
  assert.equal(d.switchReason, 'src');
  assert.equal(d.currentSrcBaseline, 'http://127.0.0.1/v/src2.webm');
  assert.equal(d.meterData, null);
  assert.equal(d.lastStableLufs, null);
  assert.equal(d.lastCacheBlocks, 0);
  assert.equal(d.lufsText, '--');
  assert.match(d.statusText, /测量中/);
  assert.doesNotMatch(d.statusText, /已均衡/);
  // URL key 未变，新源仍可套用同一 BV 的历史值。
  assert.equal(d.usingCache, 'video');
  assert.equal(d.appliedDb, gainFor(-20));
  assert.equal(h.lastPortReset().epoch, epochAfter);

  // 换源前的旧纪元消息迟到 → 丢弃；新纪元消息 → 接受。
  h.emitPortMessage(meterMessage(epochBefore, { blocks: 90, integrated: -28 }));
  d = h.debug();
  assert.equal(d.staleMessagesDropped, 1);
  assert.equal(d.meterData, null);

  h.emitPortMessage(meterMessage(epochAfter, { blocks: 30, integrated: -18, recent: -18 }));
  d = h.debug();
  assert.equal(d.meterData.epoch, epochAfter);
  assert.equal(d.meterData.integrated, -18);
  h.cleanup();
});

test('tick 的 currentSrc 基线兜底也能检测同元素换源', async () => {
  const h = createHarness();
  const video = h.makeVideo({ currentSrc: 'http://127.0.0.1/v/backstop1.webm' });
  h.setVideos([video]);
  await h.ready();

  h.setLocation({ pathname: '/video/BVBACK01' });
  await h.tick();
  await h.gesture();
  const epochBefore = h.debug().epoch;

  // 不派发任何事件，只改 currentSrc，靠下一次 tick 的基线比对发现。
  video.currentSrc = 'http://127.0.0.1/v/backstop2.webm';
  await h.tick();

  const d = h.debug();
  assert.ok(d.epoch > epochBefore);
  assert.equal(d.switchReason, 'src');
  assert.equal(d.currentSrcBaseline, 'http://127.0.0.1/v/backstop2.webm');
  assert.equal(d.lufsText, '--');
  h.cleanup();
});

test('attach 尚未完成时面板显示测量中，而不是已均衡', async () => {
  const h = createHarness({ deferWorklet: true });
  const video = h.makeVideo();
  h.setVideos([video]);
  await h.ready();

  h.setLocation({ pathname: '/video/BVATTACH01' });
  await h.tick();

  const gesturePromise = h.gesture();
  await h.sleep(30); // 让 attach 走到 await worklet.addModule（挂起）

  let d = h.debug();
  assert.equal(d.attaching, true, 'attach 进行中应置位 attaching');
  assert.ok(h.env.workletGate, 'worklet 加载应处于挂起状态');
  assert.match(d.statusText, /测量中/);
  assert.doesNotMatch(d.statusText, /已均衡/);
  assert.equal(d.lufsText, '--');

  h.resolveWorklet();
  await gesturePromise;
  d = h.debug();
  assert.equal(d.attaching, false);
  assert.equal(d.source, true);
  // 图刚建好、还没有任何测量块：仍然是测量中。
  assert.match(d.statusText, /测量中/);
  assert.doesNotMatch(d.statusText, /已均衡/);

  // 测量块足够后才进入已均衡。
  const epoch = d.epoch;
  await settleVideo(h, epoch, { integrated: -16, waitAdapt: false });
  d = h.debug();
  assert.match(d.statusText, /已均衡/);
  h.cleanup();
});

test('attach 飞行中切换上下文：旧 attach 过期自拆，新上下文重新接管且不被污染', async () => {
  const seedCache = { 'v:BVNEWRACE': { lufs: -18, ts: Date.now() } };
  const h = createHarness({ deferWorklet: true, seedCache });
  const video = h.makeVideo({ currentSrc: 'http://127.0.0.1/v/old-attach.webm' });
  h.setVideos([video]);
  await h.ready();

  h.setLocation({ pathname: '/video/BVOLDRACE' });
  await h.tick();
  const epochOld = h.debug().epoch;

  const gesturePromise = h.gesture();
  await h.sleep(30); // 旧 attach 已建图并停在 worklet 加载

  // 旧 attach 尚未收尾时切到新 BV。
  h.setLocation({ pathname: '/video/BVNEWRACE' });
  await h.tick();
  const dAfterSwitch = h.debug();
  const epochNew = dAfterSwitch.epoch;
  assert.ok(epochNew > epochOld);
  // 切换时旧 attach 已建好 gain，新上下文缓存被记录/施加到该临时图上。
  assert.equal(dAfterSwitch.key, 'v:BVNEWRACE');

  // 放行 worklet：旧 attach 收尾时必须发现纪元不符并自我拆除。
  h.resolveWorklet();
  await gesturePromise;
  let d = h.debug();
  assert.equal(d.attaching, false);
  assert.equal(d.source, false, '过期 attach 的图应被拆除');
  assert.equal(d.meterData, null);
  assert.equal(h.env.workletNodes.length, 1, '旧 worklet 节点已创建但应被断开/摘 handler');
  assert.equal(h.env.workletNodes[0].port.onmessage, null, '旧 port 的消息 handler 必须被摘除');

  // 下一次 tick（真实环境里 500 ms 轮询会做）为当前视频重新 attach。
  await h.tick();
  d = h.debug();
  assert.equal(d.source, true);
  assert.equal(d.epoch, epochNew, '重新 attach 不应再次推进上下文纪元');
  assert.equal(d.appliedDb, gainFor(-18), '新图应套用新上下文缓存 +2 dB');
  assert.equal(h.lastPortReset().epoch, epochNew);

  // 新链路测量正常；旧节点即使有残余也无 handler。
  await settleVideo(h, epochNew, { integrated: -15 });
  d = h.debug();
  assert.equal(d.meterData.integrated, -15);
  assert.match(d.statusText, /已均衡/);
  assert.equal(h.storageCache()['v:BVNEWRACE'].lufs, -15);
  h.cleanup();
});
