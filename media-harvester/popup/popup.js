'use strict';

/* ==================================================================
 * popup.js — 弹窗视图层
 * 只负责：请求扫描、渲染分类列表、触发下载、展示进度
 * ================================================================== */

const $ = (selector, root = document) => root.querySelector(selector);

const state = {
  tabId: null,
  page: null,
  items: [],
  filter: 'all',
  query: '',
  hideSmall: true,
  selected: new Set(),
  busy: false,
  bili: null
};

const MAX_RENDER = 300; // 单次最多渲染多少张卡片，避免超大页面卡顿

const TYPE_BADGE = { image: 'IMG', video: 'VID', audio: 'AUD', other: 'FILE' };

const GLYPH = {
  image:
    '<svg class="glyph" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><rect x="3" y="4.5" width="18" height="15" rx="2.5"/><circle cx="9" cy="10" r="1.6"/><path d="m4.5 17.5 4.4-4.4a2 2 0 0 1 2.8 0l4.8 4.8"/></svg>',
  video:
    '<svg class="glyph" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><rect x="2.5" y="5" width="13.5" height="14" rx="2.5"/><path d="m16 10.5 5-2.6v8.2l-5-2.6z"/></svg>',
  audio:
    '<svg class="glyph" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M9 18V7.5l9-2V16"/><circle cx="6.6" cy="18" r="2.4"/><circle cx="15.6" cy="16" r="2.4"/></svg>',
  other:
    '<svg class="glyph" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M13.5 3.5H7a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V9z"/><path d="M13.5 3.5V9H19"/></svg>'
};

const PLAY_ICON = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M8 5.5v13l11-6.5z"/></svg>';

const DOWNLOAD_ICON =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 4.5v10m0 0 3.4-3.4M12 14.5 8.6 11.1M5 18.5h14"/></svg>';

const DONE_ICON =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="m5 12.5 4.5 4.5L19 7"/></svg>';

/** url -> 卡片 DOM，避免用超长 URL 拼选择器 */
const cardNodes = new Map();
/** url -> 副标题节点，用于体积探测结果的增量刷新 */
const subNodes = new Map();

/* ==================================================================
 * 启动
 * ================================================================== */
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', boot);
} else {
  boot();
}

async function boot() {
  bindUI();

  const stored = await chrome.storage.local.get({ hideSmall: true });
  state.hideSmall = stored.hideSmall;
  $('#hideSmall').checked = state.hideSmall;

  await scan();
}

function bindUI() {
  $('#filters').addEventListener('click', (e) => {
    const chip = e.target.closest('.chip');
    if (!chip) return;
    state.filter = chip.dataset.filter;
    document.querySelectorAll('.chip').forEach((c) => c.classList.toggle('is-active', c === chip));
    render();
  });

  let timer = 0;
  $('#search').addEventListener('input', (e) => {
    clearTimeout(timer);
    const value = e.target.value.trim().toLowerCase();
    timer = setTimeout(() => {
      state.query = value;
      render();
    }, 130);
  });

  $('#hideSmall').addEventListener('change', (e) => {
    state.hideSmall = e.target.checked;
    chrome.storage.local.set({ hideSmall: state.hideSmall });
    render();
  });

  $('#selectAll').addEventListener('change', (e) => {
    const list = visibleItems();
    if (e.target.checked) list.forEach((it) => state.selected.add(it.url));
    else list.forEach((it) => state.selected.delete(it.url));
    syncSelectionUI();
  });

  $('#rescan').addEventListener('click', async () => {
    const btn = $('#rescan');
    btn.classList.add('spin');
    await scan();
    setTimeout(() => btn.classList.remove('spin'), 400);
  });

  $('#download').addEventListener('click', downloadBatch);
  $('#copy').addEventListener('click', copyLinks);

  $('#biliPair').addEventListener('click', downloadBiliPair);
  $('#biliCmd').addEventListener('click', copyMergeCommand);

  // Service Worker 推送的进度 / 体积更新
  chrome.runtime.onMessage.addListener((msg) => {
    if (!msg) return;
    if (msg.type === 'SIZE_UPDATE') applySizes(msg.sizes || []);
    if (msg.type === 'BATCH_PROGRESS') updateProgress(msg);
    if (msg.type === 'DOWNLOAD_ERROR') {
      setStatus(`下载中断：${msg.reason}（可在卡片上双击用新标签页打开，或右键另存为）`, true);
    }
  });
}

/* ==================================================================
 * 扫描
 * ================================================================== */
async function scan() {
  setStatus('正在解析当前页面…');
  state.busy = true;
  state.items = [];
  state.selected.clear();
  $('#selectAll').checked = false;
  $('#list').innerHTML = '';
  cardNodes.clear();
  subNodes.clear();
  updateDownloadLabel(0);

  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab) throw new Error('未找到活动标签页');
    state.tabId = tab.id;

    $('#pageHost').textContent = hostOf(tab.url || '') || '本地页面';
    $('#pageHost').title = tab.url || '';

    const res = await chrome.runtime.sendMessage({ type: 'SCAN', tabId: tab.id });
    if (!res || !res.ok) throw new Error((res && res.error) || '解析失败');

    state.page = res.page;
    state.items = res.items || [];
    state.busy = false;
    render();
  } catch (err) {
    state.busy = false;
    renderError(err.message);
  }
}

/* ==================================================================
 * 过滤与计数
 * ================================================================== */
function visibleItems() {
  const q = state.query;
  return state.items.filter((it) => {
    if (state.filter !== 'all' && it.type !== state.filter) return false;

    // 过滤 1×1 追踪像素、小图标
    if (state.hideSmall && it.type === 'image' && it.width && it.height) {
      if (it.width <= 64 && it.height <= 64) return false;
    }

    if (q) {
      const hay = `${it.url} ${it.name || ''} ${it.alt || ''}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

function countByType() {
  const counts = { all: state.items.length, image: 0, video: 0, audio: 0, other: 0 };
  state.items.forEach((it) => {
    counts[it.type] = (counts[it.type] || 0) + 1;
  });
  return counts;
}

function renderCounts() {
  const counts = countByType();
  document.querySelectorAll('.chip').forEach((chip) => {
    const b = chip.querySelector('b');
    if (b) b.textContent = counts[chip.dataset.filter] || 0;
  });
}

function describeCounts() {
  const c = countByType();
  return `共 ${c.all} 项 · 图片 ${c.image} · 视频 ${c.video} · 音频 ${c.audio} · 其他 ${c.other}`;
}

/* ==================================================================
 * 渲染
 * ================================================================== */
function render() {
  renderCounts();

  const list = $('#list');
  const items = visibleItems();
  list.innerHTML = '';
  cardNodes.clear();
  subNodes.clear();

  if (!state.items.length) {
    list.appendChild(emptyBlock());
  } else if (!items.length) {
    list.appendChild(
      emptyBlock('当前筛选条件下没有资源', '试试切换分类、清空搜索词，或关闭「隐藏小图」。')
    );
  } else {
    const frag = document.createDocumentFragment();
    items.slice(0, MAX_RENDER).forEach((it) => frag.appendChild(buildCard(it)));
    list.appendChild(frag);

    if (items.length > MAX_RENDER) {
      const more = document.createElement('div');
      more.className = 'empty';
      const small = document.createElement('small');
      small.textContent = `仅展示前 ${MAX_RENDER} 项，共 ${items.length} 项，可用搜索缩小范围。`;
      more.appendChild(small);
      list.appendChild(more);
    }
  }

  syncSelectionUI(items.length);
  renderBiliBar();
  if (!state.busy) {
    setStatus(state.items.length ? describeCounts() : '未发现媒体资源，滚动页面后再试试重新扫描');
  }
}

function buildCard(item) {
  const card = document.createElement('div');
  card.className = 'card' + (state.selected.has(item.url) ? ' is-sel' : '');
  card.dataset.type = item.type;
  card.title = [
    prettyName(item),
    item.width && item.height ? `${item.width}×${item.height}` : '',
    item.size ? formatSize(item.size) : '',
    item.note || '',
    item.url.startsWith('data:') ? '内嵌资源（data URL）' : item.url
  ]
    .filter(Boolean)
    .join(' · ');

  /* ---- 缩略图 ---- */
  const thumb = document.createElement('div');
  thumb.className = 'thumb';

  const previewUrl = item.type === 'image' ? item.url : item.type === 'video' ? item.poster : '';

  if (previewUrl) {
    const img = document.createElement('img');
    img.loading = 'lazy';
    img.referrerPolicy = 'no-referrer';
    img.alt = item.alt || '';
    img.src = previewUrl;
    img.addEventListener('error', () => {
      img.remove();
      thumb.classList.add('is-blank');
      thumb.innerHTML = GLYPH[item.type] || GLYPH.other;
    });
    thumb.appendChild(img);
  } else {
    thumb.classList.add('is-blank');
    // 视频占位卡已经有播放角标，不再叠加同类图标，避免视觉打架
    if (item.type !== 'video') thumb.innerHTML = GLYPH[item.type] || GLYPH.other;
  }
  card.appendChild(thumb);

  if (item.type === 'video') {
    const play = document.createElement('div');
    play.className = 'play';
    play.innerHTML = PLAY_ICON;
    card.appendChild(play);
  }

  const badge = document.createElement('span');
  badge.className = 'badge';
  badge.textContent = TYPE_BADGE[item.type] || 'FILE';
  card.appendChild(badge);

  const pick = document.createElement('input');
  pick.type = 'checkbox';
  pick.className = 'pick';
  pick.checked = state.selected.has(item.url);
  pick.addEventListener('click', (e) => e.stopPropagation());
  pick.addEventListener('change', () => {
    toggleSelect(item.url, pick.checked);
  });
  card.appendChild(pick);

  /* ---- 信息条 ---- */
  const sheet = document.createElement('div');
  sheet.className = 'sheet';

  const name = document.createElement('span');
  name.className = 'name';
  name.textContent = displayName(item);
  sheet.appendChild(name);

  const sub = document.createElement('span');
  sub.className = 'sub';
  sub.textContent = subtitle(item);
  sheet.appendChild(sub);
  subNodes.set(item.url, sub);

  card.appendChild(sheet);

  /* ---- 单条下载 ---- */
  const btn = document.createElement('button');
  btn.className = 'dl';
  btn.title = '下载此文件';
  btn.innerHTML = DOWNLOAD_ICON;
  btn.addEventListener('click', async (e) => {
    e.stopPropagation();
    if (item.downloadable === false) {
      toast(item.note || '该资源不支持直接下载');
      return;
    }
    btn.disabled = true;
    const res = await chrome.runtime.sendMessage({
      type: 'DOWNLOAD',
      item,
      options: { folder: true }
    });
    if (res && res.ok) {
      btn.classList.add('is-done');
      btn.innerHTML = DONE_ICON;
      setStatus(`已开始下载 ${prettyName(item)}`);
    } else {
      btn.disabled = false;
      setStatus(`下载失败：${(res && res.error) || '未知错误'}`, true);
      toast('下载失败，可右键「链接另存为」重试');
    }
  });
  card.appendChild(btn);

  /* ---- 交互 ---- */
  card.addEventListener('click', () => {
    const next = !state.selected.has(item.url);
    toggleSelect(item.url, next);
    pick.checked = next;
  });

  card.addEventListener('dblclick', async (e) => {
    e.preventDefault();
    try {
      await chrome.tabs.create({ url: item.url });
    } catch {
      toast('该资源无法在新标签页中打开');
    }
  });

  cardNodes.set(item.url, card);
  return card;
}

function subtitle(item) {
  const bits = [];
  if (item.width && item.height) bits.push(`${item.width}×${item.height}`);
  if (item.size) bits.push(formatSize(item.size));
  if (item.stream) bits.push('流媒体');
  if (item.inFrame) bits.push('iframe');
  if (!bits.length) bits.push(item.downloadable === false ? '仅页内可用' : '大小未知');
  return bits.join(' · ');
}

/* 只更新选中态，避免整表重绘导致缩略图闪烁 */
function syncSelectionUI(visibleCount) {
  const total = typeof visibleCount === 'number' ? visibleCount : visibleItems().length;
  cardNodes.forEach((card, url) => {
    const on = state.selected.has(url);
    card.classList.toggle('is-sel', on);
    const pick = card.querySelector('.pick');
    if (pick && pick.checked !== on) pick.checked = on;
  });

  const visible = visibleItems();
  const selectedVisible = visible.filter((it) => state.selected.has(it.url)).length;

  $('#selHint').textContent = state.selected.size ? `已选 ${state.selected.size}` : '';
  $('#selectAll').checked = visible.length > 0 && selectedVisible === visible.length;
  updateDownloadLabel(total);
}

function toggleSelect(url, on) {
  if (on) state.selected.add(url);
  else state.selected.delete(url);
  syncSelectionUI();
}

function updateDownloadLabel(visibleCount) {
  const count = state.selected.size || visibleCount || 0;
  $('#downloadLabel').textContent = count ? `批量下载 (${count})` : '批量下载';
  $('#download').disabled = !count || state.busy;
}

function emptyBlock(title, hint) {
  const box = document.createElement('div');
  box.className = 'empty';

  if (!title) {
    const big = document.createElement('div');
    big.className = 'big';
    big.textContent = '🗂';
    const p = document.createElement('p');
    p.textContent = '这个页面上没有找到可提取的媒体资源';
    const small = document.createElement('small');
    small.textContent =
      '可能原因：内容由 Canvas / 加密流媒体渲染、资源需要登录后才加载，或页面为 edge:// 受限协议。';
    box.append(big, p, small);
    return box;
  }

  const p = document.createElement('p');
  p.textContent = title;
  const small = document.createElement('small');
  small.textContent = hint || '';
  box.append(p, small);
  return box;
}

function renderError(message) {
  const list = $('#list');
  list.innerHTML = '';
  cardNodes.clear();
  subNodes.clear();

  const box = document.createElement('div');
  box.className = 'empty';
  const big = document.createElement('div');
  big.className = 'big';
  big.textContent = '⚠️';
  const p = document.createElement('p');
  p.textContent = message || '无法解析该页面';
  const small = document.createElement('small');
  small.textContent = '请在普通网页（http / https）中使用，然后点击右上角按钮重新扫描。';
  box.append(big, p, small);
  list.appendChild(box);

  renderCounts();
  setStatus('解析失败', true);
  updateDownloadLabel(0);
}

/* ==================================================================
 * 哔哩哔哩音画配对
 * B 站 DASH 把画面与音轨拆成两条 m4s，逐个下完还得合并，
 * 这里直接挑出「最高画质 + 最高音质」并给出 ffmpeg 命令。
 * ================================================================== */
const BILI_MEDIA_HOST = /(?:^|\.)bilivideo\.(?:com|cn)$/i;

function biliPick() {
  // 以采集层打的 bili 标记为准：部分轨道走第三方回源 CDN，主机名不是 bilivideo
  const pool = state.items.filter(
    (it) => it.downloadable !== false && (it.bili || BILI_MEDIA_HOST.test(hostnameOf(it.url)))
  );
  const video = pool.filter((it) => it.type === 'video');
  if (!video.length) return null;
  const audio = pool.filter((it) => it.type === 'audio');
  const better = (a, b) =>
    (b.rank || b.qn || 0) - (a.rank || a.qn || 0) || (b.height || 0) - (a.height || 0) || (b.size || 0) - (a.size || 0);
  return {
    video: video.slice().sort(better)[0],
    audio: audio.length ? audio.slice().sort(better)[0] : null,
    videoCount: video.length,
    audioCount: audio.length
  };
}

function renderBiliBar() {
  const bar = $('#biliBar');
  const pick = biliPick();
  state.bili = pick;
  if (!pick) {
    bar.hidden = true;
    return;
  }

  bar.hidden = false;
  $('#biliTitle').textContent = `哔哩哔哩 DASH：${pick.videoCount} 条视轨${
    pick.audioCount ? ` / ${pick.audioCount} 条音轨` : '（未找到音轨）'
  }`;

  const parts = [`画面 ${trackLabel(pick.video)}`];
  if (pick.audio) parts.push(`音轨 ${trackLabel(pick.audio)}`);
  $('#biliHint').textContent = `${parts.join(' + ')}· 音画分离，需合成`;
}

function trackLabel(item) {
  const note = String(item.note || '').split('·')[0].trim();
  if (note) return note;
  if (item.height) return `${item.height}P`;
  return item.type === 'audio' ? '音轨' : '视频';
}

/** 与 service-worker 的 buildFilename 保持一致 */
function downloadDir() {
  const host = ((state.page && state.page.host) || hostOf(state.items[0] ? state.items[0].url : '') || 'page').replace(
    /^www\./,
    ''
  );
  return `MediaHarvester/${sanitizeName(host)}`;
}

function fileNameFor(item) {
  if (item.name) return sanitizeName(item.name);
  try {
    const last = decodeURIComponent(new URL(item.url).pathname.split('/').filter(Boolean).pop() || 'media');
    return sanitizeName(last.replace(/\.m4s$/i, item.type === 'audio' ? '.m4a' : '.mp4'));
  } catch {
    return 'media';
  }
}

function sanitizeName(value) {
  return (
    String(value || '')
      .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
      .replace(/\s+/g, ' ')
      .replace(/^[.\s]+/, '')
      .trim()
      .slice(0, 100) || 'media'
  );
}

function mergeCommand() {
  const pick = state.bili;
  if (!pick || !pick.video) return '';
  const dir = downloadDir();
  const videoPath = `${dir}/videos/${fileNameFor(pick.video)}`;
  if (!pick.audio) return `# 只找到视轨，无音轨可合成：${videoPath}`;
  const audioPath = `${dir}/audio/${fileNameFor(pick.audio)}`;
  const out = `${dir}/videos/${fileNameFor(pick.video).replace(/\.[^.]+$/, '')}-merged.mp4`;
  return `ffmpeg -i "${videoPath}" -i "${audioPath}" -c copy "${out}"`;
}

async function downloadBiliPair() {
  const pick = state.bili;
  if (!pick || !pick.video || state.busy) return;

  const list = [pick.video, pick.audio].filter(Boolean);
  state.selected.clear();
  list.forEach((it) => state.selected.add(it.url));
  await downloadBatch();

  setStatus(
    pick.audio
      ? '音轨与画面已分别下载，用「复制合成命令」可一键取得 ffmpeg 命令'
      : '已下载视轨（该视频未提供独立音轨）'
  );
}

async function copyMergeCommand() {
  const cmd = mergeCommand();
  if (!cmd) {
    toast('当前页面没有可用的 B 站音视频轨道');
    return;
  }
  try {
    await navigator.clipboard.writeText(cmd);
    toast(cmd.startsWith('#') ? cmd.slice(2) : '已复制 ffmpeg 合成命令');
  } catch {
    toast('复制失败，请检查剪贴板权限');
  }
}

/* ==================================================================
 * 下载
 * ================================================================== */
function selectedOrVisible() {
  const pool = state.selected.size
    ? state.items.filter((it) => state.selected.has(it.url))
    : visibleItems();
  return { pool, list: pool.filter((it) => it.downloadable !== false) };
}

async function downloadBatch() {
  if (state.busy) return;

  const { pool, list } = selectedOrVisible();
  if (!list.length) {
    // 区分「筛完是空的」和「看着有但都存不下来」，后者把具体原因说清楚
    if (!pool.length) {
      toast('当前筛选下没有资源，换个分类或重新扫描试试');
    } else {
      const blocked = pool.find((it) => it.downloadable === false) || pool[0];
      let reason = blocked.note || '这些资源不支持直接下载';
      if (/(?:^|\.)bilibili\.com$/i.test((state.page && state.page.host) || '')) {
        reason += '；先点一下播放，再点「重新扫描」';
      }
      setStatus(reason, true);
      toast(reason);
    }
    return;
  }

  state.busy = true;
  updateDownloadLabel(list.length);
  showProgress(0);
  setStatus(`准备下载 ${list.length} 个文件…`);

  try {
    const res = await chrome.runtime.sendMessage({
      type: 'DOWNLOAD_BATCH',
      items: list,
      options: { folder: true }
    });

    if (!res || typeof res.total !== 'number') {
      throw new Error((res && res.error) || '批量下载失败');
    }

    const failed = res.failed || 0;
    setStatus(`已提交 ${res.ok}/${res.total} 项下载${failed ? `，${failed} 项失败` : ''}`, failed > 0);
    toast(failed ? `${res.ok} 项已开始下载，${failed} 项失败` : `已开始下载 ${res.ok} 个文件`);
    if (failed && res.errors && res.errors.length) console.warn('[Media Harvester]', res.errors);
  } catch (err) {
    setStatus(`批量下载失败：${err.message}`, true);
  } finally {
    state.busy = false;
    hideProgress();
    updateDownloadLabel(visibleItems().length);
  }
}

function updateProgress(msg) {
  const total = msg.total || 1;
  showProgress((msg.done / total) * 100);
  if (!state.busy) {
    state.busy = true;
    updateDownloadLabel(total);
  }
  setStatus(`正在下载 ${msg.done}/${msg.total}${msg.failed ? `（失败 ${msg.failed}）` : ''}`);
}

async function copyLinks() {
  const list = state.selected.size
    ? state.items.filter((it) => state.selected.has(it.url))
    : visibleItems();
  if (!list.length) {
    toast('没有可复制的链接');
    return;
  }
  try {
    await navigator.clipboard.writeText(list.map((it) => it.url).join('\n'));
    toast(`已复制 ${list.length} 条链接`);
  } catch {
    toast('复制失败，请检查剪贴板权限');
  }
}

/* ==================================================================
 * 体积探测结果增量刷新
 * ================================================================== */
function applySizes(sizes) {
  const index = new Map(state.items.map((it) => [it.url, it]));
  let touched = false;

  for (const entry of sizes) {
    const item = index.get(entry.url);
    if (!item) continue;
    if (!item.size) {
      item.size = entry.size;
      touched = true;
    }
    const node = subNodes.get(entry.url);
    if (node) node.textContent = subtitle(item);
  }

  if (touched) renderCounts();
}

/* ==================================================================
 * 小工具
 * ================================================================== */
function setStatus(text, isError) {
  const el = $('#status');
  el.textContent = text;
  el.classList.toggle('is-error', !!isError);
}

function showProgress(percent) {
  const bar = $('#progress');
  bar.classList.add('is-on');
  bar.firstElementChild.style.width = `${Math.min(100, Math.max(0, percent))}%`;
}

function hideProgress() {
  const bar = $('#progress');
  bar.firstElementChild.style.width = '100%';
  setTimeout(() => {
    bar.classList.remove('is-on');
    bar.firstElementChild.style.width = '0%';
  }, 700);
}

/** 卡片主标题：B 站轨道优先显示清晰度标签，否则用文件名 */
function displayName(item) {
  if (item.tag) return item.type === 'audio' ? `音轨 · ${item.tag}` : item.tag;
  return prettyName(item);
}

function prettyName(item) {
  if (item.name) return item.name;
  const url = item.url;
  if (url.startsWith('data:')) return `内嵌${TYPE_BADGE[item.type] || '资源'}`;
  try {
    const u = new URL(url);
    let last = u.pathname.split('/').filter(Boolean).pop() || '';
    try {
      last = decodeURIComponent(last);
    } catch {
      /* 保留原始值 */
    }
    return last || u.hostname;
  } catch {
    return 'media';
  }
}

function formatSize(bytes) {
  if (!bytes) return '';
  const units = ['B', 'KB', 'MB', 'GB'];
  let value = bytes;
  let i = 0;
  while (value >= 1024 && i < units.length - 1) {
    value /= 1024;
    i++;
  }
  return `${value >= 10 || i === 0 ? Math.round(value) : value.toFixed(1)} ${units[i]}`;
}

function hostOf(url) {
  try {
    return new URL(url).host;
  } catch {
    return '';
  }
}

/** 主机名（不含端口），用于域名判断 */
function hostnameOf(url) {
  try {
    return new URL(url).hostname;
  } catch {
    return '';
  }
}

let toastTimer = 0;
function toast(text) {
  let el = document.querySelector('.toast');
  if (!el) {
    el = document.createElement('div');
    el.className = 'toast';
    document.body.appendChild(el);
  }
  el.textContent = text;
  requestAnimationFrame(() => el.classList.add('is-on'));
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('is-on'), 2200);
}
