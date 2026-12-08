/**
 * 扩展本地存储：多服务器配置、当前选中服务器与偏好设置。
 */

import { normalizeServerUrl } from './media.js';

const STORAGE_KEY = 'nmd_state_v1';

export const DEFAULT_PREFS = Object.freeze({
  autoProbeVideoPage: true,
  enableSniffer: true,
  showNotifications: true,
});

/**
 * @typedef {Object} ServerConfig
 * @property {string} id
 * @property {string} name
 * @property {string} url
 * @property {string | null} token
 * @property {string | null} version
 * @property {number | null} lastConnectedAt
 */

/**
 * @typedef {Object} ExtensionState
 * @property {ServerConfig[]} servers
 * @property {string | null} activeServerId
 * @property {{ autoProbeVideoPage: boolean, enableSniffer: boolean, showNotifications: boolean }} prefs
 */

function defaultState() {
  return {
    servers: [],
    activeServerId: null,
    prefs: { ...DEFAULT_PREFS },
  };
}

function generateId() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `srv_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * 读取全部状态。
 * @returns {Promise<ExtensionState>}
 */
export async function loadState() {
  const result = await chrome.storage.local.get(STORAGE_KEY);
  const raw = result?.[STORAGE_KEY];
  if (!raw || typeof raw !== 'object') {
    return defaultState();
  }
  const servers = Array.isArray(raw.servers) ? raw.servers : [];
  const activeServerId =
    servers.some((item) => item.id === raw.activeServerId)
      ? raw.activeServerId
      : (servers[0]?.id ?? null);
  return {
    servers,
    activeServerId,
    prefs: { ...DEFAULT_PREFS, ...(raw.prefs || {}) },
  };
}

/**
 * 持久化完整状态。
 * @param {ExtensionState} state
 */
export async function saveState(state) {
  await chrome.storage.local.set({ [STORAGE_KEY]: state });
}

/**
 * 获取当前激活的服务器配置。
 * @returns {Promise<ServerConfig | null>}
 */
export async function getActiveServer() {
  const state = await loadState();
  if (!state.activeServerId) return null;
  return state.servers.find((item) => item.id === state.activeServerId) ?? null;
}

/**
 * 新增或更新服务器，并可选设为当前激活服务器。
 * @param {{ id?: string, name?: string, url: string, token?: string | null, version?: string | null, activate?: boolean }} input
 * @returns {Promise<{ state: ExtensionState, server: ServerConfig }>}
 */
export async function upsertServer(input) {
  const normalizedUrl = normalizeServerUrl(input.url);
  if (!normalizedUrl) {
    throw new Error('请输入有效的服务器地址（例如 http://192.168.1.10:8080）');
  }
  const parsed = new URL(normalizedUrl);
  const displayName = (input.name || '').trim() || parsed.host;

  const state = await loadState();
  const now = Date.now();
  const existingIndex = input.id
    ? state.servers.findIndex((item) => item.id === input.id)
    : state.servers.findIndex((item) => item.url === normalizedUrl);

  let server;
  if (existingIndex >= 0) {
    const prev = state.servers[existingIndex];
    const urlChanged = prev.url !== normalizedUrl;
    server = {
      ...prev,
      name: displayName,
      url: normalizedUrl,
      token:
        input.token !== undefined
          ? input.token
          : urlChanged
            ? null
            : prev.token,
      version: input.version !== undefined ? input.version : prev.version,
      lastConnectedAt: input.version !== undefined || input.token ? now : prev.lastConnectedAt,
    };
    state.servers[existingIndex] = server;
  } else {
    server = {
      id: generateId(),
      name: displayName,
      url: normalizedUrl,
      token: input.token ?? null,
      version: input.version ?? null,
      lastConnectedAt: input.token || input.version ? now : null,
    };
    state.servers.push(server);
  }

  if (input.activate !== false || !state.activeServerId) {
    state.activeServerId = server.id;
  }

  await saveState(state);
  return { state, server };
}

/**
 * 切换当前激活服务器。
 * @param {string} serverId
 */
export async function setActiveServer(serverId) {
  const state = await loadState();
  if (!state.servers.some((item) => item.id === serverId)) {
    return state;
  }
  state.activeServerId = serverId;
  await saveState(state);
  return state;
}

/**
 * 更新指定服务器的令牌或版本信息。
 * @param {string} serverId
 * @param {Partial<Pick<ServerConfig, 'token' | 'version' | 'lastConnectedAt'>>} patch
 */
export async function patchServer(serverId, patch) {
  const state = await loadState();
  const idx = state.servers.findIndex((item) => item.id === serverId);
  if (idx < 0) return null;
  state.servers[idx] = { ...state.servers[idx], ...patch };
  await saveState(state);
  return state.servers[idx];
}

/**
 * 删除指定服务器。
 * @param {string} serverId
 */
export async function removeServer(serverId) {
  const state = await loadState();
  state.servers = state.servers.filter((item) => item.id !== serverId);
  if (state.activeServerId === serverId) {
    state.activeServerId = state.servers[0]?.id ?? null;
  }
  await saveState(state);
  return state;
}

/**
 * 更新偏好设置。
 * @param {Partial<typeof DEFAULT_PREFS>} patch
 */
export async function updatePrefs(patch) {
  const state = await loadState();
  state.prefs = { ...state.prefs, ...patch };
  await saveState(state);
  return state.prefs;
}
