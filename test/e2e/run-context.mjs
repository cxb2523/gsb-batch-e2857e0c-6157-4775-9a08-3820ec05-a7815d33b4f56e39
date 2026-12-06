/**
 * 上下文切换专项 E2E（本地样例，不依赖真实 B 站网络）。
 *
 * 启动本地 HTTP 服务 + 本机 Chromium（Edge/Chrome），打开
 * test/e2e/context-harness.html，通过 CDP 驱动页面里的场景 API：
 *
 *   1. 预置 v:BV1 / v:BV2 / l: 缓存；
 *   2. pushState 到 /video/BV1…，播放本地安静 WAV，等真实 worklet 测量稳定；
 *   3. 连续切到 /video/BV2…（换本地响亮 WAV）：断言切换瞬间读数 "--"、
 *      状态“测量中”、增益先按 BV2 历史值套用；稳定后读数/增益只反映 BV2；
 *   4. 注入带旧纪元的迟到消息，断言被纪元守卫丢弃、新增益不被改写；
 *   5. 切到 /live/…：断言不套用 l: 缓存、直播测量不写 loudnessCache；
 *   6. 真实 worklet 消息携带的 epoch 与当前上下文纪元一致。
 *
 * 运行：npm run test:e2e:context
 * 可选环境：BVB_CONTEXT_PORT / BVB_CONTEXT_DEBUG_PORT / EDGE_PATH / CHROME_PATH
 */

import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, rmSync, statSync } from 'node:fs';
import { extname, join, normalize, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import net from 'node:net';
import { writeContextTones } from './make-tones.mjs';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const ROOT = resolve(HERE, '..', '..');
const HARNESS_URL_PATH = '/test/e2e/context-harness.html';
const TMP_DIR = join(HERE, '.context-tmp');
const PROFILE_DIR = join(HERE, '.context-profile');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.webm': 'video/webm',
  '.wav': 'audio/wav',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
};

function pickFreePort() {
  return new Promise((resolvePromise, reject) => {
    const server = net.createServer();
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      server.close(() => resolvePromise(port));
    });
    server.on('error', reject);
  });
}

function findBrowser() {
  const candidates = [
    process.env.EDGE_PATH,
    process.env.CHROME_PATH,
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/microsoft-edge',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
  ].filter(Boolean);
  return candidates.find((candidate) => existsSync(candidate)) || null;
}

function startServer(port) {
  const server = createServer((req, res) => {
    try {
      const urlPath = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
      const relative = urlPath === '/' ? HARNESS_URL_PATH : urlPath;
      const file = normalize(join(ROOT, relative));
      if (!file.startsWith(ROOT)) {
        res.writeHead(403);
        res.end('forbidden');
        return;
      }
      const stat = statSync(file);
      const type = MIME[extname(file)] || 'application/octet-stream';
      const range = req.headers.range;
      if (range) {
        const match = /bytes=(\d+)-(\d*)/.exec(range);
        if (match) {
          const start = Number(match[1]);
          const end = match[2] ? Number(match[2]) : stat.size - 1;
          res.writeHead(206, {
            'Content-Type': type,
            'Content-Range': `bytes ${start}-${end}/${stat.size}`,
            'Accept-Ranges': 'bytes',
            'Content-Length': end - start + 1,
          });
          res.end(readFileSync(file).subarray(start, end + 1));
          return;
        }
      }
      res.writeHead(200, {
        'Content-Type': type,
        'Content-Length': stat.size,
        'Accept-Ranges': 'bytes',
      });
      res.end(readFileSync(file));
    } catch {
      res.writeHead(404);
      res.end('not found');
    }
  });
  return new Promise((resolvePromise, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolvePromise(server));
  });
}

async function waitForJson(url, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url);
      if (response.ok) return await response.json();
    } catch (error) {
      lastError = error;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw lastError || new Error(`timeout waiting for ${url}`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function killTree(child) {
  try {
    if (process.platform === 'win32') {
      spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }).unref();
    } else {
      child.kill('SIGKILL');
    }
  } catch {
    try { child.kill(); } catch {}
  }
}

async function run() {
  const browserPath = findBrowser();
  if (!browserPath) {
    console.error('找不到 Chromium 浏览器；请设置 EDGE_PATH / CHROME_PATH。');
    process.exit(2);
  }

  const port = Number(process.env.BVB_CONTEXT_PORT || await pickFreePort());
  const debugPort = Number(process.env.BVB_CONTEXT_DEBUG_PORT || await pickFreePort());

  rmSync(TMP_DIR, { recursive: true, force: true });
  rmSync(PROFILE_DIR, { recursive: true, force: true });
  const tones = writeContextTones(TMP_DIR);
  console.log('已生成本地测试音：', tones.quiet, tones.loud);

  const server = await startServer(port);
  const url = `http://127.0.0.1:${port}${HARNESS_URL_PATH}`;
  console.log('本地服务：', url);

  const browser = spawn(browserPath, [
    '--headless=new',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-crash-reporter',
    '--autoplay-policy=no-user-gesture-required',
    `--remote-debugging-port=${debugPort}`,
    `--user-data-dir=${PROFILE_DIR}`,
    '--window-size=1000,700',
    url,
  ], { stdio: ['ignore', 'pipe', 'pipe'] });

  let stderr = '';
  browser.stderr.on('data', (chunk) => { stderr += chunk.toString(); });

  const cleanup = async () => {
    killTree(browser);
    await sleep(800);
    try { server.close(); } catch {}
    if (!process.env.BVB_KEEP_ARTIFACTS) {
      rmSync(PROFILE_DIR, { recursive: true, force: true });
      rmSync(TMP_DIR, { recursive: true, force: true });
    }
  };

  const failures = [];
  const pageLogs = [];
  const check = (condition, message) => {
    if (condition) {
      console.log('  ✅', message);
    } else {
      console.error('  ❌', message);
      failures.push(message);
    }
  };

  let ws;
  try {
    const version = await waitForJson(`http://127.0.0.1:${debugPort}/json/version`, 20000);
    console.log('浏览器：', version.Browser);
    const targets = await waitForJson(`http://127.0.0.1:${debugPort}/json/list`, 10000);
    const page = targets.find((t) => t.type === 'page');
    if (!page) throw new Error('没有找到页面调试目标');

    ws = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((resolvePromise, reject) => {
      ws.addEventListener('open', resolvePromise, { once: true });
      ws.addEventListener('error', reject, { once: true });
    });

    let nextId = 0;
    const pending = new Map();
    ws.addEventListener('message', (event) => {
      const message = JSON.parse(event.data);
      if (message.method === 'Runtime.consoleAPICalled') {
        const args = (message.params.args || []).map((a) => a.value ?? a.description ?? '').join(' ');
        pageLogs.push(`[console.${message.params.type}] ${args}`);
      } else if (message.method === 'Runtime.exceptionThrown') {
        const details = message.params.exceptionDetails;
        pageLogs.push(`[exception] ${details && details.text} ${details && details.exception && details.exception.description || ''}`);
      }
      if (!message.id) return;
      const waiter = pending.get(message.id);
      if (!waiter) return;
      pending.delete(message.id);
      if (message.error) waiter.reject(new Error(message.error.message));
      else waiter.resolve(message.result);
    });
    const send = (method, params = {}) => new Promise((resolvePromise, reject) => {
      const id = ++nextId;
      pending.set(id, { resolve: resolvePromise, reject });
      ws.send(JSON.stringify({ id, method, params }));
    });
    const evaluate = async (expression) => {
      const result = await send('Runtime.evaluate', {
        expression,
        returnByValue: true,
        awaitPromise: true,
      });
      if (result.exceptionDetails) {
        throw new Error(result.exceptionDetails.text || 'evaluate failed');
      }
      return result.result ? result.result.value : undefined;
    };
    const debug = () => evaluate('window.__bvbDebug ? window.__bvbDebug() : null');
    const diag = () => evaluate('window.__bvbDiag ? window.__bvbDiag() : null');
    const waitForDebug = async (predicate, { timeoutMs = 25000, label } = {}) => {
      const deadline = Date.now() + timeoutMs;
      let last = null;
      while (Date.now() < deadline) {
        last = await debug();
        if (last && predicate(last)) return last;
        await sleep(300);
      }
      const pageDiag = await diag().catch(() => null);
      throw new Error(`等待条件超时：${label || 'condition'}；最后状态=${JSON.stringify({
        key: last && last.key, epoch: last && last.epoch, ctx: last && last.ctxState, source: last && last.source,
        attaching: last && last.attaching, status: last && last.statusText,
        meter: last && last.meterData && {
          epoch: last.meterData.epoch, blocks: last.meterData.blocks,
          integrated: last.meterData.integrated, shortTerm: last.meterData.shortTerm,
          recent: last.meterData.recent, peak: last.meterData.peak, fallback: last.meterData.fallback,
        },
        video: pageDiag,
      }, null, 2)}\n页面日志尾部：\n${pageLogs.slice(-25).join('\n')}`);
    };

    await send('Runtime.enable');
    await waitForDebug((d) => d && d.key, { timeoutMs: 15000, label: 'content.js 启动' });
    // 等页面里 800ms 的兜底手势完成首次 attach（默认上下文）。
    await sleep(1500);

    // ---------- 场景 1：BV1 安静视频，真实测量稳定 ----------
    console.log('\n[1/5] 切换到 BV1（安静本地音）…');
    const bv1Early = await evaluate('window.__bvbScenario.goBV1()');
    check(bv1Early && bv1Early.key === 'v:BV1CTX0001', `BV1 上下文 key 正确（实际 ${bv1Early && bv1Early.key}）`);
    check(bv1Early && bv1Early.lufsText === '--', `切换瞬间读数为 "--"（实际 ${bv1Early && bv1Early.lufsText}）`);

    const bv1 = await waitForDebug(
      (d) => d && d.key === 'v:BV1CTX0001' && d.meterData && d.meterData.blocks >= 60 && d.statusText.includes('已均衡'),
      { label: 'BV1 测量稳定（blocks>=60）' },
    );
    const epochBV1 = bv1.epoch;
    const lufsBV1 = Number.parseFloat(bv1.lufsText);
    console.log('  BV1 稳定快照：', JSON.stringify({
      epoch: bv1.epoch, lufs: bv1.lufsText, gain: bv1.gainText, appliedDb: bv1.appliedDb,
      blocks: bv1.meterData.blocks, msgEpoch: bv1.meterData.epoch, usingCache: bv1.usingCache,
    }));
    check(Number.isFinite(lufsBV1) && lufsBV1 < -19, `BV1 安静段读数应明显偏轻（${bv1.lufsText} LUFS）`);
    check(bv1.appliedDb >= 8, `BV1 应获得大幅正增益（实际 ${bv1.appliedDb} dB，缓存目标 +10）`);
    check(bv1.meterData.epoch === bv1.epoch, '真实 worklet 消息携带的纪元与当前上下文一致');

    // ---------- 场景 2：连续切到 BV2 响亮视频 ----------
    console.log('\n[2/5] 连续切换到 BV2（响亮本地音）…');
    const bv2Early = await evaluate('window.__bvbScenario.goBV2()');
    console.log('  BV2 切换瞬间快照：', JSON.stringify({
      key: bv2Early.key, epoch: bv2Early.epoch, lufs: bv2Early.lufsText,
      appliedDb: bv2Early.appliedDb, usingCache: bv2Early.usingCache, cachedLufs: bv2Early.cachedLufs,
      status: bv2Early.statusText, meterData: bv2Early.meterData, lastCacheBlocks: bv2Early.lastCacheBlocks,
    }));
    check(bv2Early.epoch > epochBV1, `BV2 纪元推进（BV1=${epochBV1} → BV2=${bv2Early.epoch}）`);
    check(bv2Early.lufsText === '--', `BV2 切换瞬间面板读数回到 "--"（实际 ${bv2Early.lufsText}）`);
    check(bv2Early.meterData === null, 'BV2 切换瞬间 meterData 已清空');
    check(bv2Early.lastStableLufs === null, 'BV2 切换瞬间 lastStableLufs 已清空');
    check(bv2Early.lastCacheBlocks === 0, 'BV2 切换瞬间 lastCacheBlocks 归零');
    check(bv2Early.usingCache === 'video' && bv2Early.cachedLufs === -14,
      `BV2 套用的是自己的 v: 历史值 -14（using=${bv2Early.usingCache}, cached=${bv2Early.cachedLufs}）`);
    check(Math.abs(bv2Early.appliedDb - (-2)) < 0.01,
      `旧增益失效后按 BV2 缓存套用 -2 dB（实际 ${bv2Early.appliedDb}）`);
    check(bv2Early.statusText.includes('测量中') && !bv2Early.statusText.includes('已均衡'),
      `切换过程状态显示“测量中”而非“已均衡”（实际：${bv2Early.statusText}）`);

    // 等 srcchange / 轮询 tick 把换源后的复位消化掉，再等 BV2 实测稳定。
    const bv2 = await waitForDebug(
      (d) => d && d.key === 'v:BV2CTX0002' && d.meterData && d.meterData.blocks >= 60 && d.statusText.includes('已均衡'),
      { label: 'BV2 测量稳定（blocks>=60）' },
    );
    const lufsBV2 = Number.parseFloat(bv2.lufsText);
    console.log('  BV2 稳定快照：', JSON.stringify({
      epoch: bv2.epoch, lufs: bv2.lufsText, gain: bv2.gainText, appliedDb: bv2.appliedDb,
      blocks: bv2.meterData.blocks, msgEpoch: bv2.meterData.epoch, staleDropped: bv2.staleMessagesDropped,
    }));
    check(Number.isFinite(lufsBV2) && lufsBV2 > -19, `BV2 响亮段读数应明显偏响（${bv2.lufsText} LUFS）`);
    check(lufsBV2 - lufsBV1 > 5, `两个 BV 读数只反映各自音频（BV1=${lufsBV1}, BV2=${lufsBV2}）`);
    check(bv2.appliedDb < 0, `BV2 响亮段应衰减增益（实际 ${bv2.appliedDb} dB）`);
    check(bv2.meterData.epoch === bv2.epoch, 'BV2 真实消息纪元与当前上下文一致');
    const gainBV2 = bv2.appliedDb;
    const lufsBV2Text = bv2.lufsText;

    // ---------- 场景 3：旧上下文迟到消息 ----------
    console.log('\n[3/5] 注入 BV1 旧纪元的迟到消息…');
    const staleSnapshot = await evaluate(`window.__bvbScenario.staleFrom(${epochBV1}, -30)`);
    await sleep(300);
    const afterStale = await debug();
    console.log('  旧消息注入后：', JSON.stringify({
      staleDropped: afterStale.staleMessagesDropped,
      meterIntegrated: afterStale.meterData && afterStale.meterData.integrated,
      appliedDb: afterStale.appliedDb, lufs: afterStale.lufsText,
    }));
    check(afterStale.staleMessagesDropped >= 1, `旧纪元消息被纪元守卫丢弃（计数 ${afterStale.staleMessagesDropped}）`);
    check(afterStale.meterData && Math.abs(afterStale.meterData.integrated - bv2.meterData.integrated) < 1e-9,
      '旧消息不得改写当前 meterData');
    check(Math.abs(afterStale.appliedDb - gainBV2) < 1e-9,
      `新上下文增益未被旧消息改写（保持 ${gainBV2} dB，实际 ${afterStale.appliedDb}）`);
    check(afterStale.lufsText === lufsBV2Text, '面板读数保持 BV2 测量值');
    void staleSnapshot;

    // ---------- 场景 4：视频 → 直播 ----------
    console.log('\n[4/5] 从视频切到直播房间…');
    const liveEarly = await evaluate('window.__bvbScenario.goLive()');
    console.log('  直播切换瞬间快照：', JSON.stringify({
      key: liveEarly.key, live: liveEarly.live, epoch: liveEarly.epoch, lufs: liveEarly.lufsText,
      appliedDb: liveEarly.appliedDb, usingCache: liveEarly.usingCache, cachedLufs: liveEarly.cachedLufs,
      status: liveEarly.statusText, foot: liveEarly.footText,
    }));
    check(liveEarly.live === true && liveEarly.key === 'l:777000777', `直播 key 正确（实际 ${liveEarly.key}, live=${liveEarly.live}）`);
    check(liveEarly.usingCache === '' && liveEarly.cachedLufs === null, '直播不套用任何缓存（含 l: 房间诱饵）');
    check(liveEarly.appliedDb === 0, `切到直播后旧增益先归零（实际 ${liveEarly.appliedDb}）`);
    check(liveEarly.lufsText === '--', `直播切换瞬间读数为 "--"（实际 ${liveEarly.lufsText}）`);
    check(liveEarly.statusText.includes('测量中') && !liveEarly.statusText.includes('已均衡'),
      `直播接入过程显示“测量中”（实际：${liveEarly.statusText}）`);
    check(liveEarly.footText.includes('不缓存房间响度'), `直播脚注说明不缓存（实际：${liveEarly.footText}）`);

    const live = await waitForDebug(
      (d) => d && d.live === true && d.meterData && d.meterData.blocks >= 60 && d.statusText.includes('已均衡'),
      { label: '直播测量稳定（blocks>=60）' },
    );
    console.log('  直播稳定快照：', JSON.stringify({
      epoch: live.epoch, lufs: live.lufsText, appliedDb: live.appliedDb,
      blocks: live.meterData.blocks, msgEpoch: live.meterData.epoch,
    }));
    check(live.meterData.epoch === live.epoch, '直播真实消息纪元与当前上下文一致');
    check(live.appliedDb < 0, `直播仍按实测持续校准增益（实际 ${live.appliedDb} dB）`);

    // 再投一条旧视频纪元消息到直播上下文。
    await evaluate(`window.__bvbScenario.staleFrom(${epochBV1}, -33)`);
    await sleep(200);
    const liveAfterStale = await debug();
    check(liveAfterStale.staleMessagesDropped >= 2, '直播上下文同样丢弃旧视频纪元消息');
    check(liveAfterStale.meterData.integrated === live.meterData.integrated, '直播读数不被旧视频消息改写');

    // ---------- 场景 5：缓存隔离 ----------
    console.log('\n[5/5] 检查 loudnessCache 隔离…');
    await sleep(500); // 等缓存写入 Promise 落盘
    const cache = await evaluate('window.__bvbScenario.cache()');
    console.log('  localStorage loudnessCache：', JSON.stringify(cache, null, 2));
    const cacheKeys = Object.keys(cache || {}).sort();
    check(JSON.stringify(cacheKeys) === JSON.stringify(['l:777000777', 'v:BV1CTX0001', 'v:BV2CTX0002'].sort()),
      `缓存键集合保持三个本地样例键（实际 ${cacheKeys.join(', ')}）`);
    check(cache && cache['l:777000777'] && cache['l:777000777'].lufs === -18,
      '直播房间缓存诱饵保持 -18，直播测量没有写入/覆盖 l: 键');
    const bv2Cached = cache && cache['v:BV2CTX0002'];
    check(bv2Cached && Number.isFinite(bv2Cached.lufs) && bv2Cached.lufs > -19 && bv2Cached.lufs < -9,
      `BV2 新测量写入 v:BV2 键（实际 ${bv2Cached && bv2Cached.lufs}）`);
    const bv1Cached = cache && cache['v:BV1CTX0001'];
    check(bv1Cached && Number.isFinite(bv1Cached.lufs) && bv1Cached.lufs < -19 && bv1Cached.lufs > -32,
      `BV1 测量写入 v:BV1 键且为安静响度（实际 ${bv1Cached && bv1Cached.lufs}）`);

    console.log('\n================ 上下文切换 E2E 结果 ================');
    if (failures.length) {
      console.error(`\nE2E 失败 ${failures.length} 项：`);
      for (const failure of failures) console.error(' - ' + failure);
      if (stderr.trim()) console.error('\n浏览器 stderr 尾部：\n' + stderr.slice(-4000));
      process.exitCode = 1;
    } else {
      console.log('上下文切换 E2E 全部通过：BV 连续切换隔离、旧消息丢弃、直播缓存隔离、attach 中测量态。');
    }

    try { ws.close(); } catch {}
  } catch (error) {
    console.error('\nE2E 运行异常：', error);
    if (pageLogs.length) console.error('\n页面日志尾部：\n' + pageLogs.slice(-30).join('\n'));
    if (stderr.trim()) console.error('\n浏览器 stderr 尾部：\n' + stderr.slice(-4000));
    process.exitCode = 1;
  } finally {
    await cleanup();
  }
}

run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
