/**
 * 页面内容探测器：
 * - 扫描 DOM 中的 <video>、<source>、og:video 与常见视频平台嵌入 iframe
 * - 提取视频封面（poster / og:image / JSON-LD / 嵌入平台缩略图 / 视频首帧截图）与分辨率时长信息
 */

(() => {
  const EMBED_PATTERNS = [
    {
      re: /^https?:\/\/(?:www\.)?(?:youtube\.com|youtube-nocookie\.com)\/embed\/([A-Za-z0-9_-]{11})/i,
      toUrl: (m) => `https://www.youtube.com/watch?v=${m[1]}`,
      toPoster: (m) => `https://i.ytimg.com/vi/${m[1]}/hqdefault.jpg`,
      label: 'YouTube 嵌入视频',
    },
    {
      re: /^https?:\/\/player\.bilibili\.com\/player\.html\?([^#]+)/i,
      toUrl: (m) => {
        const params = new URLSearchParams(m[1]);
        const bvid = params.get('bvid');
        if (bvid) return `https://www.bilibili.com/video/${bvid}`;
        const aid = params.get('aid');
        if (aid) return `https://www.bilibili.com/video/av${aid}`;
        return null;
      },
      toPoster: () => null,
      label: 'B 站嵌入视频',
    },
    {
      re: /^https?:\/\/player\.vimeo\.com\/video\/(\d+)/i,
      toUrl: (m) => `https://vimeo.com/${m[1]}`,
      toPoster: () => null,
      label: 'Vimeo 嵌入视频',
    },
    {
      re: /^https?:\/\/(?:www\.)?dailymotion\.com\/embed\/video\/([A-Za-z0-9]+)/i,
      toUrl: (m) => `https://www.dailymotion.com/video/${m[1]}`,
      toPoster: (m) => `https://www.dailymotion.com/thumbnail/video/${m[1]}`,
      label: 'Dailymotion 嵌入视频',
    },
  ];

  function toAbsoluteHttpUrl(raw) {
    if (!raw || typeof raw !== 'string') return null;
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith('blob:') || trimmed.startsWith('data:')) return null;
    try {
      const resolved = new URL(trimmed, location.href);
      if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') return null;
      return resolved.href;
    } catch {
      return null;
    }
  }

  function guessKindFromUrl(url) {
    if (/\.m3u8(\?|$)/i.test(url)) return 'HLS';
    if (/\.mpd(\?|$)/i.test(url)) return 'DASH';
    if (/\.mp4(\?|$)/i.test(url)) return 'MP4';
    if (/\.webm(\?|$)/i.test(url)) return 'WEBM';
    if (/\.mkv(\?|$)/i.test(url)) return 'MKV';
    if (/\.mov(\?|$)/i.test(url)) return 'MOV';
    if (/\.flv(\?|$)/i.test(url)) return 'FLV';
    return 'VIDEO';
  }

  /**
   * 尝试从已就绪的 <video> 元素抓取低体积缩略图帧（跨域受保护时静默回退）。
   * @param {HTMLVideoElement} video
   * @returns {string | null}
   */
  function captureVideoFrame(video) {
    try {
      if (!video || video.readyState < 2 || !video.videoWidth || !video.videoHeight) {
        return null;
      }
      const targetW = Math.min(240, video.videoWidth);
      const targetH = Math.max(1, Math.round((targetW * video.videoHeight) / video.videoWidth));
      const canvas = document.createElement('canvas');
      canvas.width = targetW;
      canvas.height = targetH;
      const ctx = canvas.getContext('2d');
      if (!ctx) return null;
      ctx.drawImage(video, 0, 0, targetW, targetH);
      const dataUrl = canvas.toDataURL('image/jpeg', 0.72);
      return dataUrl && dataUrl.length < 48000 ? dataUrl : null;
    } catch {
      return null;
    }
  }

  function findJsonLdThumbnail() {
    const scripts = document.querySelectorAll('script[type="application/ld+json"]');
    for (const script of scripts) {
      try {
        const parsed = JSON.parse(script.textContent || '');
        const nodes = Array.isArray(parsed)
          ? parsed
          : Array.isArray(parsed?.['@graph'])
            ? parsed['@graph']
            : [parsed];
        for (const node of nodes) {
          if (!node || typeof node !== 'object') continue;
          const thumb = node.thumbnailUrl || node.image;
          const candidate = Array.isArray(thumb)
            ? thumb[0]
            : typeof thumb === 'object' && thumb
              ? thumb.url
              : thumb;
          const abs = toAbsoluteHttpUrl(candidate);
          if (abs) return abs;
        }
      } catch {
        // ignore invalid JSON-LD
      }
    }
    return null;
  }

  function extractPagePoster(videos) {
    // 1. 优先使用页面 <video poster="...">
    for (const video of videos) {
      const poster = toAbsoluteHttpUrl(video.getAttribute('poster') || video.poster);
      if (poster) return poster;
    }

    // 2. OpenGraph / Twitter 封面图
    const metaSelectors = [
      'meta[property="og:image:secure_url"]',
      'meta[property="og:image"]',
      'meta[name="twitter:image"]',
      'meta[itemprop="thumbnailUrl"]',
      'link[rel="image_src"]',
    ];
    for (const selector of metaSelectors) {
      const el = document.querySelector(selector);
      const raw = el?.getAttribute('content') || el?.getAttribute('href');
      const abs = toAbsoluteHttpUrl(raw);
      if (abs) return abs;
    }

    // 3. JSON-LD VideoObject 封面
    const ldThumb = findJsonLdThumbnail();
    if (ldThumb) return ldThumb;

    // 4. 尝试从活跃 <video> 抓取当前帧
    for (const video of videos) {
      const frame = captureVideoFrame(video);
      if (frame) return frame;
    }

    return null;
  }

  function scanDomMedia() {
    const found = new Map();
    const isTopFrame = window === window.top;
    // 子 iframe（如第三方播放器框架）的 document.title 往往是 "CJCJ" 等无意义占位符，不作为视频标题
    const pageTitle = isTopFrame ? (document.title || '').trim() : '';
    const videos = [...document.querySelectorAll('video')];
    const pagePoster = extractPagePoster(videos);
    let hasBlobVideo = false;
    let videoDuration = null;
    let videoResolution = null;

    const add = (url, kind, extra = {}) => {
      if (!url || found.has(url)) return;
      found.set(url, {
        url,
        kind,
        title: extra.title || pageTitle,
        poster: extra.poster || pagePoster || null,
        duration: extra.duration ?? null,
        resolution: extra.resolution ?? null,
        source: 'dom',
        fromIframe: !isTopFrame,
      });
    };

    // 1. <video> 与 <source>
    videos.forEach((video) => {
      const rawSrc = video.currentSrc || video.getAttribute('src') || '';
      const dur =
        Number.isFinite(video.duration) && video.duration > 0 && video.duration < 86400 * 7
          ? video.duration
          : null;
      const res =
        video.videoWidth > 0 && video.videoHeight > 0
          ? `${video.videoWidth}x${video.videoHeight}`
          : null;
      if (dur && videoDuration === null) videoDuration = dur;
      if (res && videoResolution === null) videoResolution = res;

      const videoPoster =
        toAbsoluteHttpUrl(video.getAttribute('poster') || video.poster) ||
        captureVideoFrame(video) ||
        pagePoster;

      if (rawSrc.startsWith('blob:')) {
        hasBlobVideo = true;
      } else {
        const abs = toAbsoluteHttpUrl(rawSrc);
        if (abs) {
          add(abs, guessKindFromUrl(abs), {
            poster: videoPoster,
            duration: dur,
            resolution: res,
          });
        }
      }
      video.querySelectorAll('source').forEach((source) => {
        const abs = toAbsoluteHttpUrl(source.getAttribute('src'));
        if (abs) {
          add(abs, guessKindFromUrl(abs), {
            poster: videoPoster,
            duration: dur,
            resolution: res,
          });
        }
      });
    });

    // 2. OpenGraph video meta tags
    document
      .querySelectorAll(
        'meta[property="og:video"], meta[property="og:video:url"], meta[property="og:video:secure_url"]',
      )
      .forEach((meta) => {
        const abs = toAbsoluteHttpUrl(meta.getAttribute('content'));
        if (!abs) return;
        const kind = guessKindFromUrl(abs);
        if (kind !== 'VIDEO' || /\.(mp4|m3u8|mpd|webm)/i.test(abs)) {
          add(abs, kind, { poster: pagePoster });
        }
      });

    // 3. 常见视频平台嵌入 iframe
    document.querySelectorAll('iframe[src]').forEach((frame) => {
      const abs = toAbsoluteHttpUrl(frame.getAttribute('src'));
      if (!abs) return;
      for (const rule of EMBED_PATTERNS) {
        const match = abs.match(rule.re);
        if (match) {
          const canonical = rule.toUrl(match);
          if (canonical) {
            add(canonical, 'EMBED', {
              title: frame.title || pageTitle || rule.label,
              poster: rule.toPoster(match) || pagePoster,
            });
          }
          break;
        }
      }
    });

    return {
      items: [...found.values()],
      hasBlobVideo,
      title: pageTitle,
      pagePoster,
      videoDuration,
      videoResolution,
    };
  }

  function reportOnce() {
    try {
      const { items } = scanDomMedia();
      if (items.length > 0 && chrome?.runtime?.sendMessage) {
        chrome.runtime.sendMessage({ type: 'REPORT_DOM_MEDIA', items }).catch(() => {});
      }
    } catch {
      // ignore
    }
  }

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message?.type === 'SCAN_DOM_MEDIA') {
      sendResponse(scanDomMedia());
      return false;
    }
    return false;
  });

  // 动态加载的播放器（尤其是 iframe 内）在视频就绪时补报一次
  document.addEventListener(
    'loadedmetadata',
    (event) => {
      if (event.target instanceof HTMLVideoElement) {
        reportOnce();
      }
    },
    true,
  );

  reportOnce();
})();
