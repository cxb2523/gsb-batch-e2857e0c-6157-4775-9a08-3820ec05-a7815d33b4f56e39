# AMO 提交材料：0.3.1

> 上传文件：`dist/firefox/bilibili-volume-balancer-firefox.zip`（v0.3.1，约 40 KB）
>
> 入口：开发者中心 → 我的附加组件 → B站音量均衡器 → 提交新版本

## 1. 版本说明（必填）

```
v0.3.1：均衡稳定后自动最小化；面板可拖动、可收起、带透明度滑块；全屏时自动贴边收起；新增 B 站直播支持（live.bilibili.com，以及播放器位于同源 iframe 的情况）；目标响度支持手动输入 -40…0 LUFS。
```

## 2. 给审核员的备注

```
This version adds live-stream support and panel interaction. No new permissions were added.

- Matches stay limited to Bilibili pages. This version additionally matches
  https://live.bilibili.com/*, https://www.bilibili.com/live/* and
  https://www.bilibili.com/blackboard/live/* for live streams.
- Host permission is still https://*.bilibili.com/* only.
- "storage" is used to cache measured loudness and to remember the panel position/opacity locally.
- Data collection: none (manifest declares data_collection_permissions.required = ["none"]).
- No remote code: every file is packaged, there is no build step, no eval, no external requests.
- Same-origin iframes: on some live pages the player lives inside an iframe served from bilibili.com.
  The content script only walks same-origin frames of the same site to locate the <video> element;
  cross-origin frames are never accessed.
- Source: https://github.com/axggdzz/bilibili-volume-balancer
```

## 3. 兼容性

- ✅ Firefox
- ⬜ Firefox Android（不要勾）

## 4. 是否需要提交源代码

选 **否**：发布包里的 JS 与仓库源码逐字节一致，没有压缩/转译/打包器。

## 5. 产品页面（编辑产品页面）建议同步更新

**摘要**（把「视频」改成「视频/直播」）：

```
自动测量 B 站视频与直播的响度，把忽大忽小的声音拉齐；只在本机处理，不上传数据。
```

**描述**：

```
B 站同一个 UP 主不同视频、不同 UP 主之间，制作音量差异很大，表现为「这个特别小、那个特别吵」。

这个扩展按 EBU R128 / ITU-R BS.1770 在本地测量媒体的 integrated loudness（LUFS），再施加一个整体增益，把不同视频 / 直播拉向同一目标响度（默认 -16 LUFS，可选 -20 / -18 / -14，也可以手动输入 -40…0）。它不做动态压缩，不会把视频本身的动态范围压扁；增益之后接一个限幅器保护峰值。

特点：
- 只测量媒体本身，不碰系统音量；B 站自己的音量条仍然有效
- 测量结果按视频 / UP 主缓存在本地，下次打开直接套用
- 支持视频页与直播页，播放器位于同源 iframe 时也能接管
- 面板可拖动、可收起、透明度可调；全屏时自动贴边；均衡稳定后自动最小化
- 所有处理都在本机完成，不发起网络请求、不上传任何数据

支持 B 站网页版 /video/、/list/、/medialist/play/ 与 live.bilibili.com。B 站 App、手机浏览器、番剧 DRM 内容暂不支持。
```

**截图**：用新的 `docs/panel.png` 替换旧截图（旧图还是 0.2.x 的界面），说明文字可改为：

```
控制面板：当前响度、实际施加的增益、目标响度切换（含手动挡位），可拖动与收起。
```

## 6. 提交前检查

- [x] `npm test` 通过（7/7）
- [x] `npm run check` 通过
- [x] `node tools/pack.mjs` 产出 v0.3.1 两个包
- [x] `web-ext lint --source-dir dist/firefox` 无 error
- [x] Firefox 真实扩展端到端通过（0.3.1：安静段 +15.0 dB，大声段 -4.0 dB，未退到兼容模式）
- [ ] 文档/截图在 AMO 产品页同步更新（提交后做）
