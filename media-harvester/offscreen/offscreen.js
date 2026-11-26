/**
 * offscreen/offscreen.js
 * ---------------------------------------------------------------
 * MV3 的 Service Worker 里没有 URL.createObjectURL，
 * 而 chrome.downloads.download 又不接受 data: URL。
 * 因此用 offscreen document 把 data URL 解码成 Blob，
 * 生成同源的 blob: URL 交给 SW，由 SW 调用下载 API。
 * ---------------------------------------------------------------
 */
const BLOB_TTL = 5 * 60 * 1000; // 5 分钟后自动回收，避免内存泄漏

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.target !== 'offscreen') return;

  if (msg.type === 'TO_BLOB_URL') {
    try {
      sendResponse({ ok: true, blobUrl: toBlobUrl(msg.dataUrl) });
    } catch (err) {
      sendResponse({ ok: false, error: err.message });
    }
    return true;
  }

  if (msg.type === 'REVOKE') {
    try {
      URL.revokeObjectURL(msg.blobUrl);
    } catch {
      /* 忽略 */
    }
    sendResponse({ ok: true });
    return true;
  }
});

function toBlobUrl(dataUrl) {
  if (typeof dataUrl !== 'string' || !dataUrl.startsWith('data:')) {
    throw new Error('不是合法的 data URL');
  }

  // 注意：MIME 可能带参数（如 data:image/svg+xml;charset=utf-8,...），因此第一个捕获组要懒惰匹配
  const matched = /^data:([^,]*?)(;base64)?,([\s\S]*)$/i.exec(dataUrl);
  if (!matched) throw new Error('无法解析 data URL');

  const mime = (matched[1] || 'application/octet-stream').split(';')[0].trim() || 'application/octet-stream';
  const isBase64 = !!matched[2];
  const body = matched[3];

  let bytes;
  if (isBase64) {
    const binary = atob(body);
    bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  } else {
    bytes = new TextEncoder().encode(decodeURIComponent(body));
  }

  const blobUrl = URL.createObjectURL(new Blob([bytes], { type: mime }));
  setTimeout(() => {
    try {
      URL.revokeObjectURL(blobUrl);
    } catch {
      /* 页面可能已销毁 */
    }
  }, BLOB_TTL);

  return blobUrl;
}
