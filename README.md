# Media Harvester

MV3 扩展。扫当前页面的图片、音频、视频，弹窗里分类展示，单个或批量下载。B 站的 DASH 音视频轨道也认。

## 装

进 `media-harvester/`。若 `icons/` 为空，先跑 `python tools/make-icons.py`，纯标准库，几秒就好。

然后打开 `edge://extensions`（Chrome 用 `chrome://extensions/`），开开发人员模式，
「加载解压缩的扩展」选 `media-harvester/` 目录。

## B 站怎么用

B 站的画面和音轨是两条流。点扩展图标，弹窗顶部会出现一条紫色提示，点「下载最佳音画」，
再点「复制合成命令」。在下载目录里执行那条 ffmpeg 命令即可，不重新编码，几秒完成：

```
ffmpeg -i "…/videos/<标题>-1080P-AVC.mp4" -i "…/audio/<标题>-192K.m4a" -c copy "out.mp4"
```

文件落在 `下载目录/MediaHarvester/bilibili.com/`。本机需要装 ffmpeg。

## 仓库里有什么

- `media-harvester/`：扩展本体。实现细节和踩坑记录见它自己的 README
- `preview-*.html`：弹窗预览，浏览器直接打开，内置了 chrome API 垫片
- `tools/make-icons.py`：生成图标，输出与仓库里的 png 逐字节一致

签名私钥和打包产物不在这里，需要时自己跑 `msedge --pack-extension` 生成。

## 边界

DRM 加密流不支持。`.m3u8` / `.mpd` 只是播放列表，下到的不是完整视频。
B 站会员清晰度取决于账号本身，扩展不绕过任何权限校验。
