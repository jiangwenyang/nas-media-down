/**
 * NAS Media Down 服务端 API 客户端。
 * 优先使用 Authorization: Bearer 会话令牌，同时兼容 Cookie 会话。
 */

import { normalizeServerUrl } from './media.js';

export class ApiError extends Error {
  /**
   * @param {number} status
   * @param {string} message
   */
  constructor(status, message) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }
}

/**
 * @param {string} baseUrl
 * @param {string} path
 * @returns {string}
 */
export function buildApiUrl(baseUrl, path) {
  const normalized = normalizeServerUrl(baseUrl);
  if (!normalized) {
    throw new ApiError(0, '服务器地址无效');
  }
  const suffix = path.startsWith('/') ? path : `/${path}`;
  return `${normalized}/api${suffix}`;
}

export class NasApiClient {
  /**
   * @param {string} baseUrl
   * @param {string | null} [token]
   * @param {typeof fetch} [fetchImpl]
   */
  constructor(baseUrl, token = null, fetchImpl = globalThis.fetch.bind(globalThis)) {
    const normalized = normalizeServerUrl(baseUrl);
    if (!normalized) {
      throw new ApiError(0, '服务器地址无效');
    }
    this.baseUrl = normalized;
    this.token = token || null;
    this._fetch = fetchImpl;
  }

  /**
   * @param {string} path
   * @param {RequestInit & { timeoutMs?: number }} [options]
   */
  async request(path, options = {}) {
    const { timeoutMs = 20000, headers: extraHeaders, ...rest } = options;
    const url = buildApiUrl(this.baseUrl, path);
    const headers = new Headers(extraHeaders || {});
    if (rest.body && !headers.has('Content-Type')) {
      headers.set('Content-Type', 'application/json');
    }
    if (this.token && !headers.has('Authorization')) {
      headers.set('Authorization', `Bearer ${this.token}`);
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    let response;
    try {
      response = await this._fetch(url, {
        ...rest,
        headers,
        credentials: 'include',
        signal: controller.signal,
      });
    } catch (error) {
      if (error && error.name === 'AbortError') {
        throw new ApiError(0, '请求超时，请检查服务器网络状态');
      }
      throw new ApiError(0, '无法连接到 NAS 服务器，请确认地址与端口可访问');
    } finally {
      clearTimeout(timer);
    }

    const text = await response.text();
    let data = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = null;
      }
    }

    if (!response.ok) {
      let message = `请求失败（${response.status}）`;
      const detail = data && typeof data === 'object' ? data.detail : null;
      if (typeof detail === 'string' && detail) {
        message = detail;
      } else if (Array.isArray(detail)) {
        const joined = detail
          .map((item) => (item && typeof item.msg === 'string' ? item.msg : ''))
          .filter(Boolean)
          .join('；');
        if (joined) message = joined;
      } else if (response.status === 401) {
        message = '登录状态已失效，请重新登录';
      }
      throw new ApiError(response.status, message);
    }

    return data;
  }

  health() {
    return this.request('/health', { method: 'GET', timeoutMs: 8000 });
  }

  me() {
    return this.request('/auth/me', { method: 'GET', timeoutMs: 10000 });
  }

  login(password) {
    return this.request('/auth/login', {
      method: 'POST',
      body: JSON.stringify({ password, include_token: true }),
      timeoutMs: 15000,
    });
  }

  logout() {
    return this.request('/auth/logout', { method: 'POST', timeoutMs: 10000 });
  }

  probe(url, { referer = null, userAgent = null } = {}) {
    const body = { url };
    if (referer && /^https?:\/\//i.test(referer)) body.referer = referer;
    if (userAgent && typeof userAgent === 'string') body.user_agent = userAgent;
    return this.request('/probe', {
      method: 'POST',
      body: JSON.stringify(body),
      timeoutMs: 120000,
    });
  }

  createJob(payload) {
    return this.request('/jobs', {
      method: 'POST',
      body: JSON.stringify(payload),
      timeoutMs: 30000,
    });
  }

  listJobs(limit = 30) {
    return this.request(`/jobs?limit=${limit}`, { method: 'GET', timeoutMs: 15000 });
  }

  cancelJob(jobId) {
    return this.request(`/jobs/${encodeURIComponent(jobId)}/cancel`, {
      method: 'POST',
      timeoutMs: 15000,
    });
  }

  listCookies() {
    return this.request('/cookies', { method: 'GET', timeoutMs: 15000 });
  }

  createCookie(payload) {
    return this.request('/cookies', {
      method: 'POST',
      body: JSON.stringify(payload),
      timeoutMs: 20000,
    });
  }

  updateCookie(cookieId, payload) {
    return this.request(`/cookies/${encodeURIComponent(cookieId)}`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
      timeoutMs: 20000,
    });
  }

  deleteCookie(cookieId) {
    return this.request(`/cookies/${encodeURIComponent(cookieId)}`, {
      method: 'DELETE',
      timeoutMs: 15000,
    });
  }

  bilibiliStatus() {
    return this.request('/bilibili/status', { method: 'GET', timeoutMs: 10000 });
  }
}
