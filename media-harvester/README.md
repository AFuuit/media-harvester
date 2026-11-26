# Media Harvester · 网页媒体提取器

一个基于 **Manifest V3** 的 Edge / Chrome 扩展：点击工具栏图标即可解析当前网页中的
图片、音频、视频等媒体资源，在弹窗中按类型分类展示，并支持单个下载与批量下载。

---

## 一、功能特性

| 能力 | 说明 |
| --- | --- |
| 多策略采集 | `<img>` / `srcset` / `<picture>` / 懒加载属性 / `<video>` / `<audio>` / `<track>` / CSS 背景图 / `a[href]` / `<link rel=preload>` / `og:image` 等 meta / Canvas 导出 / Network Resource Timing |
| 跨 frame | 注入所有 iframe（含跨域 iframe），合并去重，页面内嵌播放器也能抓到 |
| 分类展示 | 全部 / 图片 / 视频 / 音频 / 其他，五档筛选 + 实时计数 |
| 单个下载 | 卡片悬浮下载按钮，一键保存单个资源 |
| 批量下载 | 勾选后批量下载；未勾选时按当前筛选结果下载；带进度条与失败统计 |
| 体积探测 | 对缺少大小的资源后台发 `HEAD` 请求，结果实时回填到列表，不阻塞首屏 |
| 特殊资源 | `data:` URL（含 Canvas、内嵌 SVG）与页面 `blob:` 均可下载 |
| 哔哩哔哩适配 | DASH 的 `.m4s` 音视频轨道按清晰度（含 AVC/HEVC/AV1）分类展示，一键下载「最佳画面 + 最佳音轨」并生成 ffmpeg 合成命令 |
| 其他 | 搜索过滤、隐藏小图标、复制链接、双击新标签页打开、深浅色自适应 |

---

## 二、项目结构

```
media-harvester/
├── manifest.json              # MV3 清单：权限、动作、后台、图标
├── background/
│   └── service-worker.js      # 扫描编排 / 体积探测 / 下载调度
├── content/
│   └── collector.js           # 注入页面的采集脚本（核心解析逻辑）
├── offscreen/
│   ├── offscreen.html         # 无界面文档（MV3 专用能力补充）
│   └── offscreen.js           # data: URL → blob: URL 转码
├── popup/
│   ├── popup.html             # 弹窗骨架
│   ├── popup.css              # 弹窗样式（自适应深浅色）
│   └── popup.js               # 渲染、筛选、选择、下载交互
├── icons/
│   ├── icon16.png  icon32.png  icon48.png  icon128.png
├── tools/
│   └── make-icons.py          # 图标生成脚本（纯标准库，可重新生成）
├── demo/
│   └── demo-page.html         # 覆盖全部采集策略的测试页面
└── README.md
```

---

## 三、权限说明（manifest.json）

| 权限 | 用途 | 是否必需 |
| --- | --- | --- |
| `activeTab` | 用户点击扩展图标后，临时获得当前标签页的访问权 | 必需 |
| `scripting` | 调用 `chrome.scripting.executeScript` 注入采集脚本 | 必需 |
| `downloads` | 调用 `chrome.downloads.download` 保存文件、监听下载状态 | 必需 |
| `storage` | 记住「隐藏小图」等 UI 偏好 | 可选 |
| `offscreen` | 创建 offscreen 文档，把 `data:` URL 转成可下载的 `blob:` URL | 内嵌资源需要 |
| `host_permissions: <all_urls>` | 注入跨域 iframe、`HEAD` 探测任意域名资源大小 | 跨域场景必需 |

> 只注入不常驻：扩展**没有**在 `manifest` 里声明 `content_scripts`，
> 而是每次打开弹窗时才按需注入，页面零负担、也不污染用户浏览行为。

---

## 四、核心实现思路

### 1. 整体消息流

```
点击图标 → popup 就绪
   │  runtime.sendMessage({type:'SCAN', tabId})
   ▼
Service Worker
   │  chrome.scripting.executeScript({ allFrames: true, files:['content/collector.js'] })
   ▼
每个 frame 的 collector.js（IIFE 的返回值即采集结果）
   │  返回 { page, frame, items[] }
   ▼
SW 合并 → 跨 frame 去重 → 按体积排序 → 立即返回 items
   │                                   └→ 后台 HEAD 探测体积，分批广播 {type:'SIZE_UPDATE'}
   ▼
popup 渲染卡片 → 用户勾选 / 下载
   │  runtime.sendMessage({type:'DOWNLOAD_BATCH'})
   ▼
SW 逐条 chrome.downloads.download({ filename, conflictAction:'uniquify' })
   │  data: URL 先经 offscreen 转 blob: URL
   └→ 每完成一条广播 {type:'BATCH_PROGRESS'}，弹窗实时更新进度条
```

**为什么把扫描放在 SW 而不是 popup？**
弹窗是「一次性页面」，用户点一下页面外就会关闭，若扫描在弹窗里进行会被直接中断。
放在 Service Worker 中执行，扫描结果还能缓存在 `SCAN_CACHE` 里，重新打开弹窗时可秒回。

### 2. 采集策略（content/collector.js）

按「信息可靠度」从高到低分六路扫描，最后统一进 `Map` 去重合并：

1. **DOM 语义节点** — `<img src|currentSrc|srcset|data-src…>`、`<picture><source>`、`<video>` 及 `<source>` 子节点、`poster`、`<audio>`、`<track>`、SVG `<image>`
2. **链接与元信息** — `a[href]` 按扩展名分类；`<link rel=preload|icon>`；`og:image` / `og:video` / `twitter:image` 等 meta
3. **CSS 背景图** — 遍历元素取 `getComputedStyle(el).backgroundImage`，用 `url(...)` 正则提取；扫描元素数上限 3500，避免超大 DOM 卡顿
4. **Resource Timing** — `performance.getEntriesByType('resource')`，能抓到 JS 动态插入、懒加载后才发起的真实请求，且自带 `decodedBodySize`（体积信息）
5. **Canvas 导出** — `canvas.toDataURL('image/png')`，上限 10 张、单张 ≤ 4MP；被跨域像素污染的画布会 `catch` 跳过
6. **哔哩哔哩 DASH** — 注入主世界后读取页面内嵌的 `window.__playinfo__`；缺失时用 `__INITIAL_STATE__` 的
   `bvid`/`cid` 请求 `x/player/playurl`，一次拿到全部清晰度的 `dash.video[]` / `dash.audio[]` / 杜比 / Hi-Res 轨道
7. **Blob 转码** — `blob:` URL 只能在页面上下文读取，用 `fetch + FileReader` 转成 `data:` URL（≤ 8MB），超过则标记「仅页内可用」

分类规则：元素语义优先（`<img>` 即图片）→ 扩展名兜底（`RE.image/video/audio`）→ `data:` 的 MIME 兜底；
`.m3u8` / `.mpd` 额外标记 `stream: true`，UI 显示「流媒体」角标提示。

### 3. 注入与兜底

```js
chrome.scripting.executeScript({
  target: { tabId, allFrames: true },
  files: ['content/collector.js'],
  injectImmediately: true
});
```

- 注入脚本的**完成值**会被 `executeScript` 当作 `result` 返回（所以 collector 末尾是一个 `return payload` 的异步 IIFE）；
- 若某个 frame 不可注入（沙箱 iframe、`chrome-extension://` 嵌套等），整体调用会报错 → 自动降级为主框架注入；
- 若个别 frame 的完成值丢失，再补一次 `executeScript({ func: () => window.__MH_COLLECT__ })` 读取兜底变量。

### 4. 下载链路中的三个坑

1. **文件名**：`downloads.download` 的 `filename` 是相对「下载目录」的路径，需自行清洗非法字符（`\/:*?"<>|`）、补全缺失扩展名（先看 MIME、再看 URL、最后按类型给默认值），并用 `conflictAction:'uniquify'` 处理重名。
2. **data: URL**：MV3 的 Service Worker 里没有 `URL.createObjectURL`，而下载 API 对 `data:` 支持不稳定。方案是创建一个 **offscreen document**（`reasons:['BLOBS']`），在其中解码 Base64 → `Blob` → `blob:` URL，再由 SW 交给下载 API；blob URL 5 分钟后自动 `revokeObjectURL` 释放内存。
3. **批量限速**：逐条串行下载并在超过 20 个文件时插入 120ms 间隔，避免瞬间并发打满带宽或被源站风控。

### 5. 界面

- 480×584 的弹窗，三列方图瀑布，缩略图 `referrerPolicy="no-referrer"` 规避防盗链，加载失败自动降级为类型图标；
- 卡片悬浮显示下载按钮，点击卡片切换选中，双击在新标签打开原图；
- 列表最多渲染 300 张卡片（超出提示用搜索缩小范围），体积探测结果只更新对应节点、不整表重绘；
- `prefers-color-scheme` 跟随系统深浅色。

### 6. 哔哩哔哩专门适配（v1.1.0）

v1.0.0 在 B 站只能看到封面图，视频/音频一条都出不来，原因是**采集阶段就把地址丢了**，与下载无关：

| 现象 | 根因 | 修法 |
| --- | --- | --- |
| 视频/音频列表为空 | B 站 DASH 轨道一律是 `.m4s`，原白名单没有这个后缀，`classify()` 返回 `null` 被丢弃；B 站用 MSE 播放，`<video>` 的 `src` 是 `blob:`，Resource Timing 里这些请求的 `initiatorType` 是 `xmlhttprequest`/`fetch`，也拿不到类型提示 | `RE.video` 加入 `m4s`；新增 `biliTrack()` 按「媒体主机或 `/upgcxcode/` 路径 + 编码档号」识别，第三方回源 CDN 同样命中 |
| 只有一张视频卡，点了没反应 | 卡的是 MSE 的 `blob:` 占位地址，`fetch(blob:)` 对 MediaSource 必然失败 → 被标记 `downloadable:false` | 提示改为「MSE 分片流，请选 m4s 轨道」；拿到 DASH 真轨道后自动移除该占位项 |
| 音轨显示成视频 | 音/视轨文件名都是 `-<轨号>-<编码档>.m4s`，扩展名无法区分 | 用编码档号判定：`30216/30232/30280/30250/30300` 为音轨 |
| 清晰度全标错 | `-1-30032` / `-1-100023` / `-1-100110` 是**同一清晰度的不同编码**（AVC / AV1 / HEVC-DoV），末段数字不是清晰度 | 清晰度只取 `height` + 帧率，编码另作标签；排序权重 `rank = height*1000 + 60fps + 编码偏好`（同清晰度优先 AVC，兼容性最好） |
| 体积一直「大小未知」 | 实测 `*.mcdn.bilivideo.cn:8082` 对 `HEAD` 不返回响应，`headSize()` 只能等 4s 超时 | B 站轨道改用 `bandwidth × duration` 估算；`probeSizes` 跳过媒体 CDN；`headSize` 增加 1 字节 `Range` 兜底 |
| 存下来是 `.m4s` 打不开 | 原样沿用 URL 后缀 | `normalizeTrackExt()` 按类型改成 `.mp4` / `.m4a`（fMP4 改名即可被播放器识别） |

下载可行性已实测：携带签名的轨道地址**不带 `Referer` 也返回 200**（`Content-Type: application/octet-stream`），
所以 `chrome.downloads` 可直接落地，不需要 `declarativeNetRequest` 改请求头。

弹窗新增的浅紫色条（仅在页面含 B 站轨道时出现）提供两个动作：「下载最佳音画」按 `rank` 挑最高画质视轨 + 最高音轨分别下载；
「复制合成命令」输出

```
ffmpeg -i "MediaHarvester/bilibili.com/videos/<标题>-1080P-AVC.mp4" \
       -i "MediaHarvester/bilibili.com/audio/<标题>-192K.m4a" \
       -c copy "MediaHarvester/bilibili.com/videos/<标题>-1080P-AVC-merged.mp4"
```

音画分离是 DASH 的固有形态，扩展只负责把两条轨道完整取回，合并交给 ffmpeg（`-c copy` 不重新编码，秒级完成）。

### 7. v1.2.0：为什么 v1.1.0 仍然「没有可下载的资源」

v1.1.0 读 `window.__playinfo__` 的写法有个致命前提没满足：

| 问题 | 说明 | 修法 |
| --- | --- | --- |
| 隔离世界读不到页面全局变量 | `chrome.scripting.executeScript` 默认注入 **ISOLATED world**，它与页面共享 DOM，但 JS 全局对象是独立的——页面挂在 `window.__playinfo__` / `window.__INITIAL_STATE__` 上的东西，注入脚本完全看不见，所以这段逻辑从未生效 | 注入改用 `world:'MAIN'`，失败时依次降级为全 frame 隔离世界、主框架隔离世界；兜底读 `__MH_COLLECT__` 时世界必须与注入时一致 |
| 真实页面根本没有 `__playinfo__` | 无头实测：页面主世界里 `typeof window.__playinfo__ === 'undefined'`（只在播放器 JS 里被 `if (window.__playinfo__)` 条件引用）。播放信息由播放器后续 XHR 取回，不挂在全局 | 新增 `resolveBiliDash()`：`__playinfo__` 缺失时，用 `__INITIAL_STATE__.videoData` 的 `bvid`/`cid` 直接请求 `x/player/playurl?qn=127&fnval=4048&fourk=1`，一次拿回全部轨道 |
| 没点播放就扫 → 一条都没有 | 靠 Resource Timing 兜底的前提是「视频已经开始缓冲」，未播放时只剩 MSE 的 `blob:` 占位项（不可下载） | 接口兜底与 DOM 扫描**并行发起**，不依赖播放状态；占位项在拿到真轨道后自动移除 |
| 报错太笼统 | 「没有可下载的资源」不说明原因 | 区分「筛选后为空」与「有资源但都存不下来」，后者直接给出具体原因，B 站页面追加「先点一下播放，再重新扫描」 |

实测结果（Edge 无头 + CDP，加载真实扩展）：注入 3 个 frame 全部成功，B 站视频页解析出
6 条视轨 + 3 条音轨，`rank` 最高的为 `480P-AVC`；扩展上下文 `fetch` 该轨道返回
`206 / bytes 0-1023/20872903`，即 `chrome.downloads` 可直接落地。

---

## 五、安装（Edge）

1. 打开 `edge://extensions/`；
2. 左下角开启 **开发人员模式**；
3. 点击 **加载解压缩的扩展**，选择本目录 `media-harvester/`（含 `manifest.json` 的那一层）；
4. 建议把图标固定到工具栏：地址栏右侧「扩展」→ 眼睛图标 → 固定 Media Harvester。

> Chrome 同理：`chrome://extensions` → 开发者模式 → 加载已解压的扩展程序。

若要在本地 `file://` 页面上使用，需在扩展详情页额外打开 **「允许访问文件 URL」**。

---

## 六、测试方式

### 方式 A：用内置测试页（推荐）

```bash
cd media-harvester/demo
python -m http.server 8000
# 浏览器访问 http://localhost:8000/demo-page.html
```

然后再用本地 `file://` 直接打开 `demo/demo-page.html` 也可以（需开启文件访问权限）。
测试页覆盖了 img / srcset / picture / CSS 背景 / video+poster / audio / canvas / blob / a[href] / og:image。

### 方式 B：真实站点

- `https://developer.mozilla.org/`（图片、视频、音频齐全）
- `https://commons.wikimedia.org/`（大量大图与多媒体）
- 任意带 CSS 背景大图的产品官网

### 验收清单

| # | 操作 | 预期 |
| --- | --- | --- |
| 1 | 打开测试页 → 点击扩展图标 | 弹窗 1 秒内出结果，分类计数非 0 |
| 2 | 切换「图片 / 视频 / 音频 / 其他」 | 列表即时过滤，计数与内容一致 |
| 3 | 勾选 3 张 → 点「批量下载 (3)」 | 进度条走完，下载目录出现 `MediaHarvester/<域名>/images/…` |
| 4 | 悬浮卡片点圆形按钮 | 单个文件开始下载，按钮变绿勾 |
| 5 | 点击 Canvas 卡片下载 | 得到一张 320×200 的 PNG（走 offscreen 转码链路） |
| 6 | 点「生成 Blob 音频」→ 重新扫描 → 下载 | 得到可播放的 `.wav` 文件 |
| 7 | 搜索框输入 `flower` | 只剩匹配项；清空后恢复 |
| 8 | 在 `edge://extensions` 页点击图标 | 底部提示「当前页面不允许注入脚本」，不崩溃 |
| 9 | 打开 DevTools → Console | 无红色报错；SW 日志中无 `Unchecked runtime.lastError` |

调试入口：`edge://extensions` → 扩展卡片 → **Service Worker**（检查后台日志）/
**检查视图 popup**（右键弹窗 → 检查，可长时间打开调试而不消失）。

---

## 七、已知限制

| 限制 | 原因 | 可行方案 |
| --- | --- | --- |
| DRM / EME 加密流（Netflix 等）抓不到也下不了 | 受 Widevine 保护，媒体数据在解密前不可见 | 无（合规上也不应支持） |
| `.m3u8` / `.mpd` 只是播放列表，下载得到的不是完整视频 | HLS/DASH 为分片流 | 引入 hls.js 解析并合并分片（工作量大，可作二期） |
| 哔哩哔哩下到的是分离的画面与音轨，需自行合并 | DASH 把视轨、音轨分成两条流，浏览器端没有合流能力 | 已提供「下载最佳音画」+ ffmpeg 命令；彻底自动化需 ffmpeg.wasm（体积 >20MB，不适合装进扩展） |
| 会员/付费清晰度仍可能拿不到 | 需要登录态与大会员权限，`__playinfo__` 只包含账号可见的清晰度 | 登录后重新扫描即可；扩展不绕过任何权限校验 |
| 超过 8MB 的 `blob:` 资源无法下载 | 需要转成 data URL 经消息传递 | 用 offscreen + `FileSystem` 流式写盘 |
| 受 `Referer` / Cookie 校验的资源可能 403 | 下载请求由浏览器发起，不带页面 Referer | 用 `declarativeNetRequest` 改写请求头（需额外权限） |
| 懒加载图片需滚动后才出现 | 未触发的请求不在 DOM 也不在 Resource Timing | 扫描前自动滚动一遍页面（会打扰用户，未默认开启） |
| 部分站点（如扩展商店）不可注入 | 浏览器安全策略 | 无 |

---

## 八、可扩展方向

- **网络层嗅探**：用 `chrome.debugger` 或 `webRequest` 监听媒体请求，可抓到不落 DOM 的流地址（权限更重、需用户显式授权）。
- **HLS 合并下载**：解析 m3u8 → 并发下载 ts → 用 MSE / ffmpeg.wasm 合并为 mp4。
- **按尺寸/格式筛选**：接入 `<canvas>` 做真实分辨率探测，或按 MIME 过滤 WebP/AVIF。
- **打包上架**：命令行 `msedge --pack-extension="<扩展目录绝对路径>"` 可直接产出 `.crx` 与私钥 `.pem`（已验证可用）；
  或提交到 Edge 加载项商店（需补充隐私说明与商店素材）。
