/**
 * 扩展设置页：管理多台 NAS 服务器（新增/编辑/测试/登录/切换/删除）及嗅探偏好。
 */

import { NasApiClient } from '../shared/api.js';
import { errorMessage } from '../shared/format.js';
import { initAccessibleValidation } from '../shared/form-validation.js';
import { normalizeServerUrl } from '../shared/media.js';
import {
  loadState,
  patchServer,
  removeServer,
  setActiveServer,
  updatePrefs,
  upsertServer,
} from '../shared/storage.js';

const $ = (id) => document.getElementById(id);

const els = {
  formTitle: $('form-title'),
  btnCancelEdit: $('btn-cancel-edit'),
  form: $('server-form'),
  urlInput: $('srv-url'),
  nameInput: $('srv-name'),
  passwordInput: $('srv-password'),
  formBanner: $('form-banner'),
  btnTest: $('btn-test'),
  btnSave: $('btn-save'),

  serverCount: $('server-count'),
  serversEmpty: $('servers-empty'),
  serversList: $('servers-list'),

  prefAutoProbe: $('pref-auto-probe'),
  prefSniffer: $('pref-sniffer'),
  prefNotify: $('pref-notify'),

  toast: $('toast'),
};

let state = null;
let editingId = null;
let toastTimer = null;

function showToast(message, type = 'info') {
  clearTimeout(toastTimer);
  els.toast.textContent = message;
  els.toast.className = `toast ${type}`;
  els.toast.hidden = false;
  toastTimer = setTimeout(() => {
    els.toast.hidden = true;
  }, 3000);
}

function setBanner(message, type = '') {
  if (!message) {
    els.formBanner.hidden = true;
    els.formBanner.textContent = '';
    els.formBanner.className = 'banner';
    return;
  }
  els.formBanner.textContent = message;
  els.formBanner.className = `banner ${type ? `banner-${type}` : ''}`.trim();
  els.formBanner.hidden = false;
}

function resetForm() {
  editingId = null;
  els.formTitle.textContent = '添加 NAS 服务器';
  els.btnCancelEdit.hidden = true;
  els.btnSave.textContent = '保存服务器';
  els.form.reset();
  setBanner('');
}

function startEdit(server) {
  editingId = server.id;
  els.formTitle.textContent = `编辑服务器：${server.name}`;
  els.btnCancelEdit.hidden = false;
  els.btnSave.textContent = '保存修改';
  els.urlInput.value = server.url;
  els.nameInput.value = server.name;
  els.passwordInput.value = '';
  setBanner('');
  els.urlInput.focus();
}

function renderServers() {
  const servers = state?.servers || [];
  els.serverCount.textContent = String(servers.length);
  els.serversEmpty.hidden = servers.length > 0;
  els.serversList.hidden = servers.length === 0;
  els.serversList.innerHTML = '';

  for (const srv of servers) {
    const isActive = srv.id === state.activeServerId;
    const li = document.createElement('li');
    li.className = `server-card ${isActive ? 'is-active' : ''}`;

    const top = document.createElement('div');
    top.className = 'server-top';

    const info = document.createElement('div');
    const nameEl = document.createElement('div');
    nameEl.className = 'server-name';
    nameEl.textContent = srv.name;
    const urlEl = document.createElement('div');
    urlEl.className = 'server-url';
    urlEl.textContent = srv.url;
    info.append(nameEl, urlEl);

    const badges = document.createElement('div');
    badges.className = 'server-badges';
    if (isActive) {
      const b = document.createElement('span');
      b.className = 'badge badge-cyan';
      b.textContent = '当前使用';
      badges.append(b);
    }
    const authBadge = document.createElement('span');
    authBadge.className = srv.token ? 'badge badge-emerald' : 'badge badge-amber';
    authBadge.textContent = srv.token
      ? srv.version
        ? `已登录 · v${srv.version}`
        : '已登录'
      : '未登录';
    badges.append(authBadge);

    top.append(info, badges);

    const actions = document.createElement('div');
    actions.className = 'server-actions';

    if (!isActive) {
      const useBtn = document.createElement('button');
      useBtn.type = 'button';
      useBtn.className = 'btn btn-primary btn-xs';
      useBtn.textContent = '设为当前';
      useBtn.addEventListener('click', async () => {
        state = await setActiveServer(srv.id);
        renderServers();
        showToast(`已切换到 ${srv.name}`, 'success');
      });
      actions.append(useBtn);
    }

    const editBtn = document.createElement('button');
    editBtn.type = 'button';
    editBtn.className = 'btn btn-ghost btn-xs';
    editBtn.textContent = srv.token ? '编辑 / 重新登录' : '编辑并登录';
    editBtn.addEventListener('click', () => startEdit(srv));
    actions.append(editBtn);

    const testBtn = document.createElement('button');
    testBtn.type = 'button';
    testBtn.className = 'btn btn-ghost btn-xs';
    testBtn.textContent = '测试';
    testBtn.addEventListener('click', async () => {
      testBtn.disabled = true;
      testBtn.textContent = '测试中…';
      try {
        const client = new NasApiClient(srv.url, srv.token);
        const start = performance.now();
        const [health, me] = await Promise.all([
          client.health(),
          client.me().catch(() => ({ authenticated: false })),
        ]);
        const ms = Math.round(performance.now() - start);
        if (health?.version && health.version !== srv.version) {
          await patchServer(srv.id, { version: health.version });
        }
        if (srv.token && !me?.authenticated) {
          await patchServer(srv.id, { token: null });
        }
        await refreshState();
        showToast(
          `${srv.name} 在线（${ms} ms）· ${me?.authenticated ? '会话有效' : '需要登录'}`,
          'success',
        );
      } catch (error) {
        showToast(`${srv.name}：${errorMessage(error)}`, 'error');
      } finally {
        testBtn.disabled = false;
        testBtn.textContent = '测试';
      }
    });
    actions.append(testBtn);

    if (srv.token) {
      const logoutBtn = document.createElement('button');
      logoutBtn.type = 'button';
      logoutBtn.className = 'btn btn-ghost btn-xs';
      logoutBtn.textContent = '退出登录';
      logoutBtn.addEventListener('click', async () => {
        try {
          await new NasApiClient(srv.url, srv.token).logout();
        } catch {
          // ignore network errors during logout
        }
        await patchServer(srv.id, { token: null });
        await refreshState();
        showToast(`已退出 ${srv.name}`, 'info');
      });
      actions.append(logoutBtn);
    }

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'btn btn-danger-ghost btn-xs';
    delBtn.textContent = '删除';
    delBtn.addEventListener('click', async () => {
      state = await removeServer(srv.id);
      if (editingId === srv.id) resetForm();
      renderServers();
      showToast(`已删除 ${srv.name}`, 'info');
    });
    actions.append(delBtn);

    li.append(top, actions);
    els.serversList.append(li);
  }
}

function renderPrefs() {
  const prefs = state?.prefs || {};
  els.prefAutoProbe.checked = Boolean(prefs.autoProbeVideoPage);
  els.prefSniffer.checked = Boolean(prefs.enableSniffer);
  els.prefNotify.checked = Boolean(prefs.showNotifications);
}

async function refreshState() {
  state = await loadState();
  renderServers();
  renderPrefs();
}

async function handleTest() {
  const normalized = normalizeServerUrl(els.urlInput.value);
  if (!normalized) {
    setBanner('请输入有效的服务器地址（例如 http://192.168.1.10:8080）', 'error');
    els.urlInput.focus();
    return;
  }

  els.btnTest.disabled = true;
  els.btnTest.textContent = '测试中…';
  setBanner('');

  try {
    const start = performance.now();
    const health = await new NasApiClient(normalized).health();
    const ms = Math.round(performance.now() - start);
    setBanner(`连接成功：NAS Media Down v${health?.version || '?'}（${ms} ms）`, 'success');
  } catch (error) {
    setBanner(errorMessage(error), 'error');
  } finally {
    els.btnTest.disabled = false;
    els.btnTest.textContent = '测试连接';
  }
}

async function handleSave(event) {
  event.preventDefault();
  setBanner('');

  const normalized = normalizeServerUrl(els.urlInput.value);
  if (!normalized) {
    setBanner('请输入有效的服务器地址（例如 http://192.168.1.10:8080）', 'error');
    els.urlInput.focus();
    return;
  }

  const password = els.passwordInput.value;
  els.btnSave.disabled = true;
  const origLabel = els.btnSave.textContent;
  els.btnSave.textContent = password ? '连接并登录中…' : '保存中…';

  try {
    let version = undefined;
    let token = undefined;

    const client = new NasApiClient(normalized);
    if (password) {
      const health = await client.health();
      version = health?.version ?? null;
      const loginRes = await client.login(password);
      token = typeof loginRes?.token === 'string' ? loginRes.token : null;
      const meRes = await new NasApiClient(normalized, token).me();
      if (!meRes?.authenticated) {
        throw new Error('登录成功但未能验证会话，请确认服务端已更新');
      }
    } else {
      const health = await client.health().catch(() => null);
      if (health?.version) version = health.version;
    }

    const res = await upsertServer({
      id: editingId ?? undefined,
      name: els.nameInput.value.trim() || undefined,
      url: normalized,
      token,
      version,
      activate: true,
    });

    state = res.state;
    resetForm();
    renderServers();
    showToast(
      password ? `已保存并登录 ${res.server.name}` : `已保存 ${res.server.name}`,
      'success',
    );
  } catch (error) {
    setBanner(errorMessage(error), 'error');
  } finally {
    els.btnSave.disabled = false;
    els.btnSave.textContent = origLabel;
  }
}

function bindEvents() {
  els.btnTest.addEventListener('click', () => void handleTest());
  els.btnCancelEdit.addEventListener('click', () => resetForm());
  els.form.addEventListener('submit', (e) => void handleSave(e));

  els.prefAutoProbe.addEventListener('change', async () => {
    state.prefs = await updatePrefs({ autoProbeVideoPage: els.prefAutoProbe.checked });
    showToast('偏好设置已保存', 'success');
  });

  els.prefSniffer.addEventListener('change', async () => {
    state.prefs = await updatePrefs({ enableSniffer: els.prefSniffer.checked });
    showToast('偏好设置已保存', 'success');
  });

  els.prefNotify.addEventListener('change', async () => {
    state.prefs = await updatePrefs({ showNotifications: els.prefNotify.checked });
    showToast('偏好设置已保存', 'success');
  });
}

initAccessibleValidation(document);
bindEvents();
void refreshState();
