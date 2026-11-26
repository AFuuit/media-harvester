/**
 * background/service-worker.js
 * ---------------------------------------------------------------
 * 职责：
 *  1. 扫描编排：向目标标签页（含所有 iframe）注入采集脚本，合并去重
 *  2. 体积探测：对缺少 size 的资源发 HEAD 请求，结果异步回推给弹窗
 *  3. 下载调度：单条 / 批量下载，规范化文件名，data: URL 走 offscreen 转 Blob
 * ---------------------------------------------------------------
 */

const SCAN_CACHE = new Map(); // tabId -> { ts, page, items }

const SIZE_PROBE_LIMIT = 120; // 单次扫描最多探测多少条
const SIZE_PROBE_CONCURRENCY = 6;
const SIZE_PROBE_TIMEOUT = 4000;

const TYPE_DIR = { image: 'images', video: 'videos', audio: 'audio', other: 'others' };

// 个别 CDN 对 HEAD 请求根本不返回响应（实测哔哩哔哩 mcdn 节点），探测只会白等到超时
const NO_HEAD_HOST = /(?:^|\.)bilivideo\.(?:com|cn)$/i;

/* ------------------------------------------------------------------ */
/* 消息路由                                                            */
/* ------------------------------------------------------------------ */
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  // 发往 offscreen 的消息不在这里处理，交给 offscreen/offscreen.js
  if (!msg || msg.target === 'offscreen') return;

  const fail = (err) => sendResponse({ ok: false, error: (err && err.message) || String(err) });

  switch (msg.type) {
    case 'SCAN':
      handleScan(msg.tabId).then(sendResponse).catch(fail);
      return true;

    case 'DOWNLOAD':
      handleDownload(msg.item, msg.options || {}).then(sendResponse).catch(fail);
      return true;

    case 'DOWNLOAD_BATCH':
      handleBatch(msg.items || [], msg.options || {}).then(sendResponse).catch(fail);
      return true;

    default:
      return;
  }
});

/* ------------------------------------------------------------------ */
/* 扫描                                                                */
/* ------------------------------------------------------------------ */
async function handleScan(tabId) {
  if (typeof tabId !== 'number') throw new Error('缺少标签页 ID');

  const tab = await chrome.tabs.get(tabId);
  const url = tab.url || '';

  if (!/^(https?|file):/i.test(url)) {
    throw new Error('当前页面不允许注入脚本（edge:// 内置页、扩展商店页等），请切换到普通网页后重试。');
  }

  const frames = await injectCollector(tabId);
  const seen = new Set();
  const items = [];
  const page = { url, title: tab.title || '', host: hostOf(url) };
  let frameCount = 0;

  for (const frame of frames) {
    const payload = frame && frame.result;
    if (!payload || !Array.isArray(payload.items)) continue;
    frameCount++;
    if (!page.title && payload.page && payload.page.title) page.title = payload.page.title;

    for (const raw of payload.items) {
      if (!raw || !raw.url) continue;
      if (seen.has(raw.url)) continue; // 跨 frame 去重
      seen.add(raw.url);
      items.push({
        ...raw,
        host: page.host,
        frameId: frame.frameId,
        frameUrl: (payload.frame && payload.frame.url) || '',
        inFrame: !!(payload.frame && !payload.frame.isTop)
      });
    }
  }

  items.sort((a, b) => (b.size || 0) - (a.size || 0));

  const record = { ts: Date.now(), page, items, frames: frameCount };
  SCAN_CACHE.set(tabId, record);

  // 体积探测不阻塞扫描结果返回
  probeSizes(tabId, items);

  return { ok: true, page, items, frames: frameCount };
}

/** 注入采集脚本
 *  优先注入「主世界」：哔哩哔哩把播放信息挂在 window.__playinfo__ 上，
 *  隔离世界与页面共享 DOM 但不共享 JS 全局变量，读不到它。
 *  主世界不可用时依次降级：全 frame 隔离世界 → 仅主框架隔离世界。 */
async function injectCollector(tabId) {
  const attempts = [
    { target: { tabId, allFrames: true }, world: 'MAIN' },
    { target: { tabId, allFrames: true }, world: 'ISOLATED' },
    { target: { tabId }, world: 'ISOLATED' }
  ];

  let frames = null;
  let world = 'ISOLATED';
  let lastError = null;

  for (const attempt of attempts) {
    try {
      frames = await chrome.scripting.executeScript({
        target: attempt.target,
        world: attempt.world,
        files: ['content/collector.js'],
        injectImmediately: true
      });
      world = attempt.world;
      break;
    } catch (err) {
      lastError = err;
    }
  }

  if (!frames) throw lastError || new Error('无法在该页面注入采集脚本');

  // 兜底：个别 frame 的完成值可能丢失（如脚本被页面 CSP 干预），改读全局变量
  const missing = frames.filter((f) => !f || !f.result);
  for (const frame of missing) {
    try {
      const [res] = await chrome.scripting.executeScript({
        target: { tabId, frameIds: [frame.frameId] },
        world,
        func: () => window.__MH_COLLECT__ || null
      });
      if (res && res.result) frame.result = res.result;
    } catch {
      /* 忽略该 frame */
    }
  }
  return frames;
}

/* ------------------------------------------------------------------ */
/* 体积探测                                                            */
/* ------------------------------------------------------------------ */
async function probeSizes(tabId, items) {
  const targets = items
    .filter(
      (it) =>
        it.downloadable !== false &&
        !it.size &&
        /^https?:/i.test(it.url) &&
        !NO_HEAD_HOST.test(hostnameOf(it.url))
    )
    .slice(0, SIZE_PROBE_LIMIT);
  if (!targets.length) return;

  let cursor = 0;
  let buffer = [];

  const flush = () => {
    if (!buffer.length) return;
    const sizes = buffer;
    buffer = [];
    const record = SCAN_CACHE.get(tabId);
    if (record) {
      const map = new Map(record.items.map((it) => [it.url, it]));
      for (const s of sizes) {
        const hit = map.get(s.url);
        if (hit) hit.size = s.size;
      }
    }
    broadcast({ type: 'SIZE_UPDATE', sizes });
  };

  const worker = async () => {
    while (cursor < targets.length) {
      const item = targets[cursor++];
      const size = await headSize(item.url);
      if (size) {
        item.size = size;
        buffer.push({ url: item.url, size });
        if (buffer.length >= 8) flush();
      }
    }
  };

  await Promise.all(Array.from({ length: SIZE_PROBE_CONCURRENCY }, worker));
  flush();
}

async function headSize(url) {
  const byHead = await requestSize(url, { method: 'HEAD' });
  if (byHead) return byHead;
  // HEAD 被拒时用 1 字节 Range 读 Content-Range 里的总长度
  return requestSize(url, { method: 'GET', headers: { Range: 'bytes=0-0' } }, true);
}

async function requestSize(url, init, useRange) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SIZE_PROBE_TIMEOUT);
  try {
    const res = await fetch(url, { ...init, signal: controller.signal, credentials: 'include' });
    if (!res.ok) return 0;
    try {
      if (res.body) await res.body.cancel();
    } catch {
      /* 已经读完 / 不可取消 */
    }
    if (useRange) {
      const total = Number((/\/(\d+)\s*$/.exec(res.headers.get('content-range') || '') || [])[1]);
      if (Number.isFinite(total) && total > 0) return total;
    }
    const len = Number(res.headers.get('content-length'));
    return Number.isFinite(len) && len > 0 ? len : 0;
  } catch {
    return 0;
  } finally {
    clearTimeout(timer);
  }
}

/* ------------------------------------------------------------------ */
/* 下载                                                                */
/* ------------------------------------------------------------------ */
async function handleDownload(item, options) {
  if (!item || !item.url) throw new Error('无效的资源地址');
  if (item.downloadable === false) throw new Error(item.note || '该资源不支持直接下载');

  const filename = buildFilename(item, options);
  const originalUrl = item.url;

  // data: URL 先尝试直接在 offscreen 文档里转成 blob: URL（体积更友好、成功率更高）
  if (originalUrl.startsWith('data:')) {
    let blobUrl = '';
    try {
      blobUrl = await dataUrlToBlobUrl(originalUrl);
    } catch {
      blobUrl = '';
    }

    const candidates = blobUrl ? [blobUrl, originalUrl] : [originalUrl];
    let lastError = null;
    for (const candidate of candidates) {
      try {
        const id = await chrome.downloads.download({
          url: candidate,
          filename,
          conflictAction: 'uniquify',
          saveAs: !!options.saveAs
        });
        return { ok: true, id, filename };
      } catch (err) {
        lastError = err;
      }
    }
    throw lastError || new Error('内嵌资源下载失败');
  }

  const id = await chrome.downloads.download({
    url: originalUrl,
    filename,
    conflictAction: 'uniquify',
    saveAs: !!options.saveAs
  });

  return { ok: true, id, filename };
}

async function handleBatch(items, options) {
  const list = items.filter(Boolean);
  const total = list.length;
  let ok = 0;
  let failed = 0;
  const errors = [];

  for (let i = 0; i < list.length; i++) {
    try {
      await handleDownload(list[i], options);
      ok++;
    } catch (err) {
      failed++;
      if (errors.length < 5) errors.push(`${shortName(list[i])}: ${err.message}`);
    }
    broadcast({ type: 'BATCH_PROGRESS', done: i + 1, total, ok, failed });
    // 轻微限速，避免几十个下载同时打满带宽 / 触发源站风控
    await sleep(total > 20 ? 120 : 60);
  }

  return { ok, total, failed, errors };
}

/* ------------------------------------------------------------------ */
/* data: URL -> blob: URL（offscreen 文档）                            */
/* ------------------------------------------------------------------ */
let offscreenReady = null;

async function ensureOffscreen() {
  if (!offscreenReady) {
    offscreenReady = (async () => {
      if (await chrome.offscreen.hasDocument()) return;
      try {
        await chrome.offscreen.createDocument({
          url: 'offscreen/offscreen.html',
          reasons: ['BLOBS'],
          justification: '将页面内 canvas / Blob 产生的 data URL 转换为可下载的 Blob URL'
        });
      } catch (err) {
        // 并发创建时可能已存在，忽略 "single offscreen document" 错误
        if (!/single offscreen document/i.test(String(err && err.message))) throw err;
      }
    })().catch((err) => {
      offscreenReady = null;
      throw err;
    });
  }
  return offscreenReady;
}

async function dataUrlToBlobUrl(dataUrl) {
  await ensureOffscreen();
  const res = await chrome.runtime.sendMessage({ target: 'offscreen', type: 'TO_BLOB_URL', dataUrl });
  if (!res || !res.ok) throw new Error((res && res.error) || 'data URL 转换失败');
  return res.blobUrl;
}

/* ------------------------------------------------------------------ */
/* 文件名                                                              */
/* ------------------------------------------------------------------ */
function buildFilename(item, options) {
  const host = (item.host || hostOf(item.frameUrl || '') || 'page').replace(/^www\./, '');
  const parts = [];
  if (options.folder !== false) {
    parts.push('MediaHarvester', sanitize(host), TYPE_DIR[item.type] || 'others');
  }
  parts.push(sanitize(fileNameOf(item)));
  return parts.join('/');
}

function fileNameOf(item) {
  if (item.name) return item.name;
  const url = item.url;

  if (url.startsWith('data:')) {
    const mimeInUrl = (/^data:([^,]*)/i.exec(url) || [])[1] || '';
    const ext =
      extFromMime(item.mime) ||
      extFromMime(mimeInUrl) ||
      (item.type === 'image' ? 'png' : item.type === 'video' ? 'mp4' : item.type === 'audio' ? 'mp3' : 'bin');
    return `${item.type}-${stamp()}.${ext}`;
  }

  try {
    const u = new URL(url);
    let name = '';
    try {
      name = decodeURIComponent(u.pathname.split('/').filter(Boolean).pop() || '');
    } catch {
      name = u.pathname.split('/').filter(Boolean).pop() || '';
    }
    if (!name) name = u.hostname;

    name = normalizeTrackExt(name, item);

    if (!/\.[a-z0-9]{2,5}$/i.test(name)) {
      const ext = extFromMime(item.mime) || guessExt(url, item.type);
      name = `${name.replace(/\.+$/, '')}.${ext}`;
    }
    return name;
  } catch {
    return `${item.type}-${stamp()}.bin`;
  }
}

/** 哔哩哔哩等站的 .m4s 是 fMP4 分片，换成播放器能直接打开的后缀 */
function normalizeTrackExt(name, item) {
  if (!/\.m4s$/i.test(name)) return name;
  return name.replace(/\.m4s$/i, item.type === 'audio' ? '.m4a' : '.mp4');
}

function extFromMime(mime) {
  if (!mime) return '';
  const m = String(mime).toLowerCase().split(';')[0].trim();
  const table = {
    'image/jpeg': 'jpg',
    'image/png': 'png',
    'image/gif': 'gif',
    'image/webp': 'webp',
    'image/avif': 'avif',
    'image/svg+xml': 'svg',
    'image/bmp': 'bmp',
    'video/mp4': 'mp4',
    'video/webm': 'webm',
    'video/quicktime': 'mov',
    'audio/mpeg': 'mp3',
    'audio/mp4': 'm4a',
    'audio/wav': 'wav',
    'audio/ogg': 'ogg',
    'audio/flac': 'flac'
  };
  if (table[m]) return table[m];
  const sub = m.split('/')[1];
  return sub ? sub.replace(/[^a-z0-9]/g, '').slice(0, 5) : '';
}

function guessExt(url, type) {
  const m = /\.([a-z0-9]{2,5})(?:[?#]|$)/i.exec(url);
  if (m) return m[1].toLowerCase();
  return type === 'image' ? 'jpg' : type === 'video' ? 'mp4' : type === 'audio' ? 'mp3' : 'bin';
}

function sanitize(value) {
  const cleaned = String(value || '')
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
    .replace(/\s+/g, ' ')
    .replace(/^[.\s]+/, '')
    .trim()
    .slice(0, 100);
  return cleaned || 'media';
}

function stamp() {
  return new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
}

function shortName(item) {
  try {
    if (item.url.startsWith('data:')) return `${item.type} (inline)`;
    return new URL(item.url).pathname.split('/').filter(Boolean).pop() || item.url;
  } catch {
    return item.url;
  }
}

/* ------------------------------------------------------------------ */
/* 工具                                                                */
/* ------------------------------------------------------------------ */
function hostOf(url) {
  try {
    return new URL(url).host;
  } catch {
    return '';
  }
}

function hostnameOf(url) {
  try {
    return new URL(url).hostname;
  } catch {
    return '';
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function broadcast(msg) {
  // 弹窗可能已经关闭，忽略发送失败
  try {
    const p = chrome.runtime.sendMessage(msg);
    if (p && typeof p.catch === 'function') p.catch(() => {});
  } catch {
    /* 忽略 */
  }
}

// 标签页关闭 / 刷新时清理缓存
chrome.tabs.onRemoved.addListener((tabId) => SCAN_CACHE.delete(tabId));
chrome.tabs.onUpdated.addListener((tabId, info) => {
  if (info.status === 'loading') SCAN_CACHE.delete(tabId);
});

// 下载被源站拒绝（403 等）时立即告知弹窗，避免"看着下载了其实没落地"
chrome.downloads.onChanged.addListener((delta) => {
  if (!delta.state || delta.state.current !== 'interrupted') return;
  broadcast({
    type: 'DOWNLOAD_ERROR',
    id: delta.id,
    reason: (delta.error && delta.error.current) || '未知原因'
  });
});
