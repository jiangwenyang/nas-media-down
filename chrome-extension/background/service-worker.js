/**
 * Chrome MV3 后台 Service Worker：
 * - 被动嗅探页面中的视频流（HLS/DASH/MP4 等）并按标签页缓存
 * - 更新扩展图标角标，直观提示当前页面可下载状态
 * - 提供右键菜单（页面/链接/视频）一键发送到 NAS 下载
 */

import { ApiError, NasApiClient } from '../shared/api.js';
import { syncPageCookiesToServer } from '../shared/cookies.js';
import {
  buildPlaylistJobPayload,
  buildVideoJobPayload,
  classifyMediaRequest,
  extractUrl,
  guessMediaTitle,
  isDirectMediaUrl,
  matchVideoPlatform,
} from '../shared/media.js';
import { DEFAULT_PREFS, getActiveServer, loadState, patchServer } from '../shared/storage.js';

const MAX_ITEMS_PER_TAB = 40;
const SESSION_PREFIX = 'nmd_tab_media_';

const CONTEXT_MENU_IDS = {
  PAGE: 'nmd-send-page',
  LINK: 'nmd-send-link',
  MEDIA: 'nmd-send-media',
  SYNC_COOKIE: 'nmd-sync-cookie',
};

/** @type {Map<number, Map<string, any>>} */
const memoryTabMedia = new Map();
/** @type {Map<number, string>} */
const tabOrigins = new Map();

let cachedPrefs = { ...DEFAULT_PREFS };
/** @type {Set<string>} */
let cachedServerOrigins = new Set();

async function syncSettingsCache() {
  const state = await loadState();
  cachedPrefs = state.prefs;
  const origins = new Set();
  for (const srv of state.servers) {
    try {
      origins.add(new URL(srv.url).origin);
    } catch {
      // ignore
    }
  }
  cachedServerOrigins = origins;
}

function sessionKey(tabId) {
  return `${SESSION_PREFIX}${tabId}`;
}

async function getTabMediaMap(tabId) {
  let map = memoryTabMedia.get(tabId);
  if (map) return map;
  map = new Map();
  try {
    const stored = await chrome.storage.session.get(sessionKey(tabId));
    const list = stored?.[sessionKey(tabId)];
    if (Array.isArray(list)) {
      for (const item of list) {
        if (item?.url) map.set(item.url, item);
      }
    }
  } catch {
    // storage.session unavailable
  }
  memoryTabMedia.set(tabId, map);
  return map;
}

async function persistTabMedia(tabId, map) {
  const list = sortMediaList([...map.values()]).slice(0, MAX_ITEMS_PER_TAB);
  const trimmed = new Map(list.map((item) => [item.url, item]));
  memoryTabMedia.set(tabId, trimmed);
  try {
    await chrome.storage.session.set({ [sessionKey(tabId)]: list });
  } catch {
    // ignore quota/session errors
  }
  return list;
}

function kindPriority(kind) {
  switch (kind) {
    case 'HLS':
      return 4;
    case 'DASH':
      return 3;
    case 'MP4':
    case 'MKV':
    case 'WEBM':
    case 'MOV':
    case 'FLV':
      return 2;
    case 'EMBED':
      return 2;
    default:
      return 1;
  }
}

function sortMediaList(items) {
  return items.sort((a, b) => {
    const prioDiff = kindPriority(b.kind) - kindPriority(a.kind);
    if (prioDiff !== 0) return prioDiff;
    return (b.detectedAt || 0) - (a.detectedAt || 0);
  });
}

async function updateTabBadge(tabId, tabUrl = null) {
  if (tabId < 0) return;
  try {
    const map = await getTabMediaMap(tabId);
    const count = map.size;
    if (count > 0 && cachedPrefs.enableSniffer) {
      await chrome.action.setBadgeText({
        tabId,
        text: count > 99 ? '99+' : String(count),
      });
      await chrome.action.setBadgeBackgroundColor({ tabId, color: '#0284c7' });
      await chrome.action.setBadgeTextColor({ tabId, color: '#f8fafc' });
      return;
    }

    let url = tabUrl;
    if (!url) {
      const tab = await chrome.tabs.get(tabId).catch(() => null);
      url = tab?.url || '';
    }
    const platform = matchVideoPlatform(url);
    if (platform.matched) {
      await chrome.action.setBadgeText({ tabId, text: '▶' });
      await chrome.action.setBadgeBackgroundColor({ tabId, color: '#0891b2' });
      await chrome.action.setBadgeTextColor({ tabId, color: '#f8fafc' });
    } else {
      await chrome.action.setBadgeText({ tabId, text: '' });
    }
  } catch {
    // tab may have closed
  }
}

async function recordMediaItem(tabId, item) {
  if (tabId < 0 || !item?.url) return;
  const map = await getTabMediaMap(tabId);
  const prev = map.get(item.url);
  const rawPoster = item.poster || prev?.poster || null;
  // session 存储空间有限，仅持久化 http(s) 封面地址（首帧 dataURL 由弹窗实时扫描获取）
  const persistablePoster =
    typeof rawPoster === 'string' && /^https?:\/\//i.test(rawPoster) ? rawPoster : null;
  const merged = {
    url: item.url,
    kind: item.kind || prev?.kind || 'VIDEO',
    size: item.size ?? prev?.size ?? null,
    source: item.source || prev?.source || 'network',
    title: item.title || prev?.title || '',
    poster: persistablePoster,
    duration: item.duration ?? prev?.duration ?? null,
    resolution: item.resolution || prev?.resolution || null,
    referer: item.referer || prev?.referer || null,
    detectedAt: prev?.detectedAt || Date.now(),
  };
  map.set(item.url, merged);
  await persistTabMedia(tabId, map);
  await updateTabBadge(tabId);
}

async function clearTabMedia(tabId) {
  memoryTabMedia.delete(tabId);
  try {
    await chrome.storage.session.remove(sessionKey(tabId));
  } catch {
    // ignore
  }
  await updateTabBadge(tabId);
}

function isServerUrl(url) {
  if (cachedServerOrigins.size === 0) return false;
  try {
    return cachedServerOrigins.has(new URL(url).origin);
  } catch {
    return false;
  }
}

// ------------------------------------------------------------------ webRequest

chrome.webRequest.onBeforeRequest.addListener(
  (details) => {
    if (!cachedPrefs.enableSniffer || details.tabId < 0) return;
    if (details.initiator && details.initiator.startsWith('chrome-extension://')) return;
    if (isServerUrl(details.url)) return;

    const classified = classifyMediaRequest({ url: details.url });
    if (!classified) return;

    void recordMediaItem(details.tabId, {
      ...classified,
      referer: details.documentUrl || (details.initiator && /^https?:\/\//i.test(details.initiator) ? `${details.initiator}/` : null),
      source: 'network',
    });
  },
  { urls: ['http://*/*', 'https://*/*'] },
);

const onBeforeSendHeadersHandler = (details) => {
  if (!cachedPrefs.enableSniffer || details.tabId < 0) return;
  if (details.initiator && details.initiator.startsWith('chrome-extension://')) return;
  if (isServerUrl(details.url)) return;

  const headers = details.requestHeaders || [];
  let referer = null;
  for (const header of headers) {
    if ((header.name || '').toLowerCase() === 'referer' && header.value) {
      referer = header.value;
      break;
    }
  }
  if (!referer) return;

  // 若该 URL 已被嗅探或按扩展名命中流媒体，补充其真实 Referer
  const classified = classifyMediaRequest({ url: details.url });
  const existingMap = memoryTabMedia.get(details.tabId);
  if (classified || existingMap?.has(details.url)) {
    void recordMediaItem(details.tabId, {
      ...(classified || { url: details.url }),
      referer,
      source: 'network',
    });
  }
};

try {
  chrome.webRequest.onBeforeSendHeaders.addListener(
    onBeforeSendHeadersHandler,
    { urls: ['http://*/*', 'https://*/*'] },
    ['requestHeaders', 'extraHeaders'],
  );
} catch {
  chrome.webRequest.onBeforeSendHeaders.addListener(
    onBeforeSendHeadersHandler,
    { urls: ['http://*/*', 'https://*/*'] },
    ['requestHeaders'],
  );
}

chrome.webRequest.onHeadersReceived.addListener(
  (details) => {
    if (!cachedPrefs.enableSniffer || details.tabId < 0) return;
    if (details.initiator && details.initiator.startsWith('chrome-extension://')) return;
    if (details.statusCode < 200 || details.statusCode >= 400) return;
    if (isServerUrl(details.url)) return;

    const headers = details.responseHeaders || [];
    let contentType = '';
    let contentLength = null;
    for (const header of headers) {
      const name = (header.name || '').toLowerCase();
      if (name === 'content-type' && header.value) {
        contentType = header.value;
      } else if (name === 'content-length' && header.value) {
        const parsed = Number.parseInt(header.value, 10);
        if (Number.isFinite(parsed) && parsed > 0) contentLength = parsed;
      }
    }

    const classified = classifyMediaRequest({
      url: details.url,
      contentType,
      contentLength,
    });
    if (!classified) return;

    void recordMediaItem(details.tabId, {
      ...classified,
      source: 'network',
    });
  },
  { urls: ['http://*/*', 'https://*/*'] },
  ['responseHeaders'],
);

// ------------------------------------------------------------------ tabs

chrome.tabs.onRemoved.addListener((tabId) => {
  tabOrigins.delete(tabId);
  memoryTabMedia.delete(tabId);
  void chrome.storage.session.remove(sessionKey(tabId)).catch(() => {});
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.url) {
    const prevBase = tabOrigins.get(tabId);
    const nextBase = changeInfo.url.split('#')[0];
    if (prevBase && prevBase !== nextBase) {
      void clearTabMedia(tabId);
    }
    tabOrigins.set(tabId, nextBase);
    void updateTabBadge(tabId, changeInfo.url);
  } else if (changeInfo.status === 'complete' && tab?.url) {
    tabOrigins.set(tabId, tab.url.split('#')[0]);
    void updateTabBadge(tabId, tab.url);
  }
});

// ------------------------------------------------------------------ notifications

async function notify(title, message) {
  if (!cachedPrefs.showNotifications) return;
  try {
    await chrome.notifications.create({
      type: 'basic',
      iconUrl: chrome.runtime.getURL('icons/icon128.png'),
      title,
      message,
    });
  } catch {
    // ignore notification permission errors
  }
}

// ------------------------------------------------------------------ quick send

/**
 * 一键发送到当前配置的 NAS 服务器。
 * 直接媒体流（m3u8/mpd/mp4）直接建单；网页地址优先调用服务端探测再建单。
 */
async function quickSendToNas({ url, title = '', directOnly = false, referer = null }) {
  const cleaned = extractUrl(url);
  if (!cleaned) {
    return { ok: false, error: '未检测到有效的 http/https 链接' };
  }

  const server = await getActiveServer();
  if (!server) {
    return { ok: false, error: '请先在扩展中配置 NAS 服务器地址', needsSetup: true };
  }
  if (!server.token) {
    return { ok: false, error: '请先登录 NAS 服务器后再发送下载', needsAuth: true };
  }

  const client = new NasApiClient(server.url, server.token);
  const userAgent = typeof navigator !== 'undefined' ? navigator.userAgent : null;
  const cleanReferer = referer && /^https?:\/\//i.test(referer) ? referer : null;

  try {
    // 直接媒体流（HLS / DASH / MP4）直接提交任务，无需等待耗时的 yt-dlp 探测
    if (directOnly || isDirectMediaUrl(cleaned)) {
      const jobTitle = guessMediaTitle(cleaned, title);
      const res = await client.createJob(
        buildVideoJobPayload({
          url: cleaned,
          title: jobTitle,
          referer: cleanReferer,
          userAgent,
        }),
      );
      return {
        ok: true,
        jobId: res.job_id,
        itemCount: res.item_count,
        title: jobTitle,
      };
    }

    // 网页链接先探测元数据与播放列表
    const probed = await client.probe(cleaned, { referer: cleanReferer, userAgent });
    if (probed.kind === 'video' && probed.video) {
      const res = await client.createJob(
        buildVideoJobPayload({
          url: cleaned,
          title: probed.video.title || title,
          duration: probed.video.duration,
          thumbnail: probed.video.thumbnail,
          referer: cleanReferer,
          userAgent,
        }),
      );
      return {
        ok: true,
        jobId: res.job_id,
        itemCount: res.item_count,
        title: probed.video.title || title || cleaned,
      };
    }

    if (probed.kind === 'playlist' && probed.playlist) {
      // 如果关联播放列表且存在当前视频（如 YouTube watch?v=X&list=Y），一键下载优先下载当前视频
      if (probed.video) {
        const res = await client.createJob(
          buildVideoJobPayload({
            url: cleaned,
            title: probed.video.title || title,
            duration: probed.video.duration,
            thumbnail: probed.video.thumbnail,
            referer: cleanReferer,
            userAgent,
          }),
        );
        return {
          ok: true,
          jobId: res.job_id,
          itemCount: res.item_count,
          title: probed.video.title,
          note: `已发送当前视频（关联播放列表共 ${probed.playlist.count} 个视频，可在扩展弹窗内选集）`,
        };
      }

      // 纯播放列表且条目适中时直接发送全部
      if (probed.playlist.entries.length <= 30) {
        const res = await client.createJob(
          buildPlaylistJobPayload({
            url: cleaned,
            playlist: probed.playlist,
            entries: probed.playlist.entries,
            referer: cleanReferer,
            userAgent,
          }),
        );
        return {
          ok: true,
          jobId: res.job_id,
          itemCount: res.item_count,
          title: probed.playlist.title,
        };
      }

      return {
        ok: false,
        needsPlaylistPick: true,
        probeResult: probed,
        error: `播放列表包含 ${probed.playlist.count} 个视频，请点击扩展图标勾选要下载的条目`,
      };
    }

    return { ok: false, error: '未能从该链接探测到可下载的视频' };
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) {
      await patchServer(server.id, { token: null });
      return { ok: false, error: '登录状态已失效，请重新登录 NAS', needsAuth: true };
    }
    return { ok: false, error: error instanceof Error ? error.message : '发送下载失败' };
  }
}

async function syncCurrentTabCookies({ tabId, url }) {
  const server = await getActiveServer();
  if (!server) {
    return { ok: false, error: '请先在扩展中配置 NAS 服务器地址', needsSetup: true };
  }
  if (!server.token) {
    return { ok: false, error: '请先登录 NAS 服务器后再同步 Cookie', needsAuth: true };
  }

  const client = new NasApiClient(server.url, server.token);
  try {
    const result = await syncPageCookiesToServer({
      client,
      serverUrl: server.url,
      tabId,
      url,
    });
    return { ok: true, ...result };
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) {
      await patchServer(server.id, { token: null });
      return { ok: false, error: '登录状态已失效，请重新登录 NAS', needsAuth: true };
    }
    return { ok: false, error: error instanceof Error ? error.message : '同步 Cookie 失败' };
  }
}

// ------------------------------------------------------------------ context menus

function setupContextMenus() {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: CONTEXT_MENU_IDS.PAGE,
      title: '发送到 NAS 下载（当前页面）',
      contexts: ['page'],
    });
    chrome.contextMenus.create({
      id: CONTEXT_MENU_IDS.LINK,
      title: '发送此链接到 NAS 下载',
      contexts: ['link'],
    });
    chrome.contextMenus.create({
      id: CONTEXT_MENU_IDS.MEDIA,
      title: '发送此视频到 NAS 下载',
      contexts: ['video', 'audio'],
    });
    chrome.contextMenus.create({
      id: CONTEXT_MENU_IDS.SYNC_COOKIE,
      title: '一键添加当前页面 Cookie 到 NAS',
      contexts: ['page'],
    });
  });
}

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (info.menuItemId === CONTEXT_MENU_IDS.SYNC_COOKIE) {
    const pageUrl = info.pageUrl || tab?.url || '';
    const res = await syncCurrentTabCookies({ tabId: tab?.id, url: pageUrl });
    if (res.ok) {
      const verb = res.action === 'updated' ? '已更新' : '已添加';
      await notify(
        `${verb}站点 Cookie`,
        `${res.name}（${res.rootDomain}）共 ${res.count} 条 Cookie 已同步到 NAS`,
      );
    } else {
      await notify('同步 Cookie 失败', res.error || '请检查 NAS 服务器配置');
    }
    return;
  }
  let targetUrl = '';
  let directOnly = false;
  if (info.menuItemId === CONTEXT_MENU_IDS.MEDIA && info.srcUrl) {
    targetUrl = info.srcUrl;
    directOnly = isDirectMediaUrl(info.srcUrl);
  } else if (info.menuItemId === CONTEXT_MENU_IDS.LINK && info.linkUrl) {
    targetUrl = info.linkUrl;
  } else {
    targetUrl = info.pageUrl || tab?.url || '';
  }

  if (!targetUrl || targetUrl.startsWith('blob:')) {
    // 网页 <video src="blob:..."> 无法直接下载，回退到当前页面链接
    targetUrl = info.pageUrl || tab?.url || '';
    directOnly = false;
  }

  const result = await quickSendToNas({
    url: targetUrl,
    title: tab?.title || '',
    directOnly,
    referer: info.pageUrl || tab?.url || null,
  });

  if (result.ok) {
    await notify(
      '已加入 NAS 下载队列',
      result.note || `${result.title}（共 ${result.itemCount} 个视频）`,
    );
  } else {
    await notify('发送失败', result.error || '请检查 NAS 服务器配置');
  }
});

// ------------------------------------------------------------------ messaging

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message.type !== 'string') return false;

  if (message.type === 'REPORT_DOM_MEDIA') {
    const tabId = sender.tab?.id;
    const isIframe = typeof sender.frameId === 'number' && sender.frameId !== 0;
    if (typeof tabId === 'number' && tabId >= 0 && Array.isArray(message.items)) {
      Promise.all(
        message.items.map((item) =>
          recordMediaItem(tabId, {
            ...item,
            // 丢弃子 iframe 的占位标题，交由顶层标签页标题兜底
            title: isIframe || item.fromIframe ? '' : item.title || '',
            source: item.source || 'dom',
          }),
        ),
      )
        .then(() => sendResponse({ ok: true }))
        .catch(() => sendResponse({ ok: false }));
      return true;
    }
    sendResponse({ ok: false });
    return false;
  }

  if (message.type === 'GET_TAB_MEDIA') {
    const tabId = message.tabId;
    if (typeof tabId !== 'number' || tabId < 0) {
      sendResponse({ items: [] });
      return false;
    }
    getTabMediaMap(tabId)
      .then((map) => sendResponse({ items: sortMediaList([...map.values()]) }))
      .catch(() => sendResponse({ items: [] }));
    return true;
  }

  if (message.type === 'CLEAR_TAB_MEDIA') {
    const tabId = message.tabId;
    if (typeof tabId === 'number' && tabId >= 0) {
      clearTabMedia(tabId)
        .then(() => sendResponse({ ok: true }))
        .catch(() => sendResponse({ ok: false }));
      return true;
    }
    sendResponse({ ok: false });
    return false;
  }

  if (message.type === 'QUICK_SEND') {
    quickSendToNas({
      url: message.url,
      title: message.title || '',
      directOnly: Boolean(message.directOnly),
      referer: message.referer || null,
    })
      .then((res) => sendResponse(res))
      .catch((err) =>
        sendResponse({ ok: false, error: err instanceof Error ? err.message : '发送失败' }),
      );
    return true;
  }

  if (message.type === 'SYNC_TAB_COOKIES') {
    syncCurrentTabCookies({ tabId: message.tabId, url: message.url })
      .then((res) => sendResponse(res))
      .catch((err) =>
        sendResponse({ ok: false, error: err instanceof Error ? err.message : '同步 Cookie 失败' }),
      );
    return true;
  }

  return false;
});

// ------------------------------------------------------------------ lifecycle

chrome.storage.onChanged.addListener(() => {
  void syncSettingsCache();
});

chrome.runtime.onInstalled.addListener(() => {
  setupContextMenus();
  void syncSettingsCache();
});

chrome.runtime.onStartup.addListener(() => {
  void syncSettingsCache();
});

void syncSettingsCache();
