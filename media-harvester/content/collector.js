/**
 * content/collector.js
 * ---------------------------------------------------------------
 * 页面采集脚本：由 Service Worker 通过
 *   chrome.scripting.executeScript({ target: { tabId, allFrames: true }, files: ['content/collector.js'] })
 * 注入到页面（含跨域 iframe）中执行。
 *
 * 注入脚本的「完成值」会被 executeScript 当作 result 返回；
 * 因此文件末尾必须是一个会返回数据的表达式（这里是异步 IIFE）。
 * 同时把结果挂到 window.__MH_COLLECT__ 作为兜底通道。
 * ---------------------------------------------------------------
 */
(async () => {
  'use strict';

  /* ============ 常量与正则 ============ */
  const MAX_CSS_SCAN = 3500;                 // 计算样式扫描的元素上限，避免超大 DOM 卡死
  const MAX_CANVAS_PICK = 10;                // 最多导出的 canvas 数量
  const MAX_CANVAS_PIXELS = 4e6;             // 超过约 4MP 的 canvas 不导出，防止内存爆炸
  const MAX_BLOB_FETCH = 8 * 1024 * 1024;    // blob: 转 dataURL 的体积上限
  const MAX_BLOB_COUNT = 8;
  const MAX_DATA_URL_LEN = 6 * 1024 * 1024;  // 超长 dataURL 直接丢弃，避免消息体过大

  const RE = {
    image: /\.(?:avif|bmp|gif|heic|heif|ico|jfif|jpe?g|png|svg|tiff?|webp)(?:[?#].*)?$/i,
    // m4s = fMP4 分片（哔哩哔哩 DASH 轨道、部分直播/短视频站）
    video: /\.(?:mp4|m4v|m4s|cmfv|webm|ogv|mov|mkv|avi|flv|wmv|m3u8|mpd|ts)(?:[?#].*)?$/i,
    audio: /\.(?:mp3|wav|ogg|oga|m4a|aac|flac|opus|weba|wma|mid|midi)(?:[?#].*)?$/i,
    playlist: /\.(?:m3u8|mpd)(?:[?#].*)?$/i,
    cssUrl: /url\((['"]?)([^'")]+)\1\)/g,
    skipTags: /^(SCRIPT|STYLE|LINK|META|NOSCRIPT|TEMPLATE|HEAD)$/
  };

  /* ---- 哔哩哔哩 DASH 专用识别 ----
   * 音视频轨道地址形如 .../137649199_da2-1-30032.m4s?...
   * 后缀一律是 .m4s，只能靠末段清晰度码（qn）区分音轨与视轨。 */
  const BILI = {
    // 只认媒体 CDN；hdslb.com 是封面/头像图床，不能算媒体域
    host: /(?:^|\.)bilivideo\.(?:com|cn)$/i,
    page: /(?:^|\.)bilibili\.com$/i,
    // 30216/30232/30280 = 64K/132K/192K，30250 = 杜比，30300 = Hi-Res 无损
    audioQn: new Set([30216, 30232, 30250, 30280, 30300])
  };

  /** @type {Map<string, any>} url -> item */
  const store = new Map();

  // 哔哩哔哩一页会发出数百条分段请求，默认 250 条的缓冲会把早期条目挤掉
  try {
    performance.setResourceTimingBufferSize(4000);
  } catch {
    /* 老浏览器不支持则忽略 */
  }

  /* ============ 基础工具 ============ */

  function normalize(raw) {
    if (typeof raw !== 'string') return null;
    const s = raw.trim().replace(/^["']|["']$/g, '');
    if (!s || s.startsWith('#') || /^(?:javascript|about|mailto|tel|blob:null)/i.test(s)) return null;
    if (s.startsWith('data:')) return s.length > 32 && s.length <= MAX_DATA_URL_LEN ? s : null;
    try {
      const u = new URL(s, document.baseURI);
      return /^(?:https?|blob|file):$/i.test(u.protocol) ? u.href : null;
    } catch {
      return null;
    }
  }

  /** 从路径末段的 -<轨号>-<编码档>.m4s 里取编码档数字 */
  function biliQnFromPath(path) {
    const m = /-(\d+)-(\d+)(?:\.[a-z0-9]{2,4})?$/i.exec(path);
    return m ? Number(m[2]) : 0;
  }

  /** 解析哔哩哔哩轨道地址，返回 { kind, qn } 或 null */
  function biliTrack(url) {
    let u;
    try {
      u = new URL(url);
    } catch {
      return null;
    }
    const path = u.pathname;
    // 部分轨道走第三方回源 CDN（如 edge.mountaintoys.cn），主机名不是 bilivideo，但路径特征一致
    const biliPath = /\/upgcxcode\//i.test(path) || /\/v1\/resource\//i.test(path);
    if (!BILI.host.test(u.hostname) && !biliPath) return null;
    if (/\/audio\//i.test(path)) return { kind: 'audio', qn: 0 };

    const qn = biliQnFromPath(path);
    if (BILI.audioQn.has(qn)) return { kind: 'audio', qn };
    return { kind: 'video', qn };
  }

  function classify(url, hint) {
    // 哔哩哔哩音视频同为 .m4s，必须先按 qn 判类型，不能靠扩展名或调用方 hint
    const bili = biliTrack(url);
    if (bili) return bili.kind;
    if (hint) return hint;
    if (RE.video.test(url)) return 'video';
    if (RE.audio.test(url)) return 'audio';
    if (RE.image.test(url)) return 'image';
    const m = /^data:([^;,]+)/i.exec(url);
    if (m) {
      const mime = m[1].toLowerCase();
      if (mime.startsWith('image/')) return 'image';
      if (mime.startsWith('video/')) return 'video';
      if (mime.startsWith('audio/')) return 'audio';
    }
    return null;
  }

  function parseSrcset(value) {
    if (!value) return [];
    return String(value)
      .split(',')
      .map((part) => part.trim().split(/\s+/)[0])
      .filter(Boolean);
  }

  /** 统一入库 + 去重合并 */
  function add(raw, meta = {}) {
    const url = normalize(raw);
    if (!url) return;

    const bili = biliTrack(url);
    const type = bili ? bili.kind : classify(url, meta.type);
    if (!type) return;

    const qn = meta.qn || (bili && bili.qn) || 0;
    const rank = meta.rank || qn;
    const existing = store.get(url);
    if (existing) {
      // 保留更丰富的信息
      if (!existing.width && meta.width) existing.width = meta.width;
      if (!existing.height && meta.height) existing.height = meta.height;
      if (!existing.size && meta.size) existing.size = meta.size;
      if (!existing.poster && meta.poster) existing.poster = meta.poster;
      if (!existing.alt && meta.alt) existing.alt = meta.alt;
      if (!existing.name && meta.name) existing.name = meta.name;
      if (!existing.note && meta.note) existing.note = meta.note;
      if (!existing.qn && meta.qn) existing.qn = meta.qn;
      // rank / tag 只有 DASH 来源会带，属于更可信的信息，直接覆盖
      if (meta.rank) existing.rank = meta.rank;
      if (meta.tag) existing.tag = meta.tag;
      if (bili) existing.bili = true;
      if (meta.source && !existing.sources.includes(meta.source)) existing.sources.push(meta.source);
      return;
    }

    const cleanUrl = url.split('#')[0];
    store.set(url, {
      url,
      type,
      width: meta.width || 0,
      height: meta.height || 0,
      size: meta.size || 0,
      mime: meta.mime || '',
      poster: meta.poster || '',
      alt: meta.alt || '',
      name: meta.name || '',
      note: meta.note || '',
      tag: meta.tag || '',
      bili: !!bili,
      qn,
      rank,
      stream: RE.playlist.test(cleanUrl),
      downloadable: true,
      sources: meta.source ? [meta.source] : []
    });
  }

  /* ============ 各类采集策略 ============ */

  // 1) <img> / <picture> / 懒加载属性
  function scanImages() {
    document.querySelectorAll('img').forEach((img) => {
      const dims = { width: img.naturalWidth || 0, height: img.naturalHeight || 0 };
      const src = img.currentSrc || img.src;
      if (src) add(src, { type: 'image', source: '<img>', alt: img.alt, ...dims });
      if (img.srcset) {
        parseSrcset(img.srcset).forEach((u) => add(u, { type: 'image', source: 'srcset', alt: img.alt }));
      }
      // 常见懒加载属性
      ['data-src', 'data-original', 'data-lazy-src', 'data-actualsrc', 'data-echo', 'data-url'].forEach((attr) => {
        const v = img.getAttribute(attr);
        if (v) add(v, { type: 'image', source: `img[${attr}]`, alt: img.alt });
      });
      const lazySet = img.getAttribute('data-srcset');
      if (lazySet) parseSrcset(lazySet).forEach((u) => add(u, { type: 'image', source: 'data-srcset' }));
    });

    document.querySelectorAll('picture source').forEach((s) => {
      parseSrcset(s.getAttribute('srcset') || '').forEach((u) => add(u, { type: 'image', source: '<picture>' }));
    });

    // SVG 内嵌图片
    document.querySelectorAll('image').forEach((el) => {
      const href = el.getAttribute('href') || el.getAttribute('xlink:href');
      if (href) add(href, { type: 'image', source: 'svg:image' });
    });
  }

  // 2) <video> / <audio>
  function scanMediaElements() {
    document.querySelectorAll('video').forEach((v) => {
      const urls = new Set();
      if (v.currentSrc) urls.add(v.currentSrc);
      if (v.src) urls.add(v.src);
      v.querySelectorAll('source').forEach((s) => {
        const u = normalize(s.getAttribute('src'));
        if (u) urls.add(u);
      });
      urls.forEach((u) =>
        add(u, { type: 'video', source: '<video>', width: v.videoWidth || 0, height: v.videoHeight || 0 })
      );
      if (v.poster) add(v.poster, { type: 'image', source: 'poster' });
    });

    document.querySelectorAll('audio').forEach((a) => {
      const urls = new Set();
      if (a.currentSrc) urls.add(a.currentSrc);
      if (a.src) urls.add(a.src);
      a.querySelectorAll('source').forEach((s) => {
        const u = normalize(s.getAttribute('src'));
        if (u) urls.add(u);
      });
      urls.forEach((u) => add(u, { type: 'audio', source: '<audio>' }));
    });

    // <track> 字幕文件
    document.querySelectorAll('track').forEach((t) => {
      const u = t.getAttribute('src');
      if (u) add(u, { type: 'other', source: '<track>' });
    });
  }

  // 3) CSS 背景图（内联与外链样式表统一走计算样式）
  function scanBackgrounds() {
    const root = document.body || document.documentElement;
    if (!root) return;
    const all = root.getElementsByTagName('*');
    const limit = Math.min(all.length, MAX_CSS_SCAN);

    for (let i = 0; i < limit; i++) {
      const el = all[i];
      if (RE.skipTags.test(el.tagName)) continue;
      let bg = '';
      try {
        bg = getComputedStyle(el).backgroundImage;
      } catch {
        continue;
      }
      if (!bg || bg === 'none') continue;
      RE.cssUrl.lastIndex = 0;
      let m;
      while ((m = RE.cssUrl.exec(bg))) {
        if (m[2] && !m[2].startsWith('data:')) add(m[2], { type: 'image', source: 'css:background' });
        else if (m[2] && m[2].length <= MAX_DATA_URL_LEN) add(m[2], { type: 'image', source: 'css:background' });
      }
    }
  }

  // 4) <a href> / <link> / <meta> 中的媒体线索
  function scanLinksAndMeta() {
    document.querySelectorAll('a[href]').forEach((a) => {
      const href = a.getAttribute('href');
      if (!href) return;
      if (RE.image.test(href)) add(href, { type: 'image', source: '<a>' });
      else if (RE.video.test(href)) add(href, { type: 'video', source: '<a>' });
      else if (RE.audio.test(href)) add(href, { type: 'audio', source: '<a>' });
    });

    document.querySelectorAll('link[rel]').forEach((link) => {
      const rel = (link.getAttribute('rel') || '').toLowerCase();
      if (!/(?:preload|prefetch|image_src|apple-touch-icon|icon|video_src)/.test(rel)) return;
      const as = (link.getAttribute('as') || '').toLowerCase();
      const href = link.getAttribute('href');
      if (!href) return;
      const hint = as === 'video' ? 'video' : as === 'audio' ? 'audio' : as === 'image' ? 'image' : null;
      add(href, { type: hint, source: `<link rel=${rel}>` });
    });

    const metaMap = {
      'og:image': 'image',
      'og:image:url': 'image',
      'og:video': 'video',
      'og:video:url': 'video',
      'og:audio': 'audio',
      'twitter:image': 'image',
      'twitter:player:stream': 'video'
    };
    document.querySelectorAll('meta[property], meta[name]').forEach((meta) => {
      const key = (meta.getAttribute('property') || meta.getAttribute('name') || '').toLowerCase();
      const type = metaMap[key];
      if (!type) return;
      const content = meta.getAttribute('content');
      if (content) add(content, { type, source: `meta:${key}` });
    });
  }

  // 5) 网络资源时间线：能抓到 JS 动态插入 / 懒加载的真实请求，并带上体积
  function scanPerformance() {
    let entries = [];
    try {
      entries = performance.getEntriesByType('resource');
    } catch {
      return;
    }
    for (const e of entries) {
      const url = e.name;
      if (!/^https?:/i.test(url)) continue;
      const init = (e.initiatorType || '').toLowerCase();
      const hinted =
        init === 'video' ? 'video' : init === 'audio' ? 'audio' : init === 'img' || init === 'image' ? 'image' : null;
      const type = classify(url, hinted);
      if (!type) continue;
      const size = e.decodedBodySize || e.transferSize || e.encodedBodySize || 0;
      add(url, { type, source: 'network', size: size || 0 });
    }
  }

  // 6) 哔哩哔哩 DASH：优先读页面内的 __playinfo__，缺失时直接问 playurl 接口
  //    注意：本脚本会被注入「主世界」，才能读到页面脚本挂在 window 上的 __playinfo__
  function ingestBiliDash(data) {
    if (!data) return;

    const duration = Number((data.dash && data.dash.duration) || 0) || Math.round((Number(data.timelength) || 0) / 1000);

    const take = (track, kind) => {
      if (!track) return;
      const url = track.baseUrl || track.base_url || track.url || '';
      if (!url) return;

      // URL 末段的数字是「编码档」而非清晰度（30032=AVC / 100023=AV1 / 100110=HEVC 同为 480P），
      // 所以清晰度只能看 height，排序用 rank。
      const qn = (biliTrack(url) || {}).qn || Number(track.id) || 0;
      const estimated =
        track.bandwidth && duration ? Math.round((track.bandwidth * duration) / 8) : Number(track.size) || 0;
      const label = biliLabel(kind, track, qn);

      add(url, {
        type: kind,
        source: 'bili:dash',
        width: Number(track.width) || 0,
        height: Number(track.height) || 0,
        size: estimated,
        mime: track.mimeType || track.mime_type || '',
        qn,
        rank: biliRank(kind, track, qn),
        tag: label,
        name: biliFileName(kind, label, url),
        note: [label, track.codecs].filter(Boolean).join(' · ')
      });
    };

    const dash = data.dash || {};
    (dash.video || []).forEach((t) => take(t, 'video'));
    (dash.audio || []).forEach((t) => take(t, 'audio'));
    if (dash.dolby && Array.isArray(dash.dolby.audio)) dash.dolby.audio.forEach((t) => take(t, 'audio'));
    if (dash.flac && Array.isArray(dash.flac.audio)) dash.flac.audio.forEach((t) => take(t, 'audio'));
    (data.durl || []).forEach((t) => take(t, 'video'));
  }

  /** 页面内嵌的播放信息（仅主世界可读） */
  function biliPlayinfo() {
    try {
      const info = window.__playinfo__;
      const data = info && info.data;
      if (data && (data.dash || data.durl)) return data;
    } catch {
      /* 跨世界不可见时落空 */
    }
    return null;
  }

  /** 从页面状态里取 bvid / cid（主世界可用；隔离世界退化为从 URL 解析 bvid） */
  function biliPageContext() {
    const ctx = { bvid: '', cid: 0 };
    try {
      const state = window.__INITIAL_STATE__ || {};
      const vd = state.videoData || {};
      ctx.bvid = vd.bvid || '';
      ctx.cid = Number(vd.cid) || 0;
      const pages = Array.isArray(vd.pages) ? vd.pages : [];
      const cur = Number(state.p) || 1;
      if (!ctx.cid && pages[cur - 1]) ctx.cid = Number(pages[cur - 1].cid) || 0;
      if (!ctx.bvid && vd.aid) ctx.bvid = `av${vd.aid}`;
      if (!ctx.bvid && state.bvid) ctx.bvid = state.bvid;
      if (!ctx.cid && state.cid) ctx.cid = Number(state.cid) || 0;
    } catch {
      /* 忽略 */
    }
    if (!ctx.bvid) {
      const m = /\/video\/(BV[0-9A-Za-z]{10}|av\d+)/i.exec(location.pathname);
      if (m) ctx.bvid = m[1];
    }
    return ctx;
  }

  async function biliGetJson(url, timeout = 4500) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeout);
    try {
      const res = await fetch(url, { credentials: 'include', signal: controller.signal });
      if (!res.ok) return null;
      return await res.json();
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  /** 解析出可用的 DASH 数据：__playinfo__ → playurl 接口 */
  async function resolveBiliDash() {
    if (!BILI.page.test(location.hostname)) return null;

    const fromPage = biliPlayinfo();
    if (fromPage) return fromPage;

    const ctx = biliPageContext();
    if (!ctx.bvid) return null;

    if (!ctx.cid) {
      const idParam = ctx.bvid.startsWith('av') ? `aid=${ctx.bvid.slice(2)}` : `bvid=${ctx.bvid}`;
      const view = await biliGetJson(`https://api.bilibili.com/x/web-interface/view?${idParam}`);
      ctx.cid = Number(view && view.data && view.data.cid) || 0;
    }
    if (!ctx.cid) return null;

    const idParam = ctx.bvid.startsWith('av') ? `avid=${ctx.bvid.slice(2)}` : `bvid=${ctx.bvid}`;
    const json = await biliGetJson(
      `https://api.bilibili.com/x/player/playurl?${idParam}&cid=${ctx.cid}&qn=127&fnval=4048&fourk=1&platform=pc`
    );
    const data = json && json.code === 0 && json.data;
    return data && (data.dash || data.durl) ? data : null;
  }

  /** 编码简写，用于同清晰度多编码时区分文件名 */
  function biliCodecTag(codecs) {
    const c = String(codecs || '').toLowerCase();
    if (/^(?:dvh|dvhe|dav1)/.test(c)) return '杜比视界';
    if (/^(?:avc|h264)/.test(c)) return 'AVC';
    if (/^(?:hev|hvc|h265)/.test(c)) return 'HEVC';
    if (c.startsWith('av01')) return 'AV1';
    return '';
  }

  /** 清晰度标签：视轨看 height + 帧率 + 编码，音轨看 codec id */
  function biliLabel(kind, track, qn) {
    if (kind === 'audio') {
      const named = { 30216: '64K', 30232: '132K', 30280: '192K', 30250: '杜比音效', 30300: 'Hi-Res无损' }[qn];
      return named || (qn ? `AUDIO-${qn}` : '音轨');
    }

    const h = Number(track.height) || 0;
    let label = h ? `${h}P` : qn ? `Q${qn}` : '视频';
    const fr = Number(track.frameRate || track.frame_rate) || 0;
    if (fr >= 40) label += '60';
    const codec = biliCodecTag(track.codecs);
    return codec ? `${label} ${codec}` : label;
  }

  /** 排序权重：分辨率为王，同分辨率优先兼容性更好的 AVC，音轨按档位 */
  function biliRank(kind, track, qn) {
    if (kind === 'audio') {
      return { 30300: 90, 30250: 80, 30280: 70, 30232: 60, 30216: 50 }[qn] || 10;
    }
    const h = Number(track.height) || 0;
    const fr = Number(track.frameRate || track.frame_rate) || 0;
    const codec = String(track.codecs || '').toLowerCase();
    const prefer = /^(?:avc|h264)/.test(codec) ? 3 : /^(?:hev|hvc|h265|dvh)/.test(codec) ? 2 : codec.startsWith('av01') ? 1 : 2;
    return h * 1000 + (fr >= 40 ? 500 : 0) + prefer;
  }

  /** 文件名：标题 + 清晰度标签，后缀统一成播放器认识的 mp4 / m4a */
  function biliFileName(kind, label, url) {
    const ext = /\.flv(?:[?#]|$)/i.test(url) ? 'flv' : kind === 'audio' ? 'm4a' : 'mp4';
    const tag = String(label || kind).replace(/\s+/g, '-').replace(/[\\/:*?"<>|]+/g, '');
    return `${biliTitle()}-${tag}.${ext}`;
  }

  function biliTitle() {
    let title = '';
    try {
      title = document.title || '';
    } catch {
      title = '';
    }
    const cleaned = title
      .replace(/[_\-|]\s*哔哩哔哩\s*[_\-|]?\s*bilibili.*$/i, '')
      .replace(/[_\-|]\s*bilibili\s*$/i, '')
      .replace(/[\\/:*?"<>|]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 60);
    return cleaned || 'bilibili';
  }

  // 7) <canvas> 导出为 PNG（图表、画板类页面很有用）
  function scanCanvas() {
    let picked = 0;
    document.querySelectorAll('canvas').forEach((c) => {
      if (picked >= MAX_CANVAS_PICK) return;
      try {
        if (!c.width || !c.height) return;
        if (c.width * c.height > MAX_CANVAS_PIXELS) return;
        const rect = c.getBoundingClientRect();
        if (rect.width < 32 || rect.height < 32) return;
        const dataUrl = c.toDataURL('image/png');
        if (!dataUrl || dataUrl.length > MAX_DATA_URL_LEN) return;
        add(dataUrl, {
          type: 'image',
          source: 'canvas',
          width: c.width,
          height: c.height,
          name: `canvas-${picked + 1}.png`,
          mime: 'image/png'
        });
        picked++;
      } catch {
        /* canvas 被跨域像素污染，无法导出 */
      }
    });
  }

  // 8) blob: URL 需要回到页面上下文才能读取，转成 dataURL 后才能交给下载 API
  async function inflateBlobs() {
    const targets = [...store.values()].filter((it) => it.url.startsWith('blob:')).slice(0, MAX_BLOB_COUNT);

    await Promise.all(
      targets.map(async (it) => {
        try {
          const res = await fetch(it.url);
          const blob = await res.blob();
          if (blob.size > MAX_BLOB_FETCH) {
            it.downloadable = false;
            it.note = 'Blob 体积超过 8MB，请在页面内另存';
            return;
          }
          const dataUrl = await new Promise((resolve, reject) => {
            const fr = new FileReader();
            fr.onload = () => resolve(String(fr.result));
            fr.onerror = () => reject(fr.error);
            fr.readAsDataURL(blob);
          });
          if (dataUrl.length > MAX_DATA_URL_LEN) {
            it.downloadable = false;
            it.note = '资源过大，请在页面内另存';
            return;
          }
          store.delete(it.url);
          it.originalUrl = it.url;
          it.url = dataUrl;
          it.size = blob.size;
          it.mime = blob.type || it.mime;
          it.note = '已由页面 Blob 转码';
          store.set(dataUrl, it);
        } catch {
          it.downloadable = false;
          it.note = it.type === 'video' || it.type === 'audio'
            ? 'MSE 分片流，无法整体保存，请选择下方的 m4s 轨道'
            : 'Blob 资源需在页面内另存';
        }
      })
    );
  }

  /** 已拿到真实 DASH 轨道时，MSE 的 blob: 占位项（永远存不下来）只是噪音 */
  function dropMsePlaceholders() {
    const hasDash = [...store.values()].some((it) => it.sources.includes('bili:dash'));
    if (!hasDash) return;
    for (const [key, it] of [...store]) {
      if (it.downloadable === false && it.url.startsWith('blob:')) store.delete(key);
    }
  }

  /* ============ 主流程 ============ */
  try {
    // 先发起接口请求：与后面的 DOM 扫描并行，基本不增加等待时间
    const biliDash = resolveBiliDash().catch(() => null);

    scanImages();
    scanMediaElements();
    scanLinksAndMeta();
    scanBackgrounds();
    scanPerformance();
    scanCanvas();

    ingestBiliDash(await biliDash);

    await inflateBlobs();
    dropMsePlaceholders();
  } catch (err) {
    // 单点失败不影响整体结果
    console.warn('[Media Harvester] collect error:', err);
  }

  const payload = {
    page: { url: location.href, title: document.title, host: location.host },
    frame: { url: location.href, isTop: window.top === window },
    items: [...store.values()]
  };

  // 兜底通道：若 executeScript 拿不到完成值，SW 会再读一次这个全局变量
  try {
    window.__MH_COLLECT__ = payload;
  } catch {
    /* 忽略 */
  }

  return payload;
})();
