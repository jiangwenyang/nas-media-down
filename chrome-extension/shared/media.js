/**
 * URL 规范化、视频站点识别与网络流媒体嗅探规则。
 */

const URL_EXTRACT_RE = /https?:\/\/[A-Za-z0-9\-._~:/?#[\]@!$&'()*+,;=%]+/i;
const TRAILING_PUNCT_RE = /[.,;:!?)\]}>，。；：！？、】」』》〉"']+$/;

/**
 * 规范化 NAS 服务器根地址（支持省略协议、尾斜杠以及反向代理路径前缀）。
 * @param {string} raw
 * @returns {string | null}
 */
export function normalizeServerUrl(raw) {
  let value = (raw || '').trim();
  if (!value) return null;
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(value)) {
    value = `http://${value}`;
  }
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    if (!parsed.hostname) return null;
    const cleanPath = parsed.pathname.replace(/\/+$/, '');
    return `${parsed.origin}${cleanPath}`;
  } catch {
    return null;
  }
}

/**
 * 从粘贴的网址或 App 分享文本中提取首个 http/https 链接。
 * @param {string} text
 * @returns {string | null}
 */
export function extractUrl(text) {
  const match = (text || '').trim().match(URL_EXTRACT_RE);
  if (!match) return null;
  const cleaned = match[0].replace(TRAILING_PUNCT_RE, '');
  try {
    const parsed = new URL(cleaned);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    return parsed.href;
  } catch {
    return null;
  }
}

/**
 * 常见视频平台特征规则，用于判断是否适合在打开弹窗时自动探测。
 */
const VIDEO_PLATFORMS = [
  {
    name: 'YouTube',
    test: (u) =>
      /(^|\.)(youtube\.com|youtu\.be)$/i.test(u.hostname) &&
      (u.hostname.endsWith('youtu.be') ||
        /^\/(watch|shorts\/|live\/|playlist|embed\/)/.test(u.pathname)),
  },
  {
    name: '哔哩哔哩',
    test: (u) =>
      /(^|\.)(bilibili\.com|b23\.tv)$/i.test(u.hostname) &&
      (u.hostname.endsWith('b23.tv') ||
        /^\/(video\/|bangumi\/play\/|list\/|festival\/)/.test(u.pathname)),
  },
  {
    name: 'Vimeo',
    test: (u) => /(^|\.)vimeo\.com$/i.test(u.hostname) && /^\/\d+/.test(u.pathname),
  },
  {
    name: 'Twitch',
    test: (u) =>
      /(^|\.)twitch\.tv$/i.test(u.hostname) &&
      (/^\/videos\/\d+/.test(u.pathname) || /\/clip\//.test(u.pathname)),
  },
  {
    name: 'X / Twitter',
    test: (u) =>
      /(^|\.)(x\.com|twitter\.com)$/i.test(u.hostname) && /\/status\/\d+/.test(u.pathname),
  },
  {
    name: '抖音',
    test: (u) =>
      /(^|\.)douyin\.com$/i.test(u.hostname) &&
      (/^\/video\/\d+/.test(u.pathname) || u.searchParams.has('modal_id')),
  },
  {
    name: 'TikTok',
    test: (u) => /(^|\.)tiktok\.com$/i.test(u.hostname) && /\/video\/\d+/.test(u.pathname),
  },
  {
    name: 'AcFun',
    test: (u) => /(^|\.)acfun\.cn$/i.test(u.hostname) && /^\/v\/ac\d+/.test(u.pathname),
  },
  {
    name: 'Dailymotion',
    test: (u) => /(^|\.)dailymotion\.com$/i.test(u.hostname) && /^\/video\//.test(u.pathname),
  },
  {
    name: 'NicoNico',
    test: (u) => /(^|\.)nicovideo\.jp$/i.test(u.hostname) && /^\/watch\//.test(u.pathname),
  },
];

/**
 * 识别 URL 是否属于常见视频详情页或播放列表页。
 * @param {string} rawUrl
 * @returns {{ matched: boolean, platform: string | null }}
 */
export function matchVideoPlatform(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return { matched: false, platform: null };
    }
    for (const rule of VIDEO_PLATFORMS) {
      if (rule.test(parsed)) {
        return { matched: true, platform: rule.name };
      }
    }
  } catch {
    // ignore invalid URLs
  }
  return { matched: false, platform: null };
}

const IGNORED_SEGMENT_RE =
  /(?:^|[/_-])(seg|segment|chunk|frag|fragment|part|init|range)[-_]?\d*\.(m4s|mp4|ts|cmfv|cmfa)(\?|$)/i;
const IGNORED_EXT_RE = /\.(m4s|ts|vtt|srt|ass|png|jpe?g|gif|webp|svg|css|js|json|woff2?|ico)(\?|$)/i;
const AD_HOST_RE =
  /(doubleclick\.net|googlesyndication\.com|googleadservices\.com|adservice\.google|analytics\.)/i;

const DIRECT_EXT_MAP = [
  { re: /\.m3u8(\?|$)/i, kind: 'HLS', direct: true },
  { re: /\.mpd(\?|$)/i, kind: 'DASH', direct: true },
  { re: /\.mp4(\?|$)/i, kind: 'MP4', direct: true },
  { re: /\.m4v(\?|$)/i, kind: 'MP4', direct: true },
  { re: /\.webm(\?|$)/i, kind: 'WEBM', direct: true },
  { re: /\.mkv(\?|$)/i, kind: 'MKV', direct: true },
  { re: /\.mov(\?|$)/i, kind: 'MOV', direct: true },
  { re: /\.flv(\?|$)/i, kind: 'FLV', direct: true },
];

const MIME_KIND_MAP = [
  { re: /application\/(vnd\.apple\.mpegurl|x-mpegurl)|audio\/mpegurl/i, kind: 'HLS' },
  { re: /application\/dash\+xml/i, kind: 'DASH' },
  { re: /^video\/mp4/i, kind: 'MP4' },
  { re: /^video\/webm/i, kind: 'WEBM' },
  { re: /^video\/x-flv/i, kind: 'FLV' },
  { re: /^video\/quicktime/i, kind: 'MOV' },
  { re: /^video\/x-matroska/i, kind: 'MKV' },
  { re: /^video\//i, kind: 'VIDEO' },
];

/**
 * 判断一条网络请求是否为值得捕获的视频/流媒体资源。
 * @param {{ url: string, contentType?: string, contentLength?: number | null, serverOrigin?: string | null }} input
 * @returns {{ kind: string, url: string, size: number | null } | null}
 */
export function classifyMediaRequest({
  url,
  contentType = '',
  contentLength = null,
  serverOrigin = null,
}) {
  if (!url || (!url.startsWith('http://') && !url.startsWith('https://'))) {
    return null;
  }

  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }

  // 忽略发往用户自己 NAS 服务的预览/下载请求，避免自我嗅探
  if (serverOrigin && parsed.origin === serverOrigin) {
    return null;
  }

  if (AD_HOST_RE.test(parsed.hostname)) {
    return null;
  }

  // 忽略 YouTube / Bilibili 底层音视频分片（googlevideo / m4s）——这些页面应直接用网页链接交给 yt-dlp
  if (/(^|\.)googlevideo\.com$/i.test(parsed.hostname)) {
    return null;
  }
  if (/bilivideo\.(com|cn)$/i.test(parsed.hostname) && /\.m4s(\?|$)/i.test(parsed.pathname)) {
    return null;
  }

  if (IGNORED_SEGMENT_RE.test(parsed.pathname)) {
    return null;
  }

  const size = Number.isFinite(contentLength) && contentLength > 0 ? contentLength : null;
  const cleanMime = (contentType || '').split(';')[0].trim().toLowerCase();

  // 优先按扩展名识别（HLS/DASH/直链）
  for (const rule of DIRECT_EXT_MAP) {
    if (rule.re.test(parsed.pathname)) {
      // 过滤过小的 MP4 占位/缩略图预览（小于 80KB 且已知长度）
      if (rule.kind !== 'HLS' && rule.kind !== 'DASH' && size !== null && size < 80 * 1024) {
        return null;
      }
      return { kind: rule.kind, url: parsed.href, size };
    }
  }

  // 显式排除常见分片/静态资源扩展名
  if (IGNORED_EXT_RE.test(parsed.pathname)) {
    return null;
  }

  // 再按响应 Content-Type 识别（处理无扩展名的流媒体接口）
  if (cleanMime) {
    for (const rule of MIME_KIND_MAP) {
      if (rule.re.test(cleanMime)) {
        if (cleanMime === 'video/mp2t') return null; // HLS 分片
        if (rule.kind !== 'HLS' && rule.kind !== 'DASH' && size !== null && size < 80 * 1024) {
          return null;
        }
        return { kind: rule.kind, url: parsed.href, size };
      }
    }
  }

  return null;
}

/**
 * 判断 URL 是否为直接媒体流（可直接跳过耗时探测一键建单）。
 * @param {string} rawUrl
 * @returns {boolean}
 */
export function isDirectMediaUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    if (DIRECT_EXT_MAP.some((rule) => rule.re.test(parsed.pathname))) {
      return true;
    }
    for (const value of parsed.searchParams.values()) {
      if (DIRECT_EXT_MAP.some((rule) => rule.re.test(value))) {
        return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * 从媒体 URL 或页面标题生成易读的任务标题。
 * @param {string} mediaUrl
 * @param {string} [pageTitle]
 * @returns {string}
 */
export function guessMediaTitle(mediaUrl, pageTitle = '') {
  const trimmedTitle = (pageTitle || '').trim();
  if (trimmedTitle) {
    return trimmedTitle.slice(0, 200);
  }
  try {
    const parsed = new URL(mediaUrl);
    const segment = decodeURIComponent(parsed.pathname.split('/').filter(Boolean).pop() || '');
    const cleaned = segment.replace(/\.(m3u8|mpd|mp4|webm|mkv|mov|flv|m4v)$/i, '').trim();
    if (cleaned && cleaned.toLowerCase() !== 'index' && cleaned.toLowerCase() !== 'playlist') {
      return cleaned.slice(0, 200);
    }
    return parsed.hostname;
  } catch {
    return '网页视频';
  }
}

/**
 * 判断该媒体类型是否可直接由 Chrome 原生 <video> 播放预览。
 * @param {string} kind
 * @param {string} [rawUrl]
 * @returns {boolean}
 */
export function isBrowserPlayableVideo(kind, rawUrl = '') {
  if (kind === 'MP4' || kind === 'WEBM' || kind === 'MOV') return true;
  if (kind === 'VIDEO' && /\.(mp4|m4v|webm|mov)(\?|$)/i.test(rawUrl)) return true;
  return false;
}

/**
 * 解析 M3U8 文本，提取分辨率档位或估算总时长，供扩展预览卡片展示。
 * @param {string} text
 * @returns {{ type: 'master' | 'media', variants?: string[], maxResolution?: string | null, duration?: number | null, segments?: number } | null}
 */
export function parseHlsPreviewInfo(text) {
  if (!text || !text.includes('#EXTM3U')) return null;

  const lines = text.split(/\r?\n/);
  const resolutions = [];
  let variantCount = 0;
  let totalDuration = 0;
  let segmentCount = 0;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith('#EXT-X-STREAM-INF:')) {
      variantCount += 1;
      const resMatch = line.match(/RESOLUTION=(\d+x\d+)/i);
      if (resMatch) {
        resolutions.push(resMatch[1]);
      }
    } else if (line.startsWith('#EXTINF:')) {
      const dur = Number.parseFloat(line.slice('#EXTINF:'.length).split(',')[0]);
      if (Number.isFinite(dur) && dur > 0) {
        totalDuration += dur;
        segmentCount += 1;
      }
    }
  }

  if (variantCount > 0) {
    const uniqueRes = [...new Set(resolutions)].sort((a, b) => {
      const ah = Number.parseInt(a.split('x')[1] || '0', 10);
      const bh = Number.parseInt(b.split('x')[1] || '0', 10);
      return bh - ah;
    });
    return {
      type: 'master',
      variants: uniqueRes,
      maxResolution: uniqueRes[0] || null,
    };
  }

  if (segmentCount > 0) {
    return {
      type: 'media',
      duration: totalDuration,
      segments: segmentCount,
    };
  }

  return null;
}

/**
 * 构造单视频下载任务请求体。
 */
export function buildVideoJobPayload({
  url,
  title,
  duration = null,
  thumbnail = null,
  referer = null,
  userAgent = null,
}) {
  const payload = {
    url,
    kind: 'video',
    entries: [
      {
        index: 1,
        title: (title || '').trim() || guessMediaTitle(url),
        duration: duration ?? null,
        thumbnail: thumbnail ?? null,
      },
    ],
  };
  if (referer && /^https?:\/\//i.test(referer)) payload.referer = referer;
  if (userAgent && typeof userAgent === 'string') payload.user_agent = userAgent;
  return payload;
}

/**
 * 构造播放列表下载任务请求体。
 */
export function buildPlaylistJobPayload({
  url,
  playlist,
  entries,
  referer = null,
  userAgent = null,
}) {
  const payload = {
    url,
    kind: 'playlist',
    playlist_id: playlist.id ?? null,
    playlist_title: playlist.title || '播放列表',
    entries: entries.map((entry) => ({
      index: entry.index,
      title: entry.title || `第 ${entry.index} 个视频`,
      duration: entry.duration ?? null,
      thumbnail: entry.thumbnail ?? null,
    })),
  };
  if (referer && /^https?:\/\//i.test(referer)) payload.referer = referer;
  if (userAgent && typeof userAgent === 'string') payload.user_agent = userAgent;
  return payload;
}
