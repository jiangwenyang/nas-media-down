/**
 * Popup 主控制器：
 * - 服务器配置与会话登录校验
 * - 当前标签页视频平台识别、DOM/网络流媒体嗅探展示
 * - 服务端深度探测（单视频预览与播放列表选集）
 * - 一键发送到 NAS 下载 & 实时任务进度查看
 */

import { ApiError, NasApiClient } from '../shared/api.js';
import {
  extractRootDomain,
  findMatchingSiteCookie,
  syncPageCookiesToServer,
} from '../shared/cookies.js';
import {
  compactUrl,
  cookieFormatLabel,
  errorMessage,
  formatBytes,
  formatDate,
  formatDuration,
  formatSpeed,
  jobStatusMeta,
} from '../shared/format.js';
import { initAccessibleValidation } from '../shared/form-validation.js';
import {
  buildPlaylistJobPayload,
  buildVideoJobPayload,
  extractUrl,
  guessMediaTitle,
  isBrowserPlayableVideo,
  isDirectMediaUrl,
  matchVideoPlatform,
  normalizeServerUrl,
  parseHlsPreviewInfo,
} from '../shared/media.js';
import {
  loadState,
  patchServer,
  setActiveServer,
  upsertServer,
} from '../shared/storage.js';

const $ = (id) => document.getElementById(id);

const els = {
  serverPill: $('server-pill'),
  serverDot: $('server-dot'),
  serverPillText: $('server-pill-text'),
  btnOpenWeb: $('btn-open-web'),
  btnOpenOptions: $('btn-open-options'),

  viewLoading: $('view-loading'),
  viewAuth: $('view-auth'),
  viewMain: $('view-main'),

  authHeading: $('auth-heading'),
  authSubtitle: $('auth-subtitle'),
  authServerPicker: $('auth-server-picker'),
  authServerSelect: $('auth-server-select'),
  authForm: $('auth-form'),
  authUrlGroup: $('auth-url-group'),
  authNameGroup: $('auth-name-group'),
  authUrl: $('auth-url'),
  authName: $('auth-name'),
  authPassword: $('auth-password'),
  authStatusBanner: $('auth-status-banner'),
  btnTestConn: $('btn-test-conn'),
  btnAuthSubmit: $('btn-auth-submit'),
  authFooterLinks: $('auth-footer-links'),
  btnAuthNewServer: $('btn-auth-new-server'),
  btnAuthManage: $('btn-auth-manage'),

  tabs: [...document.querySelectorAll('.tab-btn')],
  panels: {
    probe: $('panel-probe'),
    jobs: $('panel-jobs'),
    server: $('panel-server'),
  },
  jobsBadge: $('jobs-badge'),

  platformBadge: $('platform-badge'),
  btnFillTab: $('btn-fill-tab'),
  probeUrlInput: $('probe-url-input'),
  btnClearUrl: $('btn-clear-url'),
  btnProbe: $('btn-probe'),
  btnQuickSend: $('btn-quick-send'),
  cookieSyncBar: $('cookie-sync-bar'),
  cookieDomain: $('cookie-domain'),
  cookieStatusTag: $('cookie-status-tag'),
  cookieBarDesc: $('cookie-bar-desc'),
  btnSyncCookie: $('btn-sync-cookie'),
  probeError: $('probe-error'),
  probeSkeleton: $('probe-skeleton'),

  probeVideoCard: $('probe-video-card'),
  videoThumb: $('video-thumb'),
  videoThumbVideo: $('video-thumb-video'),
  videoThumbFallback: $('video-thumb-fallback'),
  videoDuration: $('video-duration'),
  videoTitle: $('video-title'),
  videoUploader: $('video-uploader'),
  videoInlinePreview: $('video-inline-preview'),
  btnPreviewVideo: $('btn-preview-video'),
  btnDownloadVideo: $('btn-download-video'),

  probePlaylistCard: $('probe-playlist-card'),
  playlistEyebrow: $('playlist-eyebrow'),
  playlistTitle: $('playlist-title'),
  playlistSearch: $('playlist-search'),
  playlistSelectedCount: $('playlist-selected-count'),
  btnPlaylistToggleAll: $('btn-playlist-toggle-all'),
  playlistList: $('playlist-list'),
  playlistTruncated: $('playlist-truncated'),
  btnPlaylistCurrent: $('btn-playlist-current'),
  btnPlaylistAll: $('btn-playlist-all'),
  btnPlaylistSelected: $('btn-playlist-selected'),

  sniffCount: $('sniff-count'),
  btnRescan: $('btn-rescan'),
  btnClearSniff: $('btn-clear-sniff'),
  sniffEmpty: $('sniff-empty'),
  sniffEmptyHint: $('sniff-empty-hint'),
  sniffList: $('sniff-list'),

  btnRefreshJobs: $('btn-refresh-jobs'),
  btnJobsOpenWeb: $('btn-jobs-open-web'),
  jobsError: $('jobs-error'),
  jobsEmpty: $('jobs-empty'),
  jobsList: $('jobs-list'),

  activeServerName: $('active-server-name'),
  activeServerUrl: $('active-server-url'),
  activeServerMeta: $('active-server-meta'),
  btnServerTest: $('btn-server-test'),
  btnServerLogout: $('btn-server-logout'),
  btnServerOptions: $('btn-server-options'),
  serverList: $('server-list'),
  serverCookieCount: $('server-cookie-count'),
  btnRefreshCookies: $('btn-refresh-cookies'),
  serverCookiesError: $('server-cookies-error'),
  serverBiliCookie: $('server-bili-cookie'),
  serverBiliBadge: $('server-bili-badge'),
  serverBiliMeta: $('server-bili-meta'),
  serverGlobalCookie: $('server-global-cookie'),
  serverCookiesEmpty: $('server-cookies-empty'),
  serverCookiesList: $('server-cookies-list'),

  toast: $('toast'),
};

const appState = {
  extState: null,
  activeServer: null,
  client: null,
  activeTab: null,
  currentTabName: 'probe',
  addingNewServerInAuth: false,

  probing: false,
  submitting: false,
  probeTargetUrl: '',
  probeReferer: null,
  probeResult: null,
  playlistSelected: new Set(),

  sniffedItems: [],
  hasBlobVideo: false,
  pagePoster: null,
  pageVideoDuration: null,
  pageVideoResolution: null,
  previewingMediaUrl: null,
  singleVideoPreviewOpen: false,

  siteCookies: [],
  hasGlobalCookies: false,
  bilibiliStatus: null,
  matchedSiteCookie: null,
  syncingCookie: false,
  confirmDeleteCookieId: null,

  jobs: [],
  jobsPollTimer: null,
  toastTimer: null,
};

// ------------------------------------------------------------------ helpers

function showToast(message, type = 'info') {
  clearTimeout(appState.toastTimer);
  els.toast.textContent = message;
  els.toast.className = `toast ${type}`;
  els.toast.hidden = false;
  appState.toastTimer = setTimeout(() => {
    els.toast.hidden = true;
  }, 3200);
}

function setBanner(el, message, type = '') {
  if (!message) {
    el.hidden = true;
    el.textContent = '';
    el.className = 'banner';
    return;
  }
  el.textContent = message;
  el.className = `banner ${type ? `banner-${type}` : ''}`.trim();
  el.hidden = false;
}

function setHeaderStatus(state, text) {
  els.serverDot.className = `status-dot ${state}`;
  els.serverPillText.textContent = text;
}

function showView(name) {
  els.viewLoading.hidden = name !== 'loading';
  els.viewAuth.hidden = name !== 'auth';
  els.viewMain.hidden = name !== 'main';
}

function switchTab(name) {
  appState.currentTabName = name;
  for (const btn of els.tabs) {
    const isActive = btn.dataset.tab === name;
    btn.classList.toggle('active', isActive);
    btn.setAttribute('aria-selected', String(isActive));
  }
  for (const [key, panel] of Object.entries(els.panels)) {
    panel.hidden = key !== name;
  }
  if (name === 'jobs') {
    void refreshJobs();
    startJobsPolling();
  } else {
    stopJobsPolling();
  }
  if (name === 'server') {
    renderServerPanel();
    void refreshSiteCookies(false);
  }
}

function openExternal(url) {
  if (!url) return;
  void chrome.tabs.create({ url });
}

// ------------------------------------------------------------------ auth & server setup

function renderAuthView({ addingNew = false } = {}) {
  appState.addingNewServerInAuth = addingNew;
  const servers = appState.extState?.servers || [];
  const active = appState.activeServer;
  const hasExisting = servers.length > 0 && !addingNew;

  setBanner(els.authStatusBanner, '');
  els.authPassword.value = '';

  if (hasExisting && active) {
    els.authHeading.textContent = `登录到 ${active.name}`;
    els.authSubtitle.textContent = '会话已过期或尚未登录，请输入访问密码继续使用。';
    els.authServerPicker.hidden = servers.length <= 1;
    els.authServerSelect.innerHTML = '';
    for (const srv of servers) {
      const opt = document.createElement('option');
      opt.value = srv.id;
      opt.textContent = `${srv.name} (${srv.url})`;
      opt.selected = srv.id === active.id;
      els.authServerSelect.append(opt);
    }
    els.authUrlGroup.hidden = true;
    els.authNameGroup.hidden = true;
    els.authUrl.value = active.url;
    els.authName.value = active.name;
    els.btnAuthSubmit.textContent = '登录';
    els.btnAuthNewServer.textContent = '+ 添加其他服务器';
    els.authFooterLinks.hidden = false;
    setHeaderStatus('warn', `${active.name} · 未登录`);
    els.btnOpenWeb.hidden = false;
  } else {
    els.authHeading.textContent = addingNew ? '添加 NAS 服务器' : '连接你的 NAS 服务';
    els.authSubtitle.textContent =
      '填写部署好的 NAS Media Down 地址与访问密码，登录态自动保存在本地。';
    els.authServerPicker.hidden = true;
    els.authUrlGroup.hidden = false;
    els.authNameGroup.hidden = false;
    els.authUrl.value = '';
    els.authName.value = '';
    els.btnAuthSubmit.textContent = '连接并登录';
    els.btnAuthNewServer.textContent = '← 返回已保存服务器';
    els.authFooterLinks.hidden = servers.length === 0;
    setHeaderStatus('offline', servers.length > 0 ? '新增服务器' : '未配置服务器');
    els.btnOpenWeb.hidden = !active;
  }

  showView('auth');
}

async function handleTestConnectionInAuth() {
  const rawUrl = els.authUrl.value.trim();
  const normalized = normalizeServerUrl(rawUrl);
  if (!normalized) {
    setBanner(els.authStatusBanner, '请先输入有效的服务器地址（例如 http://192.168.1.10:8080）', 'error');
    els.authUrl.focus();
    return;
  }

  els.btnTestConn.disabled = true;
  els.btnTestConn.textContent = '测试中…';
  setBanner(els.authStatusBanner, '');

  try {
    const client = new NasApiClient(normalized);
    const start = performance.now();
    const health = await client.health();
    const ms = Math.round(performance.now() - start);
    const version = health?.version ? `v${health.version}` : '未知版本';
    setBanner(els.authStatusBanner, `连接成功：NAS Media Down ${version}（${ms} ms）`, 'success');
  } catch (error) {
    setBanner(els.authStatusBanner, errorMessage(error), 'error');
  } finally {
    els.btnTestConn.disabled = false;
    els.btnTestConn.textContent = '测试连接';
  }
}

async function handleAuthSubmit(event) {
  event.preventDefault();
  setBanner(els.authStatusBanner, '');

  const rawUrl = els.authUrl.value.trim();
  const normalized = normalizeServerUrl(rawUrl);
  const password = els.authPassword.value;

  if (!normalized) {
    setBanner(els.authStatusBanner, '请输入有效的服务器地址（例如 http://192.168.1.10:8080）', 'error');
    els.authUrl.focus();
    return;
  }
  if (!password) {
    setBanner(els.authStatusBanner, '请输入访问密码', 'error');
    els.authPassword.focus();
    return;
  }

  els.btnAuthSubmit.disabled = true;
  const originalLabel = els.btnAuthSubmit.textContent;
  els.btnAuthSubmit.textContent = '登录中…';

  try {
    const client = new NasApiClient(normalized);
    const health = await client.health();
    const loginRes = await client.login(password);
    const token = typeof loginRes?.token === 'string' ? loginRes.token : null;

    // 校验登录后鉴权状态（兼容未更新后端仅 Cookie 场景与新后端 Bearer 令牌）
    const authedClient = new NasApiClient(normalized, token);
    const meRes = await authedClient.me();
    if (!meRes?.authenticated) {
      throw new ApiError(
        401,
        '登录成功但扩展无法维持会话，请确认 NAS 服务端已更新到支持扩展令牌的版本',
      );
    }

    const existingId =
      !appState.addingNewServerInAuth && appState.activeServer?.url === normalized
        ? appState.activeServer.id
        : undefined;

    const { state, server } = await upsertServer({
      id: existingId,
      name: els.authName.value.trim() || undefined,
      url: normalized,
      token,
      version: health?.version ?? null,
      activate: true,
    });

    appState.extState = state;
    appState.activeServer = server;
    appState.client = authedClient;
    showToast(`已连接到 ${server.name}`, 'success');
    await enterMainView();
  } catch (error) {
    setBanner(els.authStatusBanner, errorMessage(error), 'error');
  } finally {
    els.btnAuthSubmit.disabled = false;
    els.btnAuthSubmit.textContent = originalLabel;
  }
}

async function handleAuthExpired() {
  if (appState.activeServer) {
    await patchServer(appState.activeServer.id, { token: null });
    appState.extState = await loadState();
    appState.activeServer =
      appState.extState.servers.find((s) => s.id === appState.extState.activeServerId) ?? null;
  }
  appState.client = null;
  stopJobsPolling();
  renderAuthView();
  setBanner(els.authStatusBanner, '登录状态已过期，请重新输入访问密码', 'error');
}

// ------------------------------------------------------------------ tab & media sniffing

async function loadActiveTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  appState.activeTab = tab || null;
  const tabUrl = tab?.url && /^https?:\/\//i.test(tab.url) ? tab.url : '';

  if (tabUrl) {
    els.probeUrlInput.value = tabUrl;
    updateUrlInputMeta(tabUrl);
  } else {
    els.probeUrlInput.value = '';
    updateUrlInputMeta('');
  }
}

function updateUrlInputMeta(raw) {
  const val = (raw || '').trim();
  els.btnClearUrl.hidden = !val;
  const extracted = extractUrl(val);
  const platform = extracted ? matchVideoPlatform(extracted) : { matched: false, platform: null };
  if (platform.matched && platform.platform) {
    els.platformBadge.textContent = platform.platform;
    els.platformBadge.hidden = false;
  } else if (extracted && isDirectMediaUrl(extracted)) {
    els.platformBadge.textContent = '直链流媒体';
    els.platformBadge.hidden = false;
  } else {
    els.platformBadge.hidden = true;
  }
}

async function loadSniffedMedia(triggerDomScan = true) {
  const tabId = appState.activeTab?.id;
  if (typeof tabId !== 'number' || tabId < 0) {
    appState.sniffedItems = [];
    renderSniffedMedia();
    return;
  }

  let domItems = [];
  appState.hasBlobVideo = false;
  appState.pagePoster = null;
  appState.pageVideoDuration = null;
  appState.pageVideoResolution = null;
  if (triggerDomScan && appState.activeTab?.url && /^https?:\/\//i.test(appState.activeTab.url)) {
    try {
      // 指定顶层 frameId=0，确保封面与标题来自真实影视页面而非子播放器 iframe
      const domRes = await chrome.tabs.sendMessage(
        tabId,
        { type: 'SCAN_DOM_MEDIA' },
        { frameId: 0 },
      );
      if (domRes && Array.isArray(domRes.items)) {
        domItems = domRes.items;
      }
      appState.hasBlobVideo = Boolean(domRes?.hasBlobVideo);
      appState.pagePoster = domRes?.pagePoster || null;
      appState.pageVideoDuration = domRes?.videoDuration ?? null;
      appState.pageVideoResolution = domRes?.videoResolution ?? null;
    } catch {
      // 内容脚本未注入（如 Chrome 内置页或刚安装尚未刷新）
    }
  }

  let bgItems = [];
  try {
    const bgRes = await chrome.runtime.sendMessage({ type: 'GET_TAB_MEDIA', tabId });
    if (bgRes && Array.isArray(bgRes.items)) {
      bgItems = bgRes.items;
    }
  } catch {
    // ignore
  }

  const merged = new Map();
  // DOM 扫描结果优先覆盖（含实时抓帧/分辨率/时长）
  for (const item of [...bgItems, ...domItems]) {
    if (!item?.url) continue;
    const prev = merged.get(item.url);
    merged.set(item.url, {
      ...(prev || {}),
      ...item,
      poster: item.poster || prev?.poster || appState.pagePoster || null,
      duration: item.duration ?? prev?.duration ?? null,
      resolution: item.resolution || prev?.resolution || null,
    });
  }

  appState.sniffedItems = [...merged.values()];
  renderSniffedMedia();
}

function kindTagClass(kind) {
  switch (kind) {
    case 'HLS':
    case 'DASH':
      return 'tag tag-cyan';
    case 'EMBED':
      return 'tag tag-indigo';
    case 'MP4':
    case 'MKV':
    case 'WEBM':
    case 'MOV':
    case 'FLV':
      return 'tag tag-amber';
    default:
      return 'tag tag-slate';
  }
}

function createMediaThumbBox(item) {
  const wrap = document.createElement('div');
  wrap.className = 'media-thumb-wrap';

  const fallback = document.createElement('span');
  fallback.className = 'media-thumb-fallback';
  fallback.textContent = item.kind || 'VIDEO';

  const playable = isBrowserPlayableVideo(item.kind, item.url);
  if (item.poster) {
    const img = document.createElement('img');
    img.className = 'media-thumb';
    img.src = item.poster;
    img.alt = '';
    img.referrerPolicy = 'no-referrer';
    img.loading = 'lazy';
    img.addEventListener('error', () => {
      img.remove();
      if (playable) {
        const vid = document.createElement('video');
        vid.className = 'media-thumb';
        vid.src = item.url;
        vid.muted = true;
        vid.playsInline = true;
        vid.preload = 'metadata';
        vid.addEventListener('error', () => {
          vid.remove();
          wrap.prepend(fallback);
        });
        wrap.prepend(vid);
      } else {
        wrap.prepend(fallback);
      }
    });
    wrap.append(img);
  } else if (playable) {
    const vid = document.createElement('video');
    vid.className = 'media-thumb';
    vid.src = item.url;
    vid.muted = true;
    vid.playsInline = true;
    vid.preload = 'metadata';
    vid.addEventListener('error', () => {
      vid.remove();
      wrap.prepend(fallback);
    });
    wrap.append(vid);
  } else {
    wrap.append(fallback);
  }

  const badgeText = item.duration
    ? formatDuration(item.duration)
    : item.resolution || '';
  if (badgeText) {
    const badge = document.createElement('span');
    badge.className = 'media-thumb-badge';
    badge.textContent = badgeText;
    wrap.append(badge);
  }

  return wrap;
}

function buildInlinePreviewDrawer(item) {
  const drawer = document.createElement('div');
  drawer.className = 'preview-drawer';

  const playable = isBrowserPlayableVideo(item.kind, item.url);
  if (playable) {
    const video = document.createElement('video');
    video.className = 'preview-player';
    video.src = item.url;
    video.controls = true;
    video.autoplay = true;
    video.playsInline = true;
    if (item.poster) video.poster = item.poster;
    video.addEventListener('error', () => {
      video.remove();
      const err = document.createElement('div');
      err.className = 'preview-error';
      err.textContent = '浏览器无法直接播放该流（可能受防盗链或编码限制），仍可直接发送到 NAS 下载。';
      drawer.prepend(err);
    });
    drawer.append(video);
  } else if (item.poster) {
    const img = document.createElement('img');
    img.className = 'preview-cover';
    img.src = item.poster;
    img.alt = item.title || '';
    img.referrerPolicy = 'no-referrer';
    img.addEventListener('error', () => img.remove());
    drawer.append(img);
  }

  const caption = document.createElement('div');
  caption.className = 'preview-caption';
  const infoSpan = document.createElement('span');
  const baseParts = [item.kind || 'VIDEO'];
  if (item.resolution) baseParts.push(item.resolution);
  if (item.duration) baseParts.push(formatDuration(item.duration));
  if (item.size) baseParts.push(formatBytes(item.size));
  infoSpan.textContent = baseParts.join(' · ');

  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'link-btn';
  closeBtn.textContent = '收起预览';
  closeBtn.addEventListener('click', () => {
    appState.previewingMediaUrl = null;
    renderSniffedMedia();
  });
  caption.append(infoSpan, closeBtn);
  drawer.append(caption);

  // HLS 流异步解析 M3U8 清晰度/时长摘要
  if (item.kind === 'HLS') {
    infoSpan.textContent = `${baseParts.join(' · ')} · 解析流信息中…`;
    void fetch(item.url)
      .then((res) => (res.ok ? res.text() : ''))
      .then((text) => {
        const parsed = parseHlsPreviewInfo(text);
        if (!parsed) {
          infoSpan.textContent = `${baseParts.join(' · ')} · HLS 流`;
          return;
        }
        if (parsed.type === 'master') {
          const resText =
            parsed.variants && parsed.variants.length > 0
              ? `清晰度：${parsed.variants.slice(0, 3).join(' / ')}`
              : '多码率 HLS 主列表';
          infoSpan.textContent = `HLS · ${resText}`;
        } else {
          const parts = ['HLS'];
          if (parsed.duration) parts.push(`约 ${formatDuration(parsed.duration)}`);
          if (parsed.segments) parts.push(`${parsed.segments} 个分片`);
          infoSpan.textContent = parts.join(' · ');
        }
      })
      .catch(() => {
        infoSpan.textContent = `${baseParts.join(' · ')} · 无法直接读取播放列表`;
      });
  }

  return drawer;
}

function renderSniffedMedia() {
  const items = appState.sniffedItems;
  els.sniffCount.textContent = String(items.length);
  els.btnClearSniff.hidden = items.length === 0;

  if (items.length === 0) {
    els.sniffEmpty.hidden = false;
    els.sniffList.hidden = true;
    els.sniffEmptyHint.textContent = appState.hasBlobVideo
      ? '检测到页面使用加密/MSE 播放器（blob:），请直接点击上方「探测视频」或「一键发送到 NAS」通过服务端解析。'
      : '播放网页视频时会自动捕获 .m3u8 / .mpd / .mp4；主流视频网站可直接点击上方「探测视频」或「一键发送到 NAS」。';
    return;
  }

  els.sniffEmpty.hidden = true;
  els.sniffList.hidden = false;
  els.sniffList.innerHTML = '';

  const pageTitle = appState.activeTab?.title || '';

  for (const item of items) {
    const li = document.createElement('li');
    li.className = 'media-item';

    const body = document.createElement('div');
    body.className = 'media-item-body';

    const thumbBox = createMediaThumbBox(item);
    const metaBox = document.createElement('div');
    metaBox.className = 'media-item-meta';

    const titleEl = document.createElement('div');
    titleEl.className = 'media-item-title';
    const displayTitle = guessMediaTitle(item.url, item.title || pageTitle);
    titleEl.title = displayTitle;
    titleEl.textContent = displayTitle;

    const top = document.createElement('div');
    top.className = 'media-item-top';

    const kindBadge = document.createElement('span');
    kindBadge.className = kindTagClass(item.kind);
    kindBadge.textContent = item.kind || 'VIDEO';

    const urlSpan = document.createElement('span');
    urlSpan.className = 'media-url';
    urlSpan.title = item.url;
    urlSpan.textContent = compactUrl(item.url);

    top.append(kindBadge, urlSpan);

    if (item.size) {
      const sizeSpan = document.createElement('span');
      sizeSpan.className = 'media-size';
      sizeSpan.textContent = formatBytes(item.size);
      top.append(sizeSpan);
    }

    metaBox.append(titleEl, top);
    body.append(thumbBox, metaBox);

    const actions = document.createElement('div');
    actions.className = 'media-item-actions';

    const sendBtn = document.createElement('button');
    sendBtn.type = 'button';
    sendBtn.className = 'btn btn-primary btn-xs flex-1';
    sendBtn.textContent = '发送到 NAS';
    sendBtn.addEventListener('click', () =>
      void sendDirectMedia(item, pageTitle, sendBtn),
    );

    const isPreviewing = appState.previewingMediaUrl === item.url;
    const canPreview =
      isBrowserPlayableVideo(item.kind, item.url) ||
      item.kind === 'HLS' ||
      Boolean(item.poster);

    if (canPreview) {
      const previewBtn = document.createElement('button');
      previewBtn.type = 'button';
      previewBtn.className = 'btn btn-ghost btn-xs';
      previewBtn.textContent = isPreviewing ? '收起' : '预览';
      previewBtn.addEventListener('click', () => {
        appState.previewingMediaUrl = isPreviewing ? null : item.url;
        renderSniffedMedia();
      });
      actions.append(sendBtn, previewBtn);
    } else {
      actions.append(sendBtn);
    }

    const probeBtn = document.createElement('button');
    probeBtn.type = 'button';
    probeBtn.className = 'btn btn-ghost btn-xs';
    probeBtn.textContent = '探测';
    probeBtn.addEventListener('click', () => {
      els.probeUrlInput.value = item.url;
      updateUrlInputMeta(item.url);
      void runProbe(item.url, item.referer || currentTabReferer());
    });

    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'btn btn-ghost btn-xs';
    copyBtn.textContent = '复制';
    copyBtn.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(item.url);
        copyBtn.textContent = '已复制';
        setTimeout(() => {
          copyBtn.textContent = '复制';
        }, 1400);
      } catch {
        showToast('复制链接失败', 'error');
      }
    });

    actions.append(probeBtn, copyBtn);
    li.append(body, actions);

    if (isPreviewing) {
      li.append(buildInlinePreviewDrawer(item));
    }

    els.sniffList.append(li);
  }
}

function currentTabReferer() {
  const tabUrl = appState.activeTab?.url || '';
  return /^https?:\/\//i.test(tabUrl) ? tabUrl : null;
}

async function sendDirectMedia(item, pageTitle, buttonEl) {
  if (!appState.client) return;
  const origText = buttonEl.textContent;
  buttonEl.disabled = true;
  buttonEl.textContent = '发送中…';
  const referer = item.referer || currentTabReferer();
  const userAgent = navigator.userAgent;

  try {
    if (item.kind === 'EMBED') {
      const probed = await appState.client.probe(item.url, { referer, userAgent });
      if (probed.kind === 'video' && probed.video) {
        const res = await appState.client.createJob(
          buildVideoJobPayload({
            url: item.url,
            title: probed.video.title || item.title || pageTitle,
            duration: probed.video.duration,
            thumbnail: probed.video.thumbnail,
            referer,
            userAgent,
          }),
        );
        buttonEl.textContent = '已发送 ✓';
        showToast(`已加入 NAS 下载队列（共 ${res.item_count} 个视频）`, 'success');
        void refreshJobs(true);
        return;
      }
      // 如果是播放列表，直接展示选择界面
      appState.probeTargetUrl = item.url;
      appState.probeReferer = referer;
      appState.probeResult = probed;
      renderProbeResult();
      buttonEl.disabled = false;
      buttonEl.textContent = origText;
      return;
    }

    const title = guessMediaTitle(item.url, item.title || pageTitle);
    const thumb =
      typeof item.poster === 'string' && /^https?:\/\//i.test(item.poster)
        ? item.poster
        : null;
    const res = await appState.client.createJob(
      buildVideoJobPayload({
        url: item.url,
        title,
        duration: item.duration ?? null,
        thumbnail: thumb,
        referer,
        userAgent,
      }),
    );
    buttonEl.textContent = '已发送 ✓';
    showToast(`已加入 NAS 下载队列：${title}`, 'success');
    void refreshJobs(true);
    setTimeout(() => {
      buttonEl.disabled = false;
      buttonEl.textContent = origText;
    }, 2200);
  } catch (error) {
    buttonEl.disabled = false;
    buttonEl.textContent = origText;
    if (error instanceof ApiError && error.status === 401) {
      await handleAuthExpired();
      return;
    }
    showToast(errorMessage(error), 'error');
  }
}

// ------------------------------------------------------------------ server probe & download

function clearProbeResult() {
  appState.probeResult = null;
  appState.playlistSelected.clear();
  appState.singleVideoPreviewOpen = false;
  els.videoInlinePreview.innerHTML = '';
  els.videoInlinePreview.hidden = true;
  els.probeVideoCard.hidden = true;
  els.probePlaylistCard.hidden = true;
  setBanner(els.probeError, '');
}

async function runProbe(rawInput = els.probeUrlInput.value, explicitReferer = null) {
  if (!appState.client || appState.probing) return;
  const target = extractUrl(rawInput);
  if (!target) {
    setBanner(els.probeError, '未找到有效链接，请粘贴 http/https 网址或分享文本', 'error');
    return;
  }

  const matchedSniff = appState.sniffedItems.find((i) => i.url === target);
  const referer = explicitReferer || matchedSniff?.referer || currentTabReferer();
  const userAgent = navigator.userAgent;

  appState.probing = true;
  appState.probeTargetUrl = target;
  appState.probeReferer = referer;
  clearProbeResult();
  els.probeSkeleton.hidden = false;
  els.btnProbe.disabled = true;
  els.btnQuickSend.disabled = true;

  try {
    const result = await appState.client.probe(target, { referer, userAgent });
    appState.probeResult = result;
    renderProbeResult();
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) {
      await handleAuthExpired();
      return;
    }
    setBanner(els.probeError, errorMessage(error), 'error');
  } finally {
    appState.probing = false;
    els.probeSkeleton.hidden = true;
    els.btnProbe.disabled = false;
    els.btnQuickSend.disabled = false;
  }
}

function renderSingleVideoInlinePreview() {
  const v = appState.probeResult?.video;
  if (!appState.singleVideoPreviewOpen || !v) {
    els.videoInlinePreview.innerHTML = '';
    els.videoInlinePreview.hidden = true;
    els.btnPreviewVideo.textContent = '预览';
    return;
  }

  const targetUrl = appState.probeTargetUrl;
  const playable = isBrowserPlayableVideo('VIDEO', targetUrl);
  const coverUrl = v.thumbnail || (targetUrl === appState.activeTab?.url ? appState.pagePoster : null);

  els.videoInlinePreview.innerHTML = '';
  if (playable) {
    const player = document.createElement('video');
    player.className = 'preview-player';
    player.src = targetUrl;
    player.controls = true;
    player.autoplay = true;
    player.playsInline = true;
    if (coverUrl) player.poster = coverUrl;
    player.addEventListener('error', () => {
      player.remove();
      const err = document.createElement('div');
      err.className = 'preview-error';
      err.textContent = '浏览器无法直接播放该链接，可直接发送到 NAS 下载。';
      els.videoInlinePreview.append(err);
    });
    els.videoInlinePreview.append(player);
  } else if (coverUrl) {
    const img = document.createElement('img');
    img.className = 'preview-cover';
    img.src = coverUrl;
    img.alt = v.title || '';
    img.referrerPolicy = 'no-referrer';
    els.videoInlinePreview.append(img);
  }

  els.videoInlinePreview.hidden = false;
  els.btnPreviewVideo.textContent = '收起';
}

function renderProbeResult() {
  const result = appState.probeResult;
  appState.singleVideoPreviewOpen = false;
  els.videoInlinePreview.innerHTML = '';
  els.videoInlinePreview.hidden = true;
  els.probeVideoCard.hidden = true;
  els.probePlaylistCard.hidden = true;
  if (!result) return;

  if (result.kind === 'video' && result.video) {
    const v = result.video;
    const targetUrl = appState.probeTargetUrl;
    const playable = isBrowserPlayableVideo('VIDEO', targetUrl);
    const fallbackPoster = targetUrl === appState.activeTab?.url ? appState.pagePoster : null;
    const thumbUrl = v.thumbnail || fallbackPoster;

    els.videoTitle.textContent = v.title || '未命名视频';
    els.videoUploader.textContent = v.uploader || '未知作者';
    els.videoDuration.textContent = formatDuration(v.duration);

    els.videoThumb.hidden = true;
    els.videoThumbVideo.hidden = true;
    els.videoThumbVideo.removeAttribute('src');
    els.videoThumbFallback.hidden = false;

    if (thumbUrl) {
      els.videoThumb.src = thumbUrl;
      els.videoThumb.hidden = false;
      els.videoThumbFallback.hidden = true;
    } else if (playable) {
      els.videoThumbVideo.src = targetUrl;
      els.videoThumbVideo.hidden = false;
      els.videoThumbFallback.hidden = true;
    }

    els.btnPreviewVideo.hidden = !playable && !thumbUrl;
    els.btnPreviewVideo.textContent = '预览';
    els.btnDownloadVideo.disabled = false;
    els.btnDownloadVideo.textContent = '发送到 NAS 下载此视频';
    els.probeVideoCard.hidden = false;
    return;
  }

  if (result.kind === 'playlist' && result.playlist) {
    const pl = result.playlist;
    appState.playlistSelected = new Set();
    els.playlistSearch.value = '';
    els.playlistEyebrow.textContent = `播放列表 · ${pl.count} 个视频`;
    els.playlistTitle.textContent = pl.title || '未命名播放列表';
    els.btnPlaylistCurrent.hidden = !result.video;
    els.btnPlaylistAll.textContent = `下载全部 (${pl.entries.length})`;
    if (pl.truncated) {
      els.playlistTruncated.textContent = `列表共 ${pl.count} 个视频，当前加载前 ${pl.entries.length} 个`;
      els.playlistTruncated.hidden = false;
    } else {
      els.playlistTruncated.hidden = true;
    }
    renderPlaylistEntries();
    els.probePlaylistCard.hidden = false;
  }
}

function getFilteredPlaylistEntries() {
  const pl = appState.probeResult?.playlist;
  if (!pl) return [];
  const keyword = els.playlistSearch.value.trim().toLowerCase();
  if (!keyword) return pl.entries;
  return pl.entries.filter((entry) => (entry.title || '').toLowerCase().includes(keyword));
}

function updatePlaylistSelectionControls() {
  const filtered = getFilteredPlaylistEntries();
  const selectedSize = appState.playlistSelected.size;
  els.playlistSelectedCount.textContent = `已选 ${selectedSize} 个`;
  els.btnPlaylistSelected.disabled = appState.submitting || selectedSize === 0;
  els.btnPlaylistSelected.textContent =
    selectedSize > 0 ? `下载选中 (${selectedSize})` : '下载选中';

  const allSelected =
    filtered.length > 0 && filtered.every((entry) => appState.playlistSelected.has(entry.index));
  els.btnPlaylistToggleAll.textContent = allSelected ? '取消全选' : '全选';
}

function renderPlaylistEntries() {
  const filtered = getFilteredPlaylistEntries();
  els.playlistList.innerHTML = '';

  if (filtered.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'muted-xs';
    empty.style.padding = '16px';
    empty.style.textAlign = 'center';
    empty.textContent = '没有匹配的视频条目';
    els.playlistList.append(empty);
    updatePlaylistSelectionControls();
    return;
  }

  for (const entry of filtered) {
    const label = document.createElement('label');
    label.className = 'playlist-item';

    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.checked = appState.playlistSelected.has(entry.index);
    checkbox.addEventListener('change', () => {
      if (checkbox.checked) appState.playlistSelected.add(entry.index);
      else appState.playlistSelected.delete(entry.index);
      updatePlaylistSelectionControls();
    });

    const idxSpan = document.createElement('span');
    idxSpan.className = 'playlist-idx';
    idxSpan.textContent = String(entry.index);

    const thumbWrap = document.createElement('span');
    thumbWrap.className = 'playlist-thumb-wrap';
    if (entry.thumbnail) {
      const thumbImg = document.createElement('img');
      thumbImg.className = 'playlist-thumb';
      thumbImg.src = entry.thumbnail;
      thumbImg.alt = '';
      thumbImg.referrerPolicy = 'no-referrer';
      thumbImg.loading = 'lazy';
      thumbImg.addEventListener('error', () => {
        thumbImg.remove();
        const emptyTag = document.createElement('span');
        emptyTag.className = 'playlist-thumb-empty';
        emptyTag.textContent = `#${entry.index}`;
        thumbWrap.append(emptyTag);
      });
      thumbWrap.append(thumbImg);
    } else {
      const emptyTag = document.createElement('span');
      emptyTag.className = 'playlist-thumb-empty';
      emptyTag.textContent = `#${entry.index}`;
      thumbWrap.append(emptyTag);
    }

    const titleSpan = document.createElement('span');
    titleSpan.className = 'playlist-item-title';
    titleSpan.title = entry.title;
    titleSpan.textContent = entry.title;

    const durSpan = document.createElement('span');
    durSpan.className = 'playlist-item-dur';
    durSpan.textContent = formatDuration(entry.duration);

    label.append(checkbox, idxSpan, thumbWrap, titleSpan, durSpan);
    els.playlistList.append(label);
  }

  updatePlaylistSelectionControls();
}

async function submitJobPayload(payload, triggerBtn = null) {
  if (!appState.client || appState.submitting) return;
  appState.submitting = true;
  const origText = triggerBtn?.textContent;
  if (triggerBtn) {
    triggerBtn.disabled = true;
    triggerBtn.textContent = '正在创建任务…';
  }

  try {
    const res = await appState.client.createJob(payload);
    showToast(`已加入 NAS 下载队列，共 ${res.item_count} 个视频`, 'success');
    if (triggerBtn) triggerBtn.textContent = '已加入队列 ✓';
    void refreshJobs(true);
    setTimeout(() => {
      if (triggerBtn && origText) {
        triggerBtn.textContent = origText;
        triggerBtn.disabled = false;
      }
      updatePlaylistSelectionControls();
    }, 1800);
  } catch (error) {
    if (triggerBtn && origText) {
      triggerBtn.textContent = origText;
      triggerBtn.disabled = false;
    }
    if (error instanceof ApiError && error.status === 401) {
      await handleAuthExpired();
      return;
    }
    showToast(errorMessage(error), 'error');
  } finally {
    appState.submitting = false;
    updatePlaylistSelectionControls();
  }
}

async function handleQuickSend() {
  if (!appState.client || appState.probing || appState.submitting) return;
  const target = extractUrl(els.probeUrlInput.value);
  if (!target) {
    setBanner(els.probeError, '未找到有效链接，请先输入或粘贴视频网址', 'error');
    return;
  }

  setBanner(els.probeError, '');
  els.btnQuickSend.disabled = true;
  els.btnProbe.disabled = true;
  const labelSpan = els.btnQuickSend.querySelector('span');
  const origLabel = labelSpan ? labelSpan.textContent : '一键发送到 NAS';
  if (labelSpan) labelSpan.textContent = '发送中…';

  const matchedSniff = appState.sniffedItems.find((i) => i.url === target);
  const referer = matchedSniff?.referer || currentTabReferer();
  const userAgent = navigator.userAgent;

  try {
    // 1. 直接媒体流跳过 probe 直接建单
    if (isDirectMediaUrl(target)) {
      const title = guessMediaTitle(target, appState.activeTab?.title || '');
      const res = await appState.client.createJob(
        buildVideoJobPayload({ url: target, title, referer, userAgent }),
      );
      showToast(`已加入 NAS 下载队列（共 ${res.item_count} 个视频）`, 'success');
      void refreshJobs(true);
      return;
    }

    // 2. 已探测且仍是同一链接时直接下载
    let probed = appState.probeTargetUrl === target ? appState.probeResult : null;
    if (!probed) {
      probed = await appState.client.probe(target, { referer, userAgent });
      appState.probeTargetUrl = target;
      appState.probeReferer = referer;
      appState.probeResult = probed;
      renderProbeResult();
    }

    if (probed.kind === 'video' && probed.video) {
      const res = await appState.client.createJob(
        buildVideoJobPayload({
          url: target,
          title: probed.video.title,
          duration: probed.video.duration,
          thumbnail: probed.video.thumbnail,
          referer,
          userAgent,
        }),
      );
      showToast(`已加入 NAS 下载队列：${probed.video.title}（${res.item_count}）`, 'success');
      void refreshJobs(true);
      return;
    }

    if (probed.kind === 'playlist' && probed.playlist) {
      if (probed.video) {
        const res = await appState.client.createJob(
          buildVideoJobPayload({
            url: target,
            title: probed.video.title,
            duration: probed.video.duration,
            thumbnail: probed.video.thumbnail,
            referer,
            userAgent,
          }),
        );
        showToast(
          `已发送当前视频（${res.item_count}），也可在下方勾选播放列表其他视频`,
          'success',
        );
        void refreshJobs(true);
        return;
      }
      showToast(`检测到播放列表（${probed.playlist.count} 个视频），请在下方勾选下载`, 'info');
    }
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) {
      await handleAuthExpired();
      return;
    }
    setBanner(els.probeError, errorMessage(error), 'error');
  } finally {
    if (labelSpan) labelSpan.textContent = origLabel;
    els.btnQuickSend.disabled = false;
    els.btnProbe.disabled = false;
  }
}

// ------------------------------------------------------------------ jobs panel

async function refreshJobs(silent = false) {
  if (!appState.client) return;
  if (!silent) setBanner(els.jobsError, '');
  try {
    const data = await appState.client.listJobs(20);
    appState.jobs = Array.isArray(data?.jobs) ? data.jobs : [];
    const activeCount = appState.jobs.filter(
      (j) => j.status === 'queued' || j.status === 'running',
    ).length;

    els.jobsBadge.textContent = String(activeCount);
    els.jobsBadge.hidden = activeCount === 0;

    if (appState.currentTabName === 'jobs') {
      renderJobsList();
      if (activeCount === 0) stopJobsPolling();
    }
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) {
      await handleAuthExpired();
      return;
    }
    if (!silent) setBanner(els.jobsError, errorMessage(error), 'error');
  }
}

function startJobsPolling() {
  stopJobsPolling();
  appState.jobsPollTimer = setInterval(() => {
    if (appState.currentTabName === 'jobs') {
      void refreshJobs(true);
    }
  }, 2500);
}

function stopJobsPolling() {
  if (appState.jobsPollTimer) {
    clearInterval(appState.jobsPollTimer);
    appState.jobsPollTimer = null;
  }
}

function renderJobsList() {
  const jobs = appState.jobs;
  els.jobsList.innerHTML = '';
  els.jobsEmpty.hidden = jobs.length > 0;

  for (const job of jobs) {
    const li = document.createElement('li');
    li.className = 'job-item';

    const head = document.createElement('div');
    head.className = 'job-head';

    const firstThumb = Array.isArray(job.items)
      ? job.items.find((i) => i.thumbnail)?.thumbnail
      : null;
    if (firstThumb) {
      const thumb = document.createElement('img');
      thumb.className = 'job-thumb';
      thumb.src = firstThumb;
      thumb.alt = '';
      thumb.referrerPolicy = 'no-referrer';
      thumb.loading = 'lazy';
      thumb.addEventListener('error', () => thumb.remove());
      head.append(thumb);
    }

    const title = document.createElement('h4');
    title.className = 'job-title';
    title.textContent = job.title || job.url;

    const meta = jobStatusMeta(job.status);
    const pill = document.createElement('span');
    pill.className = `status-pill tone-${meta.tone}`;
    pill.textContent = meta.label;

    head.append(title, pill);
    li.append(head);

    const isActive = job.status === 'queued' || job.status === 'running';
    const pct = Math.max(0, Math.min(100, Math.round((job.progress || 0) * 100)));

    if (isActive || job.status === 'partial') {
      const track = document.createElement('div');
      track.className = 'progress-track';
      const fill = document.createElement('div');
      fill.className = 'progress-fill';
      fill.style.width = `${pct}%`;
      track.append(fill);
      li.append(track);
    }

    const activeItem = Array.isArray(job.items)
      ? job.items.find((i) => i.status === 'downloading')
      : null;

    const footer = document.createElement('div');
    footer.className = 'job-meta';

    const leftText = document.createElement('span');
    const parts = [];
    if (job.kind === 'playlist') parts.push(`列表 ${job.item_count} 项`);
    if (isActive) parts.push(`${pct}%`);
    if (activeItem?.speed) parts.push(formatSpeed(activeItem.speed));
    leftText.textContent = parts.join(' · ') || (job.kind === 'playlist' ? `${job.item_count} 个视频` : '单视频');
    footer.append(leftText);

    if (isActive) {
      const cancelBtn = document.createElement('button');
      cancelBtn.type = 'button';
      cancelBtn.className = 'link-btn';
      cancelBtn.textContent = '取消';
      cancelBtn.addEventListener('click', async () => {
        cancelBtn.disabled = true;
        try {
          await appState.client.cancelJob(job.id);
          showToast('已请求取消任务', 'info');
          void refreshJobs(true);
        } catch (error) {
          showToast(errorMessage(error), 'error');
          cancelBtn.disabled = false;
        }
      });
      footer.append(cancelBtn);
    }

    li.append(footer);

    if (job.error && (job.status === 'failed' || job.status === 'partial')) {
      const errP = document.createElement('p');
      errP.className = 'job-error';
      errP.textContent = job.error;
      li.append(errP);
    }

    els.jobsList.append(li);
  }
}

// ------------------------------------------------------------------ server panel

function isCookieExpired(item) {
  return Boolean(item?.expires_at && item.expires_at * 1000 < Date.now());
}

function renderServerCookiesSection() {
  const cookies = appState.siteCookies || [];
  const bili = appState.bilibiliStatus;
  const biliLoggedIn = Boolean(bili?.logged_in);

  const totalCount = cookies.length + (biliLoggedIn ? 1 : 0);
  els.serverCookieCount.textContent = String(totalCount);

  if (biliLoggedIn) {
    els.serverBiliCookie.hidden = false;
    els.serverBiliBadge.textContent = bili.vip ? '已登录 · 大会员' : '已登录';
    const metaParts = [bili.uname || '已保存登录信息', 'bilibili.com / b23.tv'];
    if (bili.expires_at) metaParts.push(`有效期至 ${formatDate(bili.expires_at)}`);
    els.serverBiliMeta.textContent = metaParts.join(' · ');
  } else {
    els.serverBiliCookie.hidden = true;
  }

  els.serverGlobalCookie.hidden = !appState.hasGlobalCookies;
  els.serverCookiesList.innerHTML = '';

  if (cookies.length === 0) {
    els.serverCookiesList.hidden = true;
    els.serverCookiesEmpty.hidden = biliLoggedIn || appState.hasGlobalCookies;
    return;
  }

  els.serverCookiesEmpty.hidden = true;
  els.serverCookiesList.hidden = false;

  for (const item of cookies) {
    const li = document.createElement('li');
    li.className = `cookie-card ${item.enabled ? '' : 'is-disabled'}`.trim();

    const head = document.createElement('div');
    head.className = 'cookie-card-head';

    const nameEl = document.createElement('span');
    nameEl.className = 'cookie-card-name';
    nameEl.title = item.name;
    nameEl.textContent = item.name;

    const statusTag = document.createElement('span');
    if (!item.enabled) {
      statusTag.className = 'tag tag-slate';
      statusTag.textContent = '已停用';
    } else if (isCookieExpired(item)) {
      statusTag.className = 'tag tag-amber';
      statusTag.textContent = '可能已过期';
    } else {
      statusTag.className = 'tag tag-emerald';
      statusTag.textContent = '已启用';
    }

    head.append(nameEl, statusTag);
    li.append(head);

    if (Array.isArray(item.domains) && item.domains.length > 0) {
      const domainsWrap = document.createElement('div');
      domainsWrap.className = 'cookie-domains';
      for (const dom of item.domains) {
        const chip = document.createElement('span');
        chip.className = 'domain-chip';
        chip.textContent = dom === '*' ? '默认兜底 (*)' : dom;
        domainsWrap.append(chip);
      }
      li.append(domainsWrap);
    }

    const metaParts = [
      `共 ${item.cookie_count ?? 0} 条`,
      cookieFormatLabel(item.format),
    ];
    if (item.expires_at) metaParts.push(`有效期至 ${formatDate(item.expires_at)}`);
    if (item.updated_at) metaParts.push(`更新于 ${formatDate(item.updated_at, true)}`);

    const metaEl = document.createElement('div');
    metaEl.className = 'cookie-card-meta';
    metaEl.textContent = metaParts.join(' · ');
    li.append(metaEl);

    const actions = document.createElement('div');
    actions.className = 'cookie-card-actions';

    const toggleBtn = document.createElement('button');
    toggleBtn.type = 'button';
    toggleBtn.className = 'btn btn-ghost btn-xs';
    toggleBtn.textContent = item.enabled ? '停用' : '启用';
    toggleBtn.addEventListener('click', async () => {
      toggleBtn.disabled = true;
      try {
        const updated = await appState.client.updateCookie(item.id, { enabled: !item.enabled });
        const idx = appState.siteCookies.findIndex((c) => c.id === updated.id);
        if (idx >= 0) appState.siteCookies[idx] = updated;
        renderServerCookiesSection();
        renderCookieSyncBar();
        showToast(updated.enabled ? `已启用「${updated.name}」` : `已停用「${updated.name}」`, 'info');
      } catch (error) {
        toggleBtn.disabled = false;
        if (error instanceof ApiError && error.status === 401) {
          await handleAuthExpired();
          return;
        }
        showToast(errorMessage(error), 'error');
      }
    });

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    const confirming = appState.confirmDeleteCookieId === item.id;
    delBtn.className = confirming ? 'btn btn-danger-ghost btn-xs' : 'btn btn-ghost btn-xs';
    delBtn.textContent = confirming ? '确认删除？' : '删除';
    delBtn.addEventListener('click', async () => {
      if (appState.confirmDeleteCookieId !== item.id) {
        appState.confirmDeleteCookieId = item.id;
        renderServerCookiesSection();
        return;
      }
      delBtn.disabled = true;
      try {
        await appState.client.deleteCookie(item.id);
        appState.confirmDeleteCookieId = null;
        appState.siteCookies = appState.siteCookies.filter((c) => c.id !== item.id);
        renderServerCookiesSection();
        renderCookieSyncBar();
        showToast(`已删除「${item.name}」的 Cookie`, 'info');
      } catch (error) {
        delBtn.disabled = false;
        if (error instanceof ApiError && error.status === 401) {
          await handleAuthExpired();
          return;
        }
        showToast(errorMessage(error), 'error');
      }
    });

    actions.append(toggleBtn, delBtn);
    li.append(actions);
    els.serverCookiesList.append(li);
  }
}

function renderServerPanel() {
  const srv = appState.activeServer;
  if (!srv) return;
  els.activeServerName.textContent = srv.name;
  els.activeServerUrl.textContent = srv.url;
  els.activeServerMeta.textContent = srv.version
    ? `已登录 · 服务端版本 v${srv.version}`
    : '已登录';

  renderServerCookiesSection();

  const servers = appState.extState?.servers || [];
  els.serverList.innerHTML = '';

  for (const item of servers) {
    const li = document.createElement('li');
    li.className = `server-item ${item.id === srv.id ? 'is-active' : ''}`;

    const info = document.createElement('div');
    info.className = 'server-item-info';

    const nameEl = document.createElement('div');
    nameEl.className = 'server-item-name';
    nameEl.textContent = item.name;

    const urlEl = document.createElement('div');
    urlEl.className = 'server-item-url';
    urlEl.textContent = item.url;

    info.append(nameEl, urlEl);
    li.append(info);

    if (item.id === srv.id) {
      const tag = document.createElement('span');
      tag.className = 'tag tag-cyan';
      tag.textContent = '当前';
      li.append(tag);
    } else {
      const switchBtn = document.createElement('button');
      switchBtn.type = 'button';
      switchBtn.className = 'btn btn-ghost btn-xs';
      switchBtn.textContent = '切换';
      switchBtn.addEventListener('click', async () => {
        await setActiveServer(item.id);
        await bootstrap();
      });
      li.append(switchBtn);
    }

    els.serverList.append(li);
  }
}

async function handleLogout() {
  const srv = appState.activeServer;
  if (!srv) return;
  try {
    await appState.client?.logout();
  } catch {
    // 即使网络失败也清理本地令牌
  }
  await patchServer(srv.id, { token: null });
  appState.extState = await loadState();
  appState.activeServer =
    appState.extState.servers.find((s) => s.id === srv.id) ?? null;
  appState.client = null;
  stopJobsPolling();
  showToast('已退出登录', 'info');
  renderAuthView();
}

// ------------------------------------------------------------------ lifecycle & bootstrap

function getSyncableTabContext() {
  const tab = appState.activeTab;
  const tabUrl = tab?.url || '';
  if (!/^https?:\/\//i.test(tabUrl)) return null;
  try {
    const parsed = new URL(tabUrl);
    if (appState.activeServer?.url && new URL(appState.activeServer.url).origin === parsed.origin) {
      return null;
    }
    const rootDomain = extractRootDomain(parsed.hostname);
    if (!rootDomain) return null;
    return { tabId: tab.id, url: tabUrl, rootDomain };
  } catch {
    return null;
  }
}

function renderCookieSyncBar() {
  const ctx = getSyncableTabContext();
  if (!ctx) {
    els.cookieSyncBar.hidden = true;
    return;
  }

  const matched = findMatchingSiteCookie(appState.siteCookies, ctx.rootDomain);
  appState.matchedSiteCookie = matched;
  els.cookieSyncBar.hidden = false;
  els.cookieDomain.textContent = ctx.rootDomain;

  if (matched) {
    els.cookieStatusTag.hidden = false;
    els.cookieStatusTag.className = matched.enabled ? 'tag tag-emerald' : 'tag tag-amber';
    els.cookieStatusTag.textContent = matched.enabled
      ? `已同步 · ${matched.cookie_count} 条`
      : `已停用 · ${matched.cookie_count} 条`;
    els.cookieBarDesc.textContent = `服务端配置：${matched.name}`;
    els.btnSyncCookie.textContent = '更新 Cookie';
  } else {
    els.cookieStatusTag.hidden = true;
    els.cookieBarDesc.textContent = '遇到登录或 WAF 验证时可一键同步当前站点 Cookie';
    els.btnSyncCookie.textContent = '一键添加 Cookie';
  }
}

async function refreshSiteCookies(silent = true) {
  if (!appState.client) return;
  if (!silent) setBanner(els.serverCookiesError, '');
  try {
    const [cookiesRes, biliRes] = await Promise.all([
      appState.client.listCookies(),
      appState.client.bilibiliStatus().catch(() => null),
    ]);
    appState.siteCookies = Array.isArray(cookiesRes?.cookies) ? cookiesRes.cookies : [];
    appState.hasGlobalCookies = Boolean(cookiesRes?.global_cookies_file);
    appState.bilibiliStatus = biliRes;
    appState.confirmDeleteCookieId = null;
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) {
      await handleAuthExpired();
      return;
    }
    if (!silent) {
      setBanner(els.serverCookiesError, `读取服务器 Cookie 失败：${errorMessage(error)}`, 'error');
    }
  }
  renderCookieSyncBar();
  if (appState.currentTabName === 'server') {
    renderServerCookiesSection();
  }
}

async function handleSyncCurrentCookie() {
  if (!appState.client || !appState.activeServer || appState.syncingCookie) return;
  const ctx = getSyncableTabContext();
  if (!ctx) {
    showToast('当前页面不支持同步 Cookie', 'info');
    return;
  }

  appState.syncingCookie = true;
  const prevProbeFailed = !els.probeError.hidden && Boolean(els.probeError.textContent.trim());
  els.btnSyncCookie.disabled = true;
  els.btnSyncCookie.textContent = '同步中…';

  try {
    const result = await syncPageCookiesToServer({
      client: appState.client,
      serverUrl: appState.activeServer.url,
      tabId: ctx.tabId,
      url: ctx.url,
    });
    const verb = result.action === 'updated' ? '已更新' : '已添加';
    await refreshSiteCookies();
    els.btnSyncCookie.textContent = '已同步 ✓';
    showToast(`${verb} ${result.name}（${result.count} 条 Cookie）到服务器`, 'success');

    // 如果刚才探测失败（例如触发登录或 WAF 拦截），同步完成后自动重试探测
    if (prevProbeFailed && els.probeUrlInput.value.trim()) {
      void runProbe(els.probeUrlInput.value);
    }

    setTimeout(() => {
      renderCookieSyncBar();
      els.btnSyncCookie.disabled = false;
    }, 1600);
  } catch (error) {
    els.btnSyncCookie.disabled = false;
    renderCookieSyncBar();
    if (error instanceof ApiError && error.status === 401) {
      await handleAuthExpired();
      return;
    }
    showToast(errorMessage(error), 'error');
  } finally {
    appState.syncingCookie = false;
  }
}

async function enterMainView() {
  const srv = appState.activeServer;
  setHeaderStatus('online', srv.name);
  els.btnOpenWeb.hidden = false;
  showView('main');
  switchTab('probe');

  await loadActiveTab();
  renderCookieSyncBar();
  await loadSniffedMedia(true);
  void refreshSiteCookies();
  void refreshJobs(true);

  // 若开启“视频页自动探测”且当前页属于知名视频平台，自动探测一次
  const tabUrl = els.probeUrlInput.value.trim();
  if (
    appState.extState?.prefs?.autoProbeVideoPage &&
    tabUrl &&
    matchVideoPlatform(tabUrl).matched
  ) {
    void runProbe(tabUrl);
  }
}

async function bootstrap() {
  showView('loading');
  setHeaderStatus('', '连接中…');
  clearProbeResult();

  const extState = await loadState();
  appState.extState = extState;
  const active =
    extState.servers.find((s) => s.id === extState.activeServerId) ?? null;
  appState.activeServer = active;

  if (!active) {
    renderAuthView();
    return;
  }

  const client = new NasApiClient(active.url, active.token);
  try {
    const [health, me] = await Promise.all([
      client.health().catch(() => null),
      client.me(),
    ]);
    if (health?.version && health.version !== active.version) {
      await patchServer(active.id, { version: health.version });
      active.version = health.version;
    }
    if (me?.authenticated) {
      appState.client = client;
      await enterMainView();
      return;
    }
    // 未登录或令牌失效
    if (active.token) {
      await patchServer(active.id, { token: null });
      active.token = null;
    }
    renderAuthView();
  } catch (error) {
    renderAuthView();
    setBanner(
      els.authStatusBanner,
      `无法连接到 ${active.name}：${errorMessage(error)}`,
      'error',
    );
  }
}

// ------------------------------------------------------------------ event wiring

function bindEvents() {
  els.btnOpenWeb.addEventListener('click', () => openExternal(appState.activeServer?.url));
  els.btnJobsOpenWeb.addEventListener('click', () => openExternal(appState.activeServer?.url));

  const openOptions = () => chrome.runtime.openOptionsPage();
  els.btnOpenOptions.addEventListener('click', openOptions);
  els.btnAuthManage.addEventListener('click', openOptions);
  els.btnServerOptions.addEventListener('click', openOptions);

  els.serverPill.addEventListener('click', () => {
    if (!els.viewMain.hidden) {
      switchTab(appState.currentTabName === 'server' ? 'probe' : 'server');
    } else {
      openOptions();
    }
  });

  els.authServerSelect.addEventListener('change', async () => {
    const nextId = els.authServerSelect.value;
    await setActiveServer(nextId);
    await bootstrap();
  });

  els.btnAuthNewServer.addEventListener('click', () => {
    renderAuthView({ addingNew: !appState.addingNewServerInAuth });
  });

  els.btnTestConn.addEventListener('click', () => void handleTestConnectionInAuth());
  els.authForm.addEventListener('submit', (e) => void handleAuthSubmit(e));

  for (const tabBtn of els.tabs) {
    tabBtn.addEventListener('click', () => switchTab(tabBtn.dataset.tab));
  }

  els.probeUrlInput.addEventListener('input', () => {
    updateUrlInputMeta(els.probeUrlInput.value);
  });

  els.probeUrlInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      void runProbe();
    }
  });

  els.btnClearUrl.addEventListener('click', () => {
    els.probeUrlInput.value = '';
    updateUrlInputMeta('');
    clearProbeResult();
    els.probeUrlInput.focus();
  });

  els.btnFillTab.addEventListener('click', () => {
    const tabUrl = appState.activeTab?.url || '';
    if (!/^https?:\/\//i.test(tabUrl)) {
      showToast('当前标签页不是普通网页', 'info');
      return;
    }
    els.probeUrlInput.value = tabUrl;
    updateUrlInputMeta(tabUrl);
  });

  els.btnProbe.addEventListener('click', () => void runProbe());
  els.btnQuickSend.addEventListener('click', () => void handleQuickSend());
  els.btnSyncCookie.addEventListener('click', () => void handleSyncCurrentCookie());

  els.videoThumb.addEventListener('error', () => {
    els.videoThumb.hidden = true;
    els.videoThumbFallback.hidden = false;
  });

  els.videoThumbVideo.addEventListener('error', () => {
    els.videoThumbVideo.hidden = true;
    els.videoThumbFallback.hidden = false;
  });

  els.btnPreviewVideo.addEventListener('click', () => {
    appState.singleVideoPreviewOpen = !appState.singleVideoPreviewOpen;
    renderSingleVideoInlinePreview();
  });

  els.btnDownloadVideo.addEventListener('click', () => {
    const v = appState.probeResult?.video;
    if (!v) return;
    void submitJobPayload(
      buildVideoJobPayload({
        url: appState.probeTargetUrl,
        title: v.title,
        duration: v.duration,
        thumbnail: v.thumbnail,
        referer: appState.probeReferer || currentTabReferer(),
        userAgent: navigator.userAgent,
      }),
      els.btnDownloadVideo,
    );
  });

  els.playlistSearch.addEventListener('input', () => renderPlaylistEntries());

  els.btnPlaylistToggleAll.addEventListener('click', () => {
    const filtered = getFilteredPlaylistEntries();
    const allSelected =
      filtered.length > 0 && filtered.every((e) => appState.playlistSelected.has(e.index));
    for (const entry of filtered) {
      if (allSelected) appState.playlistSelected.delete(entry.index);
      else appState.playlistSelected.add(entry.index);
    }
    renderPlaylistEntries();
  });

  els.btnPlaylistCurrent.addEventListener('click', () => {
    const v = appState.probeResult?.video;
    if (!v) return;
    void submitJobPayload(
      buildVideoJobPayload({
        url: appState.probeTargetUrl,
        title: v.title,
        duration: v.duration,
        thumbnail: v.thumbnail,
        referer: appState.probeReferer || currentTabReferer(),
        userAgent: navigator.userAgent,
      }),
      els.btnPlaylistCurrent,
    );
  });

  els.btnPlaylistAll.addEventListener('click', () => {
    const pl = appState.probeResult?.playlist;
    if (!pl) return;
    void submitJobPayload(
      buildPlaylistJobPayload({
        url: appState.probeTargetUrl,
        playlist: pl,
        entries: pl.entries,
        referer: appState.probeReferer || currentTabReferer(),
        userAgent: navigator.userAgent,
      }),
      els.btnPlaylistAll,
    );
  });

  els.btnPlaylistSelected.addEventListener('click', () => {
    const pl = appState.probeResult?.playlist;
    if (!pl || appState.playlistSelected.size === 0) return;
    const picked = pl.entries.filter((e) => appState.playlistSelected.has(e.index));
    void submitJobPayload(
      buildPlaylistJobPayload({
        url: appState.probeTargetUrl,
        playlist: pl,
        entries: picked,
        referer: appState.probeReferer || currentTabReferer(),
        userAgent: navigator.userAgent,
      }),
      els.btnPlaylistSelected,
    );
  });

  els.btnRescan.addEventListener('click', async () => {
    await loadSniffedMedia(true);
    showToast(`扫描完成，发现 ${appState.sniffedItems.length} 个媒体资源`, 'info');
  });

  els.btnClearSniff.addEventListener('click', async () => {
    const tabId = appState.activeTab?.id;
    if (typeof tabId === 'number' && tabId >= 0) {
      await chrome.runtime.sendMessage({ type: 'CLEAR_TAB_MEDIA', tabId }).catch(() => {});
    }
    appState.sniffedItems = [];
    renderSniffedMedia();
  });

  els.btnRefreshJobs.addEventListener('click', () => void refreshJobs());

  els.btnServerTest.addEventListener('click', async () => {
    if (!appState.client) return;
    els.btnServerTest.disabled = true;
    els.btnServerTest.textContent = '检测中…';
    try {
      const start = performance.now();
      const health = await appState.client.health();
      const ms = Math.round(performance.now() - start);
      showToast(`服务器在线 · v${health?.version || '?'}（${ms} ms）`, 'success');
    } catch (error) {
      showToast(errorMessage(error), 'error');
    } finally {
      els.btnServerTest.disabled = false;
      els.btnServerTest.textContent = '测试连通性';
    }
  });

  els.btnServerLogout.addEventListener('click', () => void handleLogout());
  els.btnRefreshCookies.addEventListener('click', () => void refreshSiteCookies(false));

  window.addEventListener('unload', () => stopJobsPolling());
}

initAccessibleValidation(document);
bindEvents();
void bootstrap();
