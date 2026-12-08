/**
 * 当前页面 Cookie 采集、Netscape cookies.txt 格式化与服务端同步辅助。
 */

const MULTI_PART_TLDS = new Set([
  'co.uk',
  'org.uk',
  'ac.uk',
  'gov.uk',
  'com.cn',
  'net.cn',
  'org.cn',
  'gov.cn',
  'edu.cn',
  'com.tw',
  'org.tw',
  'com.hk',
  'org.hk',
  'co.jp',
  'ne.jp',
  'or.jp',
  'co.kr',
  'com.au',
  'net.au',
  'com.br',
  'com.sg',
  'com.my',
]);

const SITE_PRESETS = [
  { match: ['youtube.com', 'youtu.be'], name: 'YouTube', domains: ['youtube.com', 'youtu.be'] },
  { match: ['x.com', 'twitter.com'], name: 'X / Twitter', domains: ['x.com', 'twitter.com'] },
  { match: ['bilibili.com', 'b23.tv'], name: '哔哩哔哩', domains: ['bilibili.com', 'b23.tv'] },
  { match: ['douyin.com', 'iesdouyin.com'], name: '抖音', domains: ['douyin.com', 'iesdouyin.com'] },
  { match: ['tiktok.com'], name: 'TikTok', domains: ['tiktok.com'] },
  { match: ['instagram.com'], name: 'Instagram', domains: ['instagram.com'] },
  { match: ['vimeo.com'], name: 'Vimeo', domains: ['vimeo.com'] },
  { match: ['twitch.tv'], name: 'Twitch', domains: ['twitch.tv'] },
  { match: ['nicovideo.jp'], name: 'NicoNico', domains: ['nicovideo.jp'] },
];

const IP_RE = /^(\d{1,3}\.){3}\d{1,3}$/;

function cleanField(value) {
  return String(value ?? '').replace(/[\t\r\n]/g, '');
}

/**
 * 从主机名提取可注册根域名（如 www.youtube.com -> youtube.com，a.b.co.uk -> b.co.uk）。
 * @param {string} hostname
 * @returns {string | null}
 */
export function extractRootDomain(hostname) {
  const host = (hostname || '').trim().toLowerCase().replace(/^\.+|\.+$/g, '');
  if (!host || host === 'localhost' || host.includes(':') || IP_RE.test(host)) {
    return null;
  }
  const parts = host.split('.').filter(Boolean);
  if (parts.length < 2) return null;
  const lastTwo = parts.slice(-2).join('.');
  if (parts.length >= 3 && MULTI_PART_TLDS.has(lastTwo)) {
    return parts.slice(-3).join('.');
  }
  return lastTwo;
}

/**
 * 根据根域名推断站点名称与适用域名列表。
 * @param {string} rootDomain
 * @returns {{ name: string, domains: string[] }}
 */
export function resolveSiteCookieMeta(rootDomain) {
  const normalized = (rootDomain || '').trim().toLowerCase();
  for (const preset of SITE_PRESETS) {
    if (preset.match.includes(normalized)) {
      return { name: preset.name, domains: [...preset.domains] };
    }
  }
  return { name: normalized, domains: [normalized] };
}

/**
 * 将 Chrome cookies 数组转换为标准 Netscape cookies.txt 内容。
 * @param {Array<{ domain: string, hostOnly?: boolean, path?: string, secure?: boolean, httpOnly?: boolean, expirationDate?: number, name: string, value: string }>} cookies
 * @param {number} [nowSeconds]
 * @returns {{ content: string, count: number }}
 */
export function formatNetscapeCookies(cookies, nowSeconds = Math.floor(Date.now() / 1000)) {
  const deduped = new Map();
  for (const c of cookies || []) {
    if (!c || !c.name) continue;
    // 跳过已过期的 Cookie
    if (typeof c.expirationDate === 'number' && c.expirationDate > 0 && c.expirationDate < nowSeconds) {
      continue;
    }
    const rawDomain = cleanField((c.domain || '').trim());
    if (!rawDomain) continue;
    const includeSubdomains = typeof c.hostOnly === 'boolean' ? !c.hostOnly : rawDomain.startsWith('.');
    const domain = includeSubdomains
      ? rawDomain.startsWith('.')
        ? rawDomain
        : `.${rawDomain}`
      : rawDomain.replace(/^\.+/, '');
    const path = cleanField((c.path || '/').trim()) || '/';
    const name = cleanField(c.name.trim());
    if (!name) continue;
    const value = cleanField(c.value ?? '');
    const key = `${domain}\t${path}\t${name}`;
    deduped.set(key, {
      domain,
      includeSubdomains,
      path,
      secure: Boolean(c.secure),
      httpOnly: Boolean(c.httpOnly),
      expires:
        typeof c.expirationDate === 'number' && Number.isFinite(c.expirationDate)
          ? Math.max(0, Math.floor(c.expirationDate))
          : 0,
      name,
      value,
    });
  }

  const lines = [
    '# Netscape HTTP Cookie File',
    '# Exported by NAS Media Down Chrome Extension',
  ];

  for (const entry of deduped.values()) {
    const domainCol = entry.httpOnly ? `#HttpOnly_${entry.domain}` : entry.domain;
    lines.push(
      [
        domainCol,
        entry.includeSubdomains ? 'TRUE' : 'FALSE',
        entry.path,
        entry.secure ? 'TRUE' : 'FALSE',
        String(entry.expires),
        entry.name,
        entry.value,
      ].join('\t'),
    );
  }

  return {
    content: `${lines.join('\n')}\n`,
    count: deduped.size,
  };
}

/**
 * 在服务端已有站点 Cookie 列表中查找匹配当前站点的配置。
 * 优先匹配包含根域名或预设域名的条目。
 * @param {Array<{ id: string, name: string, domains: string[], cookie_count?: number, enabled?: boolean }>} list
 * @param {string} rootDomain
 */
export function findMatchingSiteCookie(list, rootDomain) {
  if (!Array.isArray(list) || !rootDomain) return null;
  const meta = resolveSiteCookieMeta(rootDomain);
  const targetSet = new Set([rootDomain.toLowerCase(), ...meta.domains.map((d) => d.toLowerCase())]);

  return (
    list.find(
      (item) =>
        Array.isArray(item.domains) &&
        item.domains.some((d) => targetSet.has(String(d || '').toLowerCase())),
    ) || null
  );
}

/**
 * 读取指定标签页所属 Cookie Store 中的当前站点全部 Cookie。
 * @param {{ tabId?: number, url: string }} tabInfo
 */
export async function collectTabCookies({ tabId, url }) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error('当前页面不是有效的 http/https 网址');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('仅支持同步普通 http/https 网页的 Cookie');
  }

  const rootDomain = extractRootDomain(parsed.hostname);
  if (!rootDomain) {
    throw new Error('当前地址为本地或 IP 地址，无法作为站点 Cookie 域名同步');
  }

  let storeId;
  if (typeof tabId === 'number' && tabId >= 0) {
    try {
      const stores = await chrome.cookies.getAllCookieStores();
      const matched = stores.find((s) => Array.isArray(s.tabIds) && s.tabIds.includes(tabId));
      if (matched) storeId = matched.id;
    } catch {
      // 回退默认 Cookie Store
    }
  }

  const queryBase = storeId ? { storeId } : {};
  const [byDomain, byUrl] = await Promise.all([
    chrome.cookies.getAll({ ...queryBase, domain: rootDomain }),
    chrome.cookies.getAll({ ...queryBase, url: parsed.href }),
  ]);

  const combined = [...byDomain, ...byUrl];
  const { content, count } = formatNetscapeCookies(combined);
  const meta = resolveSiteCookieMeta(rootDomain);

  return {
    rootDomain,
    hostname: parsed.hostname.toLowerCase(),
    name: meta.name,
    domains: meta.domains,
    content,
    count,
  };
}

/**
 * 一键同步当前页面 Cookie 到 NAS 服务端（已存在对应域名配置时自动更新，否则新建）。
 * @param {{ client: import('./api.js').NasApiClient, serverUrl: string, tabId?: number, url: string }} params
 */
export async function syncPageCookiesToServer({ client, serverUrl, tabId, url }) {
  // 防止误把 NAS 自己的会话 Cookie 同步上去
  try {
    const pageOrigin = new URL(url).origin;
    const nasOrigin = new URL(serverUrl).origin;
    if (pageOrigin === nasOrigin) {
      throw new Error('当前页面是 NAS 下载服务本身，无需同步其 Cookie');
    }
  } catch (err) {
    if (err instanceof Error && err.message.includes('无需同步')) throw err;
  }

  const collected = await collectTabCookies({ tabId, url });
  if (collected.count === 0) {
    throw new Error(`未在 ${collected.rootDomain} 找到可导出的有效 Cookie，请先在该网站登录`);
  }

  const listRes = await client.listCookies();
  const existing = findMatchingSiteCookie(listRes?.cookies || [], collected.rootDomain);

  if (existing) {
    const updated = await client.updateCookie(existing.id, {
      content: collected.content,
      enabled: true,
    });
    return {
      action: 'updated',
      cookie: updated,
      count: updated?.cookie_count ?? collected.count,
      rootDomain: collected.rootDomain,
      name: updated?.name || existing.name,
    };
  }

  const created = await client.createCookie({
    name: collected.name,
    domains: collected.domains,
    content: collected.content,
    enabled: true,
  });
  return {
    action: 'created',
    cookie: created,
    count: created?.cookie_count ?? collected.count,
    rootDomain: collected.rootDomain,
    name: created?.name || collected.name,
  };
}
