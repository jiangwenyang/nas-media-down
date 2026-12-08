import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { ApiError, NasApiClient, buildApiUrl } from '../shared/api.js';
import {
  extractRootDomain,
  findMatchingSiteCookie,
  formatNetscapeCookies,
  resolveSiteCookieMeta,
  syncPageCookiesToServer,
} from '../shared/cookies.js';
import {
  compactUrl,
  cookieFormatLabel,
  formatBytes,
  formatDate,
  formatDuration,
  formatSpeed,
  jobStatusMeta,
} from '../shared/format.js';
import {
  buildPlaylistJobPayload,
  buildVideoJobPayload,
  classifyMediaRequest,
  extractUrl,
  guessMediaTitle,
  isBrowserPlayableVideo,
  isDirectMediaUrl,
  matchVideoPlatform,
  normalizeServerUrl,
  parseHlsPreviewInfo,
} from '../shared/media.js';
import {
  getActiveServer,
  loadState,
  patchServer,
  removeServer,
  setActiveServer,
  updatePrefs,
  upsertServer,
} from '../shared/storage.js';

const extRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('manifest.json is valid MV3 and all referenced files exist', () => {
  const manifestPath = path.join(extRoot, 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  assert.equal(manifest.manifest_version, 3);
  assert.equal(manifest.background.type, 'module');
  assert.ok(manifest.permissions.includes('cookies'));

  const filesToCheck = [
    manifest.background.service_worker,
    manifest.action.default_popup,
    manifest.options_ui.page,
    ...Object.values(manifest.icons),
    ...Object.values(manifest.action.default_icon),
    ...manifest.content_scripts.flatMap((cs) => cs.js),
  ];

  for (const rel of filesToCheck) {
    const abs = path.join(extRoot, rel);
    assert.ok(fs.existsSync(abs), `Missing manifest-referenced file: ${rel}`);
  }
});

test('normalizeServerUrl handles omitted scheme, trailing slashes, and proxy prefix', () => {
  assert.equal(normalizeServerUrl('192.168.1.10:8080'), 'http://192.168.1.10:8080');
  assert.equal(normalizeServerUrl('http://nas.local:8080/'), 'http://nas.local:8080');
  assert.equal(normalizeServerUrl('https://nas.example.com/down///'), 'https://nas.example.com/down');
  assert.equal(normalizeServerUrl('ftp://nas.local'), null);
  assert.equal(normalizeServerUrl(''), null);
});

test('extractUrl parses plain URLs and Bilibili share text', () => {
  assert.equal(
    extractUrl('【精彩视频】 https://www.bilibili.com/video/BV1xx411c7mD/，快来看！'),
    'https://www.bilibili.com/video/BV1xx411c7mD/',
  );
  assert.equal(extractUrl('not a link'), null);
});

test('matchVideoPlatform recognizes major video pages and ignores homepages', () => {
  assert.deepEqual(matchVideoPlatform('https://www.youtube.com/watch?v=dQw4w9WgXcQ'), {
    matched: true,
    platform: 'YouTube',
  });
  assert.deepEqual(matchVideoPlatform('https://www.bilibili.com/video/BV1xx411c7mD'), {
    matched: true,
    platform: '哔哩哔哩',
  });
  assert.deepEqual(matchVideoPlatform('https://www.youtube.com/'), {
    matched: false,
    platform: null,
  });
});

test('classifyMediaRequest captures HLS/DASH/MP4 and filters segments & NAS self-traffic', () => {
  assert.equal(
    classifyMediaRequest({ url: 'https://cdn.example.com/live/master.m3u8?token=abc' })?.kind,
    'HLS',
  );
  assert.equal(
    classifyMediaRequest({
      url: 'https://cdn.example.com/stream/video',
      contentType: 'application/vnd.apple.mpegurl; charset=utf-8',
    })?.kind,
    'HLS',
  );
  assert.equal(
    classifyMediaRequest({
      url: 'https://cdn.example.com/movie.mp4',
      contentLength: 5 * 1024 * 1024,
    })?.kind,
    'MP4',
  );
  // Segment & tiny preview filtering
  assert.equal(classifyMediaRequest({ url: 'https://cdn.example.com/seg-12.ts' }), null);
  assert.equal(classifyMediaRequest({ url: 'https://cdn.example.com/init.mp4' }), null);
  assert.equal(
    classifyMediaRequest({ url: 'https://cdn.example.com/preview.mp4', contentLength: 20 * 1024 }),
    null,
  );
  // Ignore YouTube/Bilibili low-level media chunks
  assert.equal(
    classifyMediaRequest({
      url: 'https://rr1---sn.googlevideo.com/videoplayback?mime=video/mp4',
      contentType: 'video/mp4',
    }),
    null,
  );
  // Ignore requests to user's own NAS origin
  assert.equal(
    classifyMediaRequest({
      url: 'http://192.168.1.10:8080/api/files/content?path=a.mp4',
      contentType: 'video/mp4',
      serverOrigin: 'http://192.168.1.10:8080',
    }),
    null,
  );
});

test('isDirectMediaUrl, guessMediaTitle, and job payload builders work cleanly', () => {
  assert.equal(isDirectMediaUrl('https://cdn.example.com/index.m3u8?e=1'), true);
  assert.equal(
    isDirectMediaUrl(
      'https://lf9-csp-sign.bytetos.com/tos-cn-v-5f73e7/o8o0b8ft?x-expires=1&name=bgm.mp4',
    ),
    true,
  );
  assert.equal(isDirectMediaUrl('https://www.youtube.com/watch?v=123'), false);

  assert.equal(guessMediaTitle('https://cdn.example.com/ep01.mp4', '第 1 集'), '第 1 集');
  assert.equal(guessMediaTitle('https://cdn.example.com/my_movie.mp4', ''), 'my_movie');

  const videoPayload = buildVideoJobPayload({
    url: 'https://example.com/v1',
    title: '测试视频',
    duration: 120,
    thumbnail: 'https://example.com/t.jpg',
    referer: 'https://ddys.app/movie/',
    userAgent: 'Mozilla/5.0 Chrome/131',
  });
  assert.equal(videoPayload.kind, 'video');
  assert.equal(videoPayload.entries.length, 1);
  assert.equal(videoPayload.entries[0].index, 1);
  assert.equal(videoPayload.referer, 'https://ddys.app/movie/');
  assert.equal(videoPayload.user_agent, 'Mozilla/5.0 Chrome/131');

  const plPayload = buildPlaylistJobPayload({
    url: 'https://example.com/pl',
    playlist: { id: 'PL1', title: '合集' },
    entries: [{ index: 2, title: 'P2', duration: 60, thumbnail: null }],
    referer: 'https://example.com/list',
  });
  assert.equal(plPayload.kind, 'playlist');
  assert.equal(plPayload.playlist_title, '合集');
  assert.equal(plPayload.entries[0].index, 2);
  assert.equal(plPayload.referer, 'https://example.com/list');
});

test('NasApiClient builds URLs, sends Bearer token, and parses errors', async () => {
  assert.equal(buildApiUrl('https://nas.local/down/', '/probe'), 'https://nas.local/down/api/probe');

  const calls = [];
  const mockFetch = async (url, init) => {
    calls.push({ url, init });
    if (url.endsWith('/api/auth/login')) {
      return new Response(JSON.stringify({ ok: true, token: 'tok_123' }), { status: 200 });
    }
    if (url.endsWith('/api/probe')) {
      return new Response(JSON.stringify({ detail: '无法解析链接' }), { status: 502 });
    }
    return new Response(JSON.stringify({ jobs: [] }), { status: 200 });
  };

  const client = new NasApiClient('http://192.168.1.10:8080', 'tok_abc', mockFetch);
  const loginRes = await client.login('mypass');
  assert.equal(loginRes.token, 'tok_123');
  assert.equal(calls[0].init.headers.get('Authorization'), 'Bearer tok_abc');
  assert.deepEqual(JSON.parse(calls[0].init.body), { password: 'mypass', include_token: true });

  await assert.rejects(
    () => client.probe('https://example.com/bad'),
    (err) => err instanceof ApiError && err.status === 502 && err.message === '无法解析链接',
  );
});

test('storage CRUD manages multiple servers and preferences', async () => {
  const store = {};
  globalThis.chrome = {
    storage: {
      local: {
        get: async (key) => ({ [key]: store[key] }),
        set: async (obj) => Object.assign(store, obj),
      },
    },
  };

  const initial = await loadState();
  assert.equal(initial.servers.length, 0);

  const { server: s1 } = await upsertServer({ url: '192.168.1.10:8080', name: '家里 NAS', token: 't1' });
  const { server: s2 } = await upsertServer({ url: 'https://nas.example.com', token: 't2' });
  assert.equal((await getActiveServer()).id, s2.id);

  await setActiveServer(s1.id);
  assert.equal((await getActiveServer()).id, s1.id);

  await patchServer(s1.id, { version: '1.0.0' });
  assert.equal((await getActiveServer()).version, '1.0.0');

  const prefs = await updatePrefs({ autoProbeVideoPage: false });
  assert.equal(prefs.autoProbeVideoPage, false);
  assert.equal(prefs.enableSniffer, true);

  await removeServer(s1.id);
  assert.equal((await getActiveServer()).id, s2.id);
});

test('format utilities produce expected strings', () => {
  assert.equal(formatDuration(65), '1:05');
  assert.equal(formatDuration(3661), '1:01:01');
  assert.equal(formatBytes(1536), '1.5 KB');
  assert.equal(formatSpeed(2 * 1024 * 1024), '2.0 MB/s');
  assert.equal(jobStatusMeta('running').label, '下载中');
  assert.ok(compactUrl('https://cdn.example.com/videos/demo.m3u8').includes('cdn.example.com'));
  assert.match(formatDate(1700000000), /^\d{4}-\d{2}-\d{2}$/);
  assert.match(formatDate(1700000000, true), /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
  assert.equal(formatDate(null), '');
  assert.equal(cookieFormatLabel('netscape'), 'Netscape');
  assert.equal(cookieFormatLabel('header'), '请求头');
});

test('extractRootDomain and resolveSiteCookieMeta handle presets, multi-part TLDs, and IPs', () => {
  assert.equal(extractRootDomain('www.youtube.com'), 'youtube.com');
  assert.equal(extractRootDomain('video.example.co.uk'), 'example.co.uk');
  assert.equal(extractRootDomain('sub.site.com.cn'), 'site.com.cn');
  assert.equal(extractRootDomain('192.168.1.10'), null);
  assert.equal(extractRootDomain('localhost'), null);

  assert.deepEqual(resolveSiteCookieMeta('youtube.com'), {
    name: 'YouTube',
    domains: ['youtube.com', 'youtu.be'],
  });
  assert.deepEqual(resolveSiteCookieMeta('4kcz.com'), {
    name: '4kcz.com',
    domains: ['4kcz.com'],
  });
});

test('formatNetscapeCookies outputs valid Netscape lines, skips expired, and preserves HttpOnly', () => {
  const now = 1700000000;
  const { content, count } = formatNetscapeCookies(
    [
      {
        domain: '.youtube.com',
        hostOnly: false,
        path: '/',
        secure: true,
        httpOnly: true,
        expirationDate: now + 3600,
        name: 'SID',
        value: 'abc123',
      },
      {
        domain: 'www.youtube.com',
        hostOnly: true,
        path: '/watch',
        secure: false,
        httpOnly: false,
        name: 'PREF',
        value: 'f1=500',
      },
      {
        domain: '.youtube.com',
        hostOnly: false,
        path: '/',
        secure: true,
        expirationDate: now - 10,
        name: 'EXPIRED',
        value: 'old',
      },
    ],
    now,
  );

  assert.equal(count, 2);
  assert.ok(content.includes('#HttpOnly_.youtube.com\tTRUE\t/\tTRUE\t1700003600\tSID\tabc123'));
  assert.ok(content.includes('www.youtube.com\tFALSE\t/watch\tFALSE\t0\tPREF\tf1=500'));
  assert.ok(!content.includes('EXPIRED'));
});

test('syncPageCookiesToServer creates new config, updates existing, and guards NAS origin', async () => {
  const sampleCookies = [
    {
      domain: '.4kcz.com',
      hostOnly: false,
      path: '/',
      secure: true,
      httpOnly: true,
      expirationDate: 1999999999,
      name: 'cf_clearance',
      value: 'xyz',
    },
  ];
  globalThis.chrome = {
    cookies: {
      getAllCookieStores: async () => [{ id: '0', tabIds: [1] }],
      getAll: async () => sampleCookies,
    },
  };

  const serverCookies = [];
  const mockFetch = async (url, init) => {
    if (url.endsWith('/api/cookies') && init.method === 'GET') {
      return new Response(JSON.stringify({ cookies: serverCookies }), { status: 200 });
    }
    if (url.endsWith('/api/cookies') && init.method === 'POST') {
      const body = JSON.parse(init.body);
      const created = {
        id: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        name: body.name,
        domains: body.domains,
        cookie_count: 1,
        enabled: true,
      };
      serverCookies.push(created);
      return new Response(JSON.stringify(created), { status: 200 });
    }
    if (url.includes('/api/cookies/') && init.method === 'PATCH') {
      const updated = { ...serverCookies[0], cookie_count: 1, enabled: true };
      serverCookies[0] = updated;
      return new Response(JSON.stringify(updated), { status: 200 });
    }
    return new Response('{}', { status: 404 });
  };

  const client = new NasApiClient('http://192.168.1.10:8080', 'tok', mockFetch);

  // Guard against syncing NAS itself
  await assert.rejects(
    () =>
      syncPageCookiesToServer({
        client,
        serverUrl: 'http://192.168.1.10:8080',
        tabId: 1,
        url: 'http://192.168.1.10:8080/',
      }),
    /无需同步/,
  );

  // First sync creates a new entry
  const r1 = await syncPageCookiesToServer({
    client,
    serverUrl: 'http://192.168.1.10:8080',
    tabId: 1,
    url: 'https://www.4kcz.com/movie/1',
  });
  assert.equal(r1.action, 'created');
  assert.equal(r1.rootDomain, '4kcz.com');
  assert.equal(findMatchingSiteCookie(serverCookies, '4kcz.com')?.id, r1.cookie.id);

  // Second sync updates existing entry instead of duplicating
  const r2 = await syncPageCookiesToServer({
    client,
    serverUrl: 'http://192.168.1.10:8080',
    tabId: 1,
    url: 'https://www.4kcz.com/movie/2',
  });
  assert.equal(r2.action, 'updated');
  assert.equal(serverCookies.length, 1);
});

test('isBrowserPlayableVideo and parseHlsPreviewInfo classify streams accurately', () => {
  assert.equal(isBrowserPlayableVideo('MP4', 'https://cdn.example.com/a.mp4'), true);
  assert.equal(isBrowserPlayableVideo('WEBM', 'https://cdn.example.com/a.webm'), true);
  assert.equal(isBrowserPlayableVideo('HLS', 'https://cdn.example.com/a.m3u8'), false);
  assert.equal(isBrowserPlayableVideo('VIDEO', 'https://cdn.example.com/clip.mov?t=1'), true);

  const master = parseHlsPreviewInfo(
    '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1500000,RESOLUTION=1280x720\n720p.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=4500000,RESOLUTION=1920x1080\n1080p.m3u8\n',
  );
  assert.equal(master?.type, 'master');
  assert.equal(master?.maxResolution, '1920x1080');
  assert.deepEqual(master?.variants, ['1920x1080', '1280x720']);

  const media = parseHlsPreviewInfo(
    '#EXTM3U\n#EXTINF:10.5,\nseg1.ts\n#EXTINF:9.5,\nseg2.ts\n',
  );
  assert.equal(media?.type, 'media');
  assert.equal(media?.segments, 2);
  assert.equal(media?.duration, 20);

  assert.equal(parseHlsPreviewInfo('not an m3u8'), null);
});
