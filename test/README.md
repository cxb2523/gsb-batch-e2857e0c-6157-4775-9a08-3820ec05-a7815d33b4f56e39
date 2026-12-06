# 会话隔离测试（Session Isolation Tests）

覆盖流式播放页“停止 / 重启”链路的会话隔离问题：停止后旧会话的迟到解码结果、
读取回调、尾部 flush 不得再驱动新会话或触发状态回调。

## 如何执行

无需 `npm install`（不依赖任何第三方包，仅用 Node 内置的 `node:test`），
要求 Node >= 18（开发环境验证于 Node v24）：

```bash
# 在仓库根目录执行
npm test

# 等价的直接命令
node --import ./test/helpers/opus-loader.mjs --test "test/*.test.mjs"

# 只跑单个文件
node --test test/decoder-session.test.mjs
```

`opus-loader.mjs` 是一个模块解析钩子，把 WASM 包 `opus-stream-decoder`
（浏览器专用、Node 下未安装）重定向到 `test/helpers/` 下的内存桩，
因此真实的 `worker-decoder-opus.js` 也能在 Node 中直接加载。

## 三类必测场景与对应文件

| 场景 | 文件 | 关键断言 |
| --- | --- | --- |
| 正常播放 | `audio-stream-player.test.mjs`、`buffered-stream-reader.test.mjs`、`worker-wav.test.mjs`、`worker-opus.test.mjs` | 自造小型 WAV 数据完整下载、解码、调度并连接/启动音源；状态回调正常 |
| 停止后的迟到消息 | `audio-stream-player.test.mjs`（“stop then late messages”）、`buffered-stream-reader.test.mjs`（abort 两组）、`decoder-session.test.mjs`（stale session id / ready 期间切换） | `close()` 后再投递旧 sessionId 的解码消息、节点 `onended`、下载进度，均不产生状态回调、不新增音源；abort 后已排队的 `setTimeout` 缓冲写入是空操作 |
| 快速重启 | `audio-stream-player.test.mjs`（“fast restart”）、`worker-opus.test.mjs`（restart）、`worker-wav.test.mjs`（new session resets）、`decoder-session.test.mjs`（switching sessions / tail flush 失效） | 每次 `start()` 得到全新且单调递增的 sessionId 与全新 `AudioContext`；旧上下文被关闭；旧会话解码结果被丢弃；解码器与播放缓冲被重置；挂起的尾部定时 flush 随会话切换取消 |

## 测试数据

`test/helpers/utils.mjs` 中的 `makeWavBytes()` 用自造的 PCM 采样（`rampSamples()`）
现场拼出带 44 字节 RIFF 头的合法 WAV 字节流，不依赖任何音频素材文件。

## 目录说明

```
test/
  helpers/
    browser-fakes.mjs              AudioContext / BufferSource / Worker / fetch / Request 桩
    worker-harness.mjs             稳定的 Worker self 垫片（ESM 缓存下跨用例复用）
    opus-stream-decoder-stub.mjs   opus-stream-decoder 的内存桩（记录解码器实例与调用）
    opus-loader.mjs                node --import 入口，注册解析钩子
    opus-loader-hooks.mjs          把 opus-stream-decoder 重定向到桩的 resolve 钩子
    utils.mjs                      WAV 造数、断言与事件循环 flush 工具
  audio-stream-player.test.mjs     播放侧端到端（正常 / 停止迟到消息 / 快速重启）
  buffered-stream-reader.test.mjs  读取侧：读取与缓冲写入异步分离下的 abort 隔离
  decoder-session.test.mjs         解码侧会话控制器（重置 / 丢弃 / 尾部 flush 失效）
  worker-wav.test.mjs              真实 WAV worker 的会话重置与输出打标
  worker-opus.test.mjs             真实 Opus worker 的重启隔离与 flush 取消
```

## 修复点与测试的对应关系

1. `src/js/modules/audio-stream-player.mjs`
   - `close()` 先把 `_sessionId` 置空，再停/断开音源、`abort()` 读取器、
     `await audioCtx.close()`；幂等，关闭后 `_updateState()` 直接返回，
     任何迟到回调（worker 消息、`onended`、下载进度、`resume/pause` 的 Promise）
     都不会再触发状态回调。
   - `start()` 返回 Promise，重复 start 会先等待上一个会话拆除；sessionId 改为
     模块内单调递增计数器，重启必然拿到新标识。
2. `src/js/modules/decoder-session.mjs`（新增，从 Opus worker 抽出的无依赖会话控制器）
   - 新会话创建全新解码器并 `playbackBuffer.reset()`；旧解码器的迟到 `onDecode`
     因绑定旧 sessionId 被丢弃；尾部 flush 定时器在切换时 `clearTimeout`，
     且 flush 触发时再次校验会话有效性。
3. `src/js/worker-decoder-opus.js` / `worker-decoder-wav.js`
   - 每个 worker 按会话维护状态；WAV worker 在新会话时重建解码器，避免旧 RIFF
     元数据污染新流；所有回传消息带 sessionId，由播放侧二次校验丢弃。
4. `src/js/modules/buffered-stream-reader.mjs`
   - 新增 `_aborted` 标志，`abort()` 同时断开 `onRead`/`onBufferFull`；
     读取与 `setTimeout` 缓冲写入两条异步路径在每个回调入口都复查中止状态，
     保证 abort 后排队到达的回调无法继续驱动解码或状态更新。
