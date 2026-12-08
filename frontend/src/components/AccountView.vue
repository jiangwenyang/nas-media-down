<script setup lang="ts">
import { onMounted, ref } from 'vue'
import {
  Check,
  Cookie,
  Copy,
  Crown,
  Eye,
  EyeOff,
  Globe,
  LoaderCircle,
  LogOut,
  Pencil,
  Plus,
  QrCode,
  Trash2,
} from 'lucide-vue-next'
import { api, errorMessage } from '../api'
import { useToast } from '../composables/useToast'
import type { BilibiliStatus, CookieFormat, SiteCookie, SiteCookieDetail } from '../types'
import { formatDate } from '../utils/format'
import ConfirmDialog from './ConfirmDialog.vue'
import QrLoginDialog from './QrLoginDialog.vue'
import SiteCookieDialog from './SiteCookieDialog.vue'

const { push } = useToast()

const status = ref<BilibiliStatus | null>(null)
const loading = ref(true)
const error = ref('')
const qrOpen = ref(false)
const busy = ref(false)

const siteCookies = ref<SiteCookie[]>([])
const hasGlobalCookies = ref(false)
const cookiesLoading = ref(true)
const cookiesError = ref('')
const togglingId = ref<string | null>(null)

const dialogOpen = ref(false)
const editingCookie = ref<SiteCookie | null>(null)
const deletingCookie = ref<SiteCookie | null>(null)
const deleting = ref(false)

const expandedCookieId = ref<string | null>(null)
const cookieDetails = ref<Record<string, SiteCookieDetail>>({})
const detailLoadingId = ref<string | null>(null)
const detailViewMode = ref<'entries' | 'raw'>('entries')
const copiedKey = ref<string | null>(null)

const FORMAT_LABELS: Record<CookieFormat, string> = {
  netscape: 'Netscape',
  json: 'JSON',
  header: '请求头',
}

async function loadBilibili(): Promise<void> {
  loading.value = true
  error.value = ''
  try {
    status.value = await api.bilibiliStatus()
  } catch (err) {
    error.value = errorMessage(err)
  } finally {
    loading.value = false
  }
}

async function loadSiteCookies(): Promise<void> {
  cookiesLoading.value = true
  cookiesError.value = ''
  try {
    const res = await api.listSiteCookies()
    siteCookies.value = res.cookies
    hasGlobalCookies.value = res.global_cookies_file
  } catch (err) {
    cookiesError.value = errorMessage(err)
  } finally {
    cookiesLoading.value = false
  }
}

onMounted(() => {
  void loadBilibili()
  void loadSiteCookies()
})

async function onLoginSuccess(): Promise<void> {
  qrOpen.value = false
  await loadBilibili()
  push('哔哩哔哩登录成功', 'success')
}

async function logout(): Promise<void> {
  if (busy.value) return
  busy.value = true
  try {
    await api.bilibiliLogout()
    status.value = { logged_in: false, uname: null, vip: false, expires_at: null }
    push('已退出哔哩哔哩登录', 'info')
  } catch (err) {
    push(errorMessage(err), 'error')
  } finally {
    busy.value = false
  }
}

function isExpired(cookie: SiteCookie): boolean {
  if (!cookie.expires_at) return false
  return cookie.expires_at * 1000 < Date.now()
}

function openCreateDialog(): void {
  editingCookie.value = null
  dialogOpen.value = true
}

function openEditDialog(cookie: SiteCookie): void {
  editingCookie.value = cookie
  dialogOpen.value = true
}

function closeDialog(): void {
  dialogOpen.value = false
  editingCookie.value = null
}

function onCookieSaved(saved: SiteCookie): void {
  const isUpdate = Boolean(editingCookie.value)
  const index = siteCookies.value.findIndex((item) => item.id === saved.id)
  if (index >= 0) {
    siteCookies.value.splice(index, 1)
  }
  siteCookies.value.unshift(saved)
  delete cookieDetails.value[saved.id]
  if (expandedCookieId.value === saved.id) {
    void loadCookieDetail(saved.id, true)
  }
  closeDialog()
  push(isUpdate ? `已更新「${saved.name}」的 Cookie` : `已添加「${saved.name}」的 Cookie`, 'success')
}

async function loadCookieDetail(id: string, force = false): Promise<void> {
  if (!force && cookieDetails.value[id]) return
  detailLoadingId.value = id
  try {
    cookieDetails.value[id] = await api.getSiteCookie(id)
  } catch (err) {
    push(`读取 Cookie 值失败：${errorMessage(err)}`, 'error')
    if (expandedCookieId.value === id) {
      expandedCookieId.value = null
    }
  } finally {
    if (detailLoadingId.value === id) {
      detailLoadingId.value = null
    }
  }
}

async function toggleInspectCookie(cookie: SiteCookie): Promise<void> {
  if (expandedCookieId.value === cookie.id) {
    expandedCookieId.value = null
    return
  }
  expandedCookieId.value = cookie.id
  await loadCookieDetail(cookie.id)
}

async function copyText(text: string, key: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text)
    copiedKey.value = key
    setTimeout(() => {
      if (copiedKey.value === key) copiedKey.value = null
    }, 1500)
  } catch {
    push('复制失败，请手动选中复制', 'error')
  }
}

async function toggleEnabled(cookie: SiteCookie): Promise<void> {
  if (togglingId.value) return
  togglingId.value = cookie.id
  try {
    const updated = await api.updateSiteCookie(cookie.id, { enabled: !cookie.enabled })
    const index = siteCookies.value.findIndex((item) => item.id === updated.id)
    if (index >= 0) {
      siteCookies.value[index] = updated
    }
    push(updated.enabled ? `已启用「${updated.name}」` : `已停用「${updated.name}」`, 'info')
  } catch (err) {
    push(errorMessage(err), 'error')
  } finally {
    togglingId.value = null
  }
}

async function confirmDelete(): Promise<void> {
  const target = deletingCookie.value
  if (!target || deleting.value) return
  deleting.value = true
  try {
    await api.deleteSiteCookie(target.id)
    siteCookies.value = siteCookies.value.filter((item) => item.id !== target.id)
    delete cookieDetails.value[target.id]
    if (expandedCookieId.value === target.id) {
      expandedCookieId.value = null
    }
    deletingCookie.value = null
    push(`已删除「${target.name}」的 Cookie`, 'info')
  } catch (err) {
    push(errorMessage(err), 'error')
  } finally {
    deleting.value = false
  }
}
</script>

<template>
  <div class="space-y-6">
    <header class="pt-2 sm:pt-4">
      <h1 class="text-2xl font-semibold tracking-tight text-white">账号与 Cookie</h1>
      <p class="mt-1 text-sm text-slate-400">
        扫码登录哔哩哔哩，或为不同站点配置自定义 Cookie 以访问需要登录、会员或验证的内容。
      </p>
    </header>

    <article class="glass-card p-5">
      <div class="flex flex-wrap items-start justify-between gap-4">
        <div class="flex items-center gap-3">
          <span
            class="flex h-12 w-12 items-center justify-center rounded-2xl bg-gradient-to-br from-sky-400/20 to-pink-400/20 text-white ring-1 ring-white/10"
          >
            <span class="text-lg font-black">B</span>
          </span>
          <div>
            <h2 class="text-base font-semibold text-white">哔哩哔哩</h2>
            <p class="mt-0.5 text-xs text-slate-400">bilibili.com / b23.tv</p>
          </div>
        </div>

        <span
          v-if="status?.logged_in"
          class="status-pill border-emerald-300/30 bg-emerald-400/10 text-emerald-200"
        >
          <span class="h-1.5 w-1.5 rounded-full bg-emerald-300" />
          已登录
        </span>
        <span v-else class="status-pill border-slate-400/20 bg-slate-500/10 text-slate-400">
          未登录
        </span>
      </div>

      <div v-if="loading" class="mt-5 h-20 animate-pulse rounded-xl bg-white/[0.04]" />

      <div v-else-if="status?.logged_in" class="mt-5 space-y-3">
        <div class="rounded-xl border border-white/5 bg-white/[0.02] px-4 py-3">
          <p class="text-sm font-medium text-slate-100">
            {{ status.uname || '已保存登录信息' }}
          </p>
          <p class="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-slate-500">
            <span
              v-if="status.vip"
              class="inline-flex items-center gap-1 rounded-full bg-amber-400/10 px-2 py-0.5 text-amber-200"
            >
              <Crown :size="12" />
              大会员
            </span>
            <span v-else>普通账号</span>
            <span v-if="status.expires_at">· 登录有效期至 {{ formatDate(status.expires_at) }}</span>
          </p>
        </div>
        <button type="button" class="btn-ghost" :disabled="busy" @click="logout">
          <LogOut :size="15" />
          退出登录
        </button>
      </div>

      <div
        v-else
        class="mt-5 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between"
      >
        <p class="max-w-md text-xs leading-relaxed text-slate-400">
          用哔哩哔哩 App 扫码登录后，下载会员专属清晰度时会自动携带登录 Cookie。
        </p>
        <button type="button" class="btn-primary shrink-0" @click="qrOpen = true">
          <QrCode :size="16" />
          扫码登录
        </button>
      </div>

      <p
        v-if="error"
        class="mt-3 flex flex-wrap items-center gap-2 rounded-lg border border-rose-300/20 bg-rose-500/10 px-3 py-2 text-xs text-rose-200"
      >
        {{ error }}
        <button type="button" class="underline underline-offset-2" @click="loadBilibili">重试</button>
      </p>
    </article>

    <section class="space-y-3">
      <div class="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 class="text-base font-semibold text-white">自定义站点 Cookie</h2>
          <p class="mt-0.5 text-xs text-slate-400">
            按链接域名自动匹配；探测与下载 YouTube、X、抖音或需人机验证站点时自动附带。
          </p>
        </div>
        <button type="button" class="btn-primary shrink-0" @click="openCreateDialog">
          <Plus :size="16" />
          添加站点 Cookie
        </button>
      </div>

      <p
        v-if="cookiesError"
        class="flex flex-wrap items-center gap-2 rounded-xl border border-rose-300/20 bg-rose-500/10 px-3.5 py-2.5 text-xs text-rose-200"
      >
        {{ cookiesError }}
        <button type="button" class="underline underline-offset-2" @click="loadSiteCookies">
          重试
        </button>
      </p>

      <div v-if="cookiesLoading" class="space-y-3">
        <div class="glass-card h-24 animate-pulse bg-white/[0.03]" />
      </div>

      <div
        v-else-if="siteCookies.length === 0"
        class="glass-card flex flex-col items-start justify-between gap-4 p-5 sm:flex-row sm:items-center"
      >
        <div class="flex items-start gap-3">
          <span
            class="flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl bg-cyan-400/10 text-cyan-200 ring-1 ring-white/10"
          >
            <Cookie :size="20" />
          </span>
          <div>
            <p class="text-sm font-medium text-slate-100">尚未配置自定义站点 Cookie</p>
            <p class="mt-1 max-w-lg text-xs leading-relaxed text-slate-400">
              支持导入或粘贴浏览器导出的 Netscape <code class="text-slate-300">cookies.txt</code>、JSON Cookie 列表或 <code class="text-slate-300">Cookie</code> 请求头字符串。
            </p>
          </div>
        </div>
        <button type="button" class="btn-ghost shrink-0" @click="openCreateDialog">
          <Plus :size="15" />
          立即添加
        </button>
      </div>

      <div v-else class="space-y-3">
        <article
          v-for="item in siteCookies"
          :key="item.id"
          class="glass-card p-4 transition sm:p-5"
          :class="item.enabled ? '' : 'opacity-70'"
        >
          <div class="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
            <div class="flex min-w-0 items-start gap-3">
              <span
                class="flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl ring-1 ring-white/10"
                :class="
                  item.enabled
                    ? 'bg-gradient-to-br from-cyan-400/20 to-indigo-400/20 text-cyan-200'
                    : 'bg-white/[0.04] text-slate-500'
                "
              >
                <Globe :size="19" />
              </span>

              <div class="min-w-0 space-y-2">
                <div class="flex flex-wrap items-center gap-2">
                  <h3 class="truncate text-sm font-semibold text-white">{{ item.name }}</h3>
                  <span
                    v-if="!item.enabled"
                    class="status-pill border-slate-400/20 bg-slate-500/10 text-slate-400"
                  >
                    已停用
                  </span>
                  <span
                    v-else-if="isExpired(item)"
                    class="status-pill border-amber-300/30 bg-amber-400/10 text-amber-200"
                  >
                    <span class="h-1.5 w-1.5 rounded-full bg-amber-300" />
                    可能已过期
                  </span>
                  <span
                    v-else
                    class="status-pill border-emerald-300/30 bg-emerald-400/10 text-emerald-200"
                  >
                    <span class="h-1.5 w-1.5 rounded-full bg-emerald-300" />
                    已启用
                  </span>
                </div>

                <div class="flex flex-wrap gap-1.5">
                  <span
                    v-for="domain in item.domains"
                    :key="domain"
                    class="inline-flex items-center rounded-md border border-white/10 bg-white/[0.04] px-2 py-0.5 font-mono text-[11px] text-slate-300"
                  >
                    {{ domain === '*' ? '默认兜底 (*)' : domain }}
                  </span>
                </div>

                <p class="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-slate-500">
                  <span>共 {{ item.cookie_count }} 条 Cookie</span>
                  <span>· {{ FORMAT_LABELS[item.format] || item.format }}</span>
                  <span v-if="item.expires_at">· 有效期至 {{ formatDate(item.expires_at) }}</span>
                  <span>· 更新于 {{ formatDate(item.updated_at) }}</span>
                </p>
              </div>
            </div>

            <div class="flex shrink-0 items-center justify-end gap-2">
              <button
                type="button"
                role="switch"
                :aria-checked="item.enabled"
                :aria-label="item.enabled ? `停用 ${item.name}` : `启用 ${item.name}`"
                :title="item.enabled ? '点击停用' : '点击启用'"
                :disabled="togglingId === item.id"
                class="relative inline-flex h-6 w-11 shrink-0 items-center rounded-full border transition focus-visible:ring-2 focus-visible:ring-cyan-300/60 focus-visible:outline-none disabled:opacity-50"
                :class="
                  item.enabled
                    ? 'border-cyan-300/40 bg-cyan-400/30'
                    : 'border-white/10 bg-white/[0.06]'
                "
                @click="toggleEnabled(item)"
              >
                <span
                  class="inline-block h-4 w-4 rounded-full bg-white shadow transition-transform"
                  :class="item.enabled ? 'translate-x-5.5' : 'translate-x-1'"
                />
              </button>

              <button
                type="button"
                class="icon-btn"
                :title="expandedCookieId === item.id ? '收起 Cookie 值' : '查看已有 Cookie 值'"
                :aria-label="expandedCookieId === item.id ? `收起 ${item.name} 的 Cookie 值` : `查看 ${item.name} 的 Cookie 值`"
                :aria-expanded="expandedCookieId === item.id"
                @click="toggleInspectCookie(item)"
              >
                <EyeOff v-if="expandedCookieId === item.id" :size="15" />
                <Eye v-else :size="15" />
              </button>

              <button
                type="button"
                class="icon-btn"
                title="编辑"
                :aria-label="`编辑 ${item.name}`"
                @click="openEditDialog(item)"
              >
                <Pencil :size="15" />
              </button>

              <button
                type="button"
                class="icon-btn hover:border-rose-300/30 hover:bg-rose-500/15 hover:text-rose-200"
                title="删除"
                :aria-label="`删除 ${item.name}`"
                @click="deletingCookie = item"
              >
                <Trash2 :size="15" />
              </button>
            </div>
          </div>

          <div
            v-if="expandedCookieId === item.id"
            class="mt-4 border-t border-white/10 pt-3.5"
          >
            <div
              v-if="detailLoadingId === item.id && !cookieDetails[item.id]"
              class="flex items-center gap-2 py-4 text-xs text-slate-400"
            >
              <LoaderCircle :size="14" class="animate-spin text-cyan-300" />
              <span>正在加载 Cookie 值…</span>
            </div>

            <template v-else-if="cookieDetails[item.id]">
              <div class="mb-2.5 flex flex-wrap items-center justify-between gap-2">
                <div class="inline-flex items-center gap-1 rounded-lg border border-white/10 bg-white/[0.03] p-0.5 text-[11px]">
                  <button
                    type="button"
                    class="rounded-md px-2 py-1 transition"
                    :class="
                      detailViewMode === 'entries'
                        ? 'bg-white/10 font-medium text-white'
                        : 'text-slate-400 hover:text-slate-200'
                    "
                    @click="detailViewMode = 'entries'"
                  >
                    键值列表 ({{ cookieDetails[item.id]!.entries.length }})
                  </button>
                  <button
                    type="button"
                    class="rounded-md px-2 py-1 transition"
                    :class="
                      detailViewMode === 'raw'
                        ? 'bg-white/10 font-medium text-white'
                        : 'text-slate-400 hover:text-slate-200'
                    "
                    @click="detailViewMode = 'raw'"
                  >
                    Netscape 原文
                  </button>
                </div>

                <button
                  type="button"
                  class="inline-flex items-center gap-1 rounded-lg border border-white/10 bg-white/[0.04] px-2.5 py-1 text-[11px] font-medium text-slate-200 transition hover:border-white/20 hover:bg-white/[0.08]"
                  @click="copyText(cookieDetails[item.id]!.content, `raw-${item.id}`)"
                >
                  <Check v-if="copiedKey === `raw-${item.id}`" :size="12" class="text-emerald-300" />
                  <Copy v-else :size="12" />
                  <span>{{ copiedKey === `raw-${item.id}` ? '已复制原文' : '复制原文' }}</span>
                </button>
              </div>

              <div
                v-if="detailViewMode === 'entries'"
                class="max-h-72 space-y-1.5 overflow-y-auto rounded-xl border border-white/10 bg-slate-950/60 p-2.5"
              >
                <div
                  v-for="(entry, idx) in cookieDetails[item.id]!.entries"
                  :key="`${entry.domain}-${entry.path}-${entry.name}-${idx}`"
                  class="rounded-lg border border-white/[0.06] bg-white/[0.02] px-3 py-2"
                >
                  <div class="flex flex-wrap items-center justify-between gap-2">
                    <div class="flex min-w-0 flex-wrap items-center gap-1.5">
                      <span class="font-mono text-xs font-semibold text-cyan-200">{{ entry.name }}</span>
                      <span class="font-mono text-[10px] text-slate-500">{{ entry.domain }}{{ entry.path }}</span>
                      <span
                        v-if="entry.http_only"
                        class="rounded bg-indigo-400/15 px-1.5 py-0.5 text-[10px] text-indigo-200"
                      >
                        HttpOnly
                      </span>
                      <span
                        v-if="entry.secure"
                        class="rounded bg-emerald-400/15 px-1.5 py-0.5 text-[10px] text-emerald-200"
                      >
                        Secure
                      </span>
                    </div>
                    <button
                      type="button"
                      class="inline-flex items-center gap-1 text-[11px] text-slate-400 transition hover:text-cyan-200"
                      @click="copyText(entry.value, `val-${item.id}-${idx}`)"
                    >
                      <Check v-if="copiedKey === `val-${item.id}-${idx}`" :size="12" class="text-emerald-300" />
                      <Copy v-else :size="12" />
                      <span>{{ copiedKey === `val-${item.id}-${idx}` ? '已复制' : '复制值' }}</span>
                    </button>
                  </div>
                  <p class="mt-1 break-all font-mono text-[11px] leading-relaxed text-slate-300 select-all">
                    {{ entry.value }}
                  </p>
                </div>
                <p
                  v-if="cookieDetails[item.id]!.entries.length === 0"
                  class="py-4 text-center text-xs text-slate-500"
                >
                  文件内容为空
                </p>
              </div>

              <pre
                v-else
                class="max-h-72 overflow-auto rounded-xl border border-white/10 bg-slate-950/70 p-3 font-mono text-[11px] leading-relaxed whitespace-pre text-slate-300 select-all"
              >{{ cookieDetails[item.id]!.content }}</pre>
            </template>
          </div>
        </article>
      </div>
    </section>

    <div class="glass-card space-y-1.5 p-4 text-xs leading-relaxed text-slate-500">
      <p>
        所有 Cookie 仅保存在 NAS 本地（权限 600）：哔哩哔哩存于
        <code class="text-slate-300">DATA_DIR/bilibili-cookies.txt</code>，自定义站点存于
        <code class="text-slate-300">DATA_DIR/cookies/</code>，不会上传到任何第三方服务。
      </p>
      <p>
        匹配优先级：哔哩哔哩扫码登录（仅 B 站域名）&gt; 已启用的自定义站点 Cookie（更精确的域名优先）&gt; 服务端环境变量
        <code class="text-slate-300">COOKIES_FILE</code>（{{ hasGlobalCookies ? '当前已配置' : '当前未配置' }}）。
      </p>
    </div>

    <QrLoginDialog v-if="qrOpen" @close="qrOpen = false" @success="onLoginSuccess" />

    <SiteCookieDialog
      v-if="dialogOpen"
      :editing="editingCookie"
      @close="closeDialog"
      @saved="onCookieSaved"
    />

    <ConfirmDialog
      v-if="deletingCookie"
      title="删除站点 Cookie"
      :message="`确定删除「${deletingCookie.name}」的 Cookie 配置吗？删除后将无法自动携带该站点登录态。`"
      confirm-label="确认删除"
      :busy="deleting"
      @cancel="deletingCookie = null"
      @confirm="confirmDelete"
    />
  </div>
</template>
