<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, useId } from 'vue'
import { AlertCircle, Check, CheckCircle2, Copy, FileUp, LoaderCircle, Save, X } from 'lucide-vue-next'
import { api, errorMessage } from '../api'
import type { SiteCookie } from '../types'

interface SitePreset {
  label: string
  name: string
  domains: string
}

const PRESETS: SitePreset[] = [
  { label: 'YouTube', name: 'YouTube', domains: 'youtube.com, youtu.be' },
  { label: 'X / Twitter', name: 'X / Twitter', domains: 'x.com, twitter.com' },
  { label: '抖音', name: '抖音', domains: 'douyin.com, iesdouyin.com' },
  { label: 'TikTok', name: 'TikTok', domains: 'tiktok.com' },
  { label: 'Instagram', name: 'Instagram', domains: 'instagram.com' },
  { label: 'Vimeo', name: 'Vimeo', domains: 'vimeo.com' },
]

const props = defineProps<{
  editing?: SiteCookie | null
}>()

const emit = defineEmits<{
  close: []
  saved: [cookie: SiteCookie]
}>()

const isEdit = computed(() => Boolean(props.editing))

const titleId = useId()
const nameId = useId()
const nameErrorId = useId()
const domainsId = useId()
const domainsHintId = useId()
const domainsErrorId = useId()
const contentId = useId()
const contentHintId = useId()
const contentErrorId = useId()
const fileInputId = useId()
const enabledId = useId()

const dialogRef = ref<HTMLDialogElement | null>(null)
const nameInputRef = ref<HTMLInputElement | null>(null)
const domainsInputRef = ref<HTMLInputElement | null>(null)
const contentInputRef = ref<HTMLTextAreaElement | null>(null)

const name = ref(props.editing?.name ?? '')
const domainsText = ref(props.editing?.domains.join(', ') ?? '')
const content = ref('')
const loadedContent = ref<string | null>(null)
const loadingContent = ref(false)
const loadContentError = ref('')
const copiedContent = ref(false)
const enabled = ref(props.editing?.enabled ?? true)

const nameTouched = ref(false)
const domainsTouched = ref(false)
const contentTouched = ref(false)

const nameError = ref('')
const domainsError = ref('')
const contentError = ref('')
const submitError = ref('')
const saving = ref(false)

interface ClientCookiePreview {
  format: 'netscape' | 'json' | 'header'
  label: string
  count: number
  domains: string[]
}

const DOMAIN_RE =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/

function parseDomainTokens(raw: string): string[] {
  return raw
    .split(/[\s,，;；]+/)
    .map((item) => item.trim())
    .filter(Boolean)
}

function collapseDomains(rawDomains: string[]): string[] {
  const unique: string[] = []
  const seen = new Set<string>()
  for (const raw of rawDomains) {
    const host = raw.trim().replace(/^\.+/, '').toLowerCase()
    if (host && DOMAIN_RE.test(host) && !seen.has(host)) {
      seen.add(host)
      unique.push(host)
    }
  }
  const set = new Set(unique)
  return unique
    .filter((host) => {
      const parts = host.split('.')
      for (let i = 1; i < parts.length - 1; i += 1) {
        if (set.has(parts.slice(i).join('.'))) return false
      }
      return true
    })
    .slice(0, 20)
}

function inspectCookieText(raw: string): ClientCookiePreview | null {
  const trimmed = raw.trim()
  if (!trimmed) return null

  const netscapeDomains: string[] = []
  let netscapeCount = 0
  for (const rawLine of trimmed.split(/\r?\n/)) {
    let line = rawLine.trim()
    if (!line) continue
    if (line.startsWith('#HttpOnly_')) {
      line = line.slice('#HttpOnly_'.length)
    } else if (line.startsWith('#')) {
      continue
    }
    const parts = line.split('\t')
    if (parts.length >= 7 && parts[0].trim() && parts[5].trim()) {
      netscapeCount += 1
      netscapeDomains.push(parts[0].trim())
    }
  }
  if (netscapeCount > 0) {
    return {
      format: 'netscape',
      label: 'Netscape cookies.txt',
      count: netscapeCount,
      domains: collapseDomains(netscapeDomains),
    }
  }

  if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
    try {
      const parsed: unknown = JSON.parse(trimmed)
      const list = Array.isArray(parsed)
        ? parsed
        : parsed && typeof parsed === 'object' && Array.isArray((parsed as { cookies?: unknown }).cookies)
          ? ((parsed as { cookies: unknown[] }).cookies)
          : null
      if (list) {
        const jsonDomains: string[] = []
        let count = 0
        for (const item of list) {
          if (item && typeof item === 'object' && typeof (item as { name?: unknown }).name === 'string') {
            count += 1
            const dom = (item as { domain?: unknown }).domain
            if (typeof dom === 'string' && dom.trim()) jsonDomains.push(dom.trim())
          }
        }
        if (count > 0) {
          return {
            format: 'json',
            label: 'JSON Cookie 列表',
            count,
            domains: collapseDomains(jsonDomains),
          }
        }
      }
    } catch {
      // 不是合法 JSON，继续按 Header 字符串判断
    }
  }

  const stripped = trimmed.replace(/^cookie:\s*/i, '').replace(/^['"]|['"]$/g, '')
  const pairs = stripped
    .split(/[;\r\n]+/)
    .map((chunk) => chunk.trim())
    .filter((chunk) => {
      const eq = chunk.indexOf('=')
      return eq > 0
    })
  if (pairs.length > 0) {
    return {
      format: 'header',
      label: 'Cookie 请求头',
      count: pairs.length,
      domains: [],
    }
  }
  return null
}

const preview = computed(() => inspectCookieText(content.value))

function applyPreset(preset: SitePreset): void {
  name.value = preset.name
  domainsText.value = preset.domains
  nameError.value = ''
  domainsError.value = ''
}

function validateName(): boolean {
  if (!name.value.trim()) {
    nameError.value = '请填写站点名称，方便后续识别'
    return false
  }
  nameError.value = ''
  return true
}

function validateDomains(): boolean {
  const tokens = parseDomainTokens(domainsText.value)
  const canAutoDetect =
    !isEdit.value &&
    preview.value !== null &&
    preview.value.format !== 'header' &&
    preview.value.domains.length > 0

  if (tokens.length === 0) {
    if (canAutoDetect) {
      domainsError.value = ''
      return true
    }
    if (preview.value?.format === 'header') {
      domainsError.value = 'Cookie 请求头格式需要填写至少一个具体域名（如 youtube.com）'
      return false
    }
    if (isEdit.value) {
      domainsError.value = '请保留至少一个适用域名'
      return false
    }
    domainsError.value = '请填写至少一个适用域名（或先粘贴包含域名的 cookies.txt）'
    return false
  }

  if (preview.value?.format === 'header' && tokens.every((t) => t === '*')) {
    domainsError.value = 'Cookie 请求头格式不支持仅使用 *，请填写具体域名'
    return false
  }
  domainsError.value = ''
  return true
}

function validateContent(): boolean {
  if (isEdit.value && !content.value.trim()) {
    contentError.value = ''
    return true
  }
  if (!content.value.trim()) {
    contentError.value = '请粘贴或导入 Cookie 内容'
    return false
  }
  if (!preview.value) {
    contentError.value = '未能识别 Cookie 格式，请粘贴 Netscape cookies.txt、JSON 或 key=value; 字符串'
    return false
  }
  contentError.value = ''
  return true
}

function onNameBlur(): void {
  nameTouched.value = true
  validateName()
}

function onDomainsBlur(): void {
  domainsTouched.value = true
  validateDomains()
}

function onContentBlur(): void {
  contentTouched.value = true
  validateContent()
}

function onNameInput(): void {
  if (nameError.value) validateName()
  submitError.value = ''
}

function onDomainsInput(): void {
  if (domainsError.value) validateDomains()
  submitError.value = ''
}

function onContentInput(): void {
  if (contentError.value) validateContent()
  if (domainsError.value) validateDomains()
  submitError.value = ''
}

async function onFileSelected(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  input.value = ''
  if (!file) return
  if (file.size > 512_000) {
    contentError.value = '文件过大（上限 500 KB），请仅导出目标站点的 Cookie'
    return
  }
  try {
    const text = await file.text()
    content.value = text
    contentError.value = ''
    submitError.value = ''
    const detected = inspectCookieText(text)
    if (detected && detected.domains.length > 0 && !domainsText.value.trim()) {
      domainsText.value = detected.domains.join(', ')
      domainsError.value = ''
    }
    if (detected && detected.domains.length > 0 && !name.value.trim()) {
      const first = detected.domains[0]
      const base = first.split('.')[0] || first
      name.value = base.charAt(0).toUpperCase() + base.slice(1)
      nameError.value = ''
    }
  } catch {
    contentError.value = '读取文件失败，请重试或直接粘贴文本'
  }
}

function fillDetectedDomains(): void {
  if (!preview.value || preview.value.domains.length === 0) return
  domainsText.value = preview.value.domains.join(', ')
  domainsError.value = ''
}

async function loadExistingContent(): Promise<void> {
  if (!props.editing) return
  loadingContent.value = true
  loadContentError.value = ''
  try {
    const detail = await api.getSiteCookie(props.editing.id)
    loadedContent.value = detail.content
    if (!content.value) {
      content.value = detail.content
    }
  } catch (err) {
    loadContentError.value = errorMessage(err)
  } finally {
    loadingContent.value = false
  }
}

async function copyCurrentContent(): Promise<void> {
  if (!content.value) return
  try {
    await navigator.clipboard.writeText(content.value)
    copiedContent.value = true
    setTimeout(() => {
      copiedContent.value = false
    }, 1600)
  } catch {
    // ignore clipboard permission errors
  }
}

async function submit(): Promise<void> {
  if (saving.value || loadingContent.value) return
  nameTouched.value = true
  domainsTouched.value = true
  contentTouched.value = true

  const nameOk = validateName()
  const contentOk = validateContent()
  const domainsOk = validateDomains()

  if (!nameOk) {
    nameInputRef.value?.focus()
    return
  }
  if (!domainsOk) {
    domainsInputRef.value?.focus()
    return
  }
  if (!contentOk) {
    contentInputRef.value?.focus()
    return
  }

  saving.value = true
  submitError.value = ''
  const domainTokens = parseDomainTokens(domainsText.value)
  const contentChanged =
    loadedContent.value === null
      ? Boolean(content.value.trim())
      : content.value !== loadedContent.value && Boolean(content.value.trim())

  try {
    let saved: SiteCookie
    if (props.editing) {
      saved = await api.updateSiteCookie(props.editing.id, {
        name: name.value.trim(),
        domains: domainTokens,
        ...(contentChanged ? { content: content.value } : {}),
        enabled: enabled.value,
      })
    } else {
      saved = await api.createSiteCookie({
        name: name.value.trim(),
        domains: domainTokens,
        content: content.value,
        enabled: enabled.value,
      })
    }
    emit('saved', saved)
  } catch (err) {
    submitError.value = errorMessage(err)
  } finally {
    saving.value = false
  }
}

function requestClose(): void {
  if (saving.value) return
  dialogRef.value?.close()
}

function handleDialogClose(): void {
  const dialog = dialogRef.value
  if (dialog) {
    dialog.returnValue = ''
  }
  emit('close')
}

function handleDialogCancel(event: Event): void {
  if (saving.value) {
    event.preventDefault()
  }
}

// 兼容不支持 <dialog closedby="any"> 的浏览器（如 Safari），同时避免选字拖出弹窗时误关闭
let cleanupLightDismiss: (() => void) | null = null

onMounted(() => {
  const dialog = dialogRef.value
  if (!dialog) return
  if (!dialog.open) {
    dialog.showModal()
  }
  if (props.editing) {
    void loadExistingContent()
  }

  if (!('closedBy' in HTMLDialogElement.prototype)) {
    const isOutside = (event: PointerEvent): boolean => {
      const rect = dialog.getBoundingClientRect()
      return (
        event.clientX < rect.left ||
        event.clientX > rect.right ||
        event.clientY < rect.top ||
        event.clientY > rect.bottom
      )
    }
    let pressedOutside = false
    const onPointerDown = (event: PointerEvent) => {
      pressedOutside = isOutside(event)
    }
    const onPointerUp = (event: PointerEvent) => {
      if (pressedOutside && isOutside(event) && !saving.value) {
        dialog.close()
      }
      pressedOutside = false
    }
    dialog.addEventListener('pointerdown', onPointerDown)
    dialog.addEventListener('pointerup', onPointerUp)
    cleanupLightDismiss = () => {
      dialog.removeEventListener('pointerdown', onPointerDown)
      dialog.removeEventListener('pointerup', onPointerUp)
    }
  }
})

onUnmounted(() => {
  cleanupLightDismiss?.()
  if (dialogRef.value?.open) {
    dialogRef.value.close()
  }
})
</script>

<template>
  <dialog
    ref="dialogRef"
    class="modal-dialog animate-float-in"
    closedby="any"
    :aria-labelledby="titleId"
    @close="handleDialogClose"
    @cancel="handleDialogCancel"
  >
    <div class="p-5 sm:p-6">
      <header class="flex items-start justify-between gap-3">
        <div>
          <h1 :id="titleId" class="text-base font-semibold text-white">
            {{ isEdit ? '编辑站点 Cookie' : '添加自定义站点 Cookie' }}
          </h1>
          <p class="mt-1 text-xs leading-relaxed text-slate-400">
            按域名自动匹配，支持 Netscape cookies.txt、JSON 导出或请求头 Cookie 字符串。
          </p>
        </div>
        <button
          type="button"
          class="icon-btn shrink-0"
          aria-label="关闭弹窗"
          :disabled="saving"
          @click="requestClose"
        >
          <X :size="16" />
        </button>
      </header>

      <div v-if="!isEdit" class="mt-4">
        <p class="text-[11px] font-medium text-slate-400">常用站点快捷填入</p>
        <div class="mt-2 flex flex-wrap gap-1.5">
          <button
            v-for="preset in PRESETS"
            :key="preset.label"
            type="button"
            class="rounded-lg border border-white/10 bg-white/[0.03] px-2.5 py-1.5 text-xs text-slate-300 transition hover:border-cyan-300/40 hover:bg-cyan-300/10 hover:text-cyan-100 focus-visible:ring-2 focus-visible:ring-cyan-300/60 focus-visible:outline-none"
            @click="applyPreset(preset)"
          >
            {{ preset.label }}
          </button>
        </div>
      </div>

      <form method="post" novalidate class="mt-4 space-y-4" @submit.prevent="submit">
        <div class="space-y-1.5">
          <label :for="nameId" class="block text-xs font-medium text-slate-200">
            站点名称 <span aria-hidden="true" class="text-rose-300">*</span>
          </label>
          <input
            :id="nameId"
            ref="nameInputRef"
            v-model="name"
            type="text"
            name="name"
            required
            autofocus
            maxlength="100"
            enterkeyhint="next"
            placeholder="例如：YouTube、X / Twitter、4kcz"
            class="field min-h-11 text-base sm:text-sm"
            :aria-invalid="nameError ? 'true' : undefined"
            :aria-describedby="nameError ? nameErrorId : undefined"
            @blur="onNameBlur"
            @input="onNameInput"
          />
          <p
            v-if="nameError"
            :id="nameErrorId"
            aria-live="polite"
            class="flex items-center gap-1.5 text-xs text-rose-300"
          >
            <AlertCircle :size="13" class="shrink-0" />
            <span>{{ nameError }}</span>
          </p>
        </div>

        <div class="space-y-1.5">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <label :for="domainsId" class="block text-xs font-medium text-slate-200">
              适用域名
              <span v-if="isEdit || preview?.format === 'header'" aria-hidden="true" class="text-rose-300">*</span>
            </label>
            <button
              v-if="preview && preview.domains.length > 0"
              type="button"
              class="text-[11px] font-medium text-cyan-300 transition hover:text-cyan-200 focus-visible:underline focus-visible:outline-none"
              @click="fillDetectedDomains"
            >
              填入识别到的 {{ preview.domains.length }} 个域名
            </button>
          </div>
          <input
            :id="domainsId"
            ref="domainsInputRef"
            v-model="domainsText"
            type="text"
            name="domains"
            autocorrect="off"
            autocapitalize="none"
            spellcheck="false"
            enterkeyhint="next"
            placeholder="youtube.com, youtu.be（留空将自动从 cookies.txt 提取）"
            class="field min-h-11 text-base sm:text-sm"
            :aria-invalid="domainsError ? 'true' : undefined"
            :aria-describedby="domainsError ? `${domainsHintId} ${domainsErrorId}` : domainsHintId"
            @blur="onDomainsBlur"
            @input="onDomainsInput"
          />
          <p :id="domainsHintId" class="text-[11px] leading-relaxed text-slate-400">
            多个域名用逗号或空格分隔，填写主域名（如 <code class="text-slate-300">youtube.com</code>）可自动匹配所有子域名；Netscape/JSON 格式支持填写 <code class="text-slate-300">*</code> 作为默认兜底。
          </p>
          <p
            v-if="domainsError"
            :id="domainsErrorId"
            aria-live="polite"
            class="flex items-center gap-1.5 text-xs text-rose-300"
          >
            <AlertCircle :size="13" class="shrink-0" />
            <span>{{ domainsError }}</span>
          </p>
        </div>

        <div class="space-y-1.5">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <label :for="contentId" class="block text-xs font-medium text-slate-200">
              Cookie 内容
              <span v-if="!isEdit" aria-hidden="true" class="text-rose-300">*</span>
              <span v-else class="font-normal text-slate-400">（已载入当前保存的值，可直接查看或修改）</span>
            </label>
            <div class="flex items-center gap-1.5">
              <button
                v-if="content"
                type="button"
                class="inline-flex cursor-pointer items-center gap-1 rounded-lg border border-white/10 bg-white/[0.04] px-2.5 py-1 text-[11px] font-medium text-slate-200 transition hover:border-white/20 hover:bg-white/[0.08] focus-visible:ring-2 focus-visible:ring-cyan-300/60 focus-visible:outline-none"
                @click="copyCurrentContent"
              >
                <Check v-if="copiedContent" :size="13" class="text-emerald-300" />
                <Copy v-else :size="13" />
                <span>{{ copiedContent ? '已复制' : '复制' }}</span>
              </button>
              <label
                :for="fileInputId"
                class="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-white/10 bg-white/[0.04] px-2.5 py-1 text-[11px] font-medium text-slate-200 transition hover:border-white/20 hover:bg-white/[0.08] focus-within:ring-2 focus-within:ring-cyan-300/60"
              >
                <FileUp :size="13" />
                <span>导入文件 (.txt / .json)</span>
                <input
                  :id="fileInputId"
                  type="file"
                  accept=".txt,.json,text/plain,application/json"
                  class="visually-hidden"
                  @change="onFileSelected"
                />
              </label>
            </div>
          </div>
          <div
            v-if="loadingContent"
            class="flex h-36 items-center justify-center gap-2 rounded-xl border border-white/10 bg-slate-950/70 text-xs text-slate-400"
          >
            <LoaderCircle :size="15" class="animate-spin text-cyan-300" />
            <span>正在读取已保存的 Cookie 值…</span>
          </div>
          <textarea
            v-else
            :id="contentId"
            ref="contentInputRef"
            v-model="content"
            name="content"
            rows="6"
            :required="!isEdit"
            autocorrect="off"
            autocapitalize="none"
            spellcheck="false"
            :placeholder="
              isEdit
                ? `当前已保存 ${editing?.cookie_count ?? 0} 条 Cookie。粘贴或导入新内容将覆盖现有 Cookie。`
                : '# Netscape HTTP Cookie File\n.youtube.com\tTRUE\t/\tTRUE\t1799999999\tSID\t...\n\n或粘贴浏览器请求头：SID=xxx; HSID=yyy'
            "
            class="field min-h-[9rem] resize-y font-mono text-base leading-relaxed sm:text-xs"
            :aria-invalid="contentError ? 'true' : undefined"
            :aria-describedby="contentError ? `${contentHintId} ${contentErrorId}` : contentHintId"
            @blur="onContentBlur"
            @input="onContentInput"
          />
          <p
            v-if="loadContentError"
            class="flex items-center gap-1.5 text-xs text-amber-200"
          >
            <AlertCircle :size="13" class="shrink-0" />
            <span>读取已有内容失败：{{ loadContentError }}（仍可粘贴新内容覆盖，或留空保留原值）</span>
          </p>
          <div :id="contentHintId" class="flex flex-wrap items-center justify-between gap-2 text-[11px]">
            <span v-if="preview" class="inline-flex items-center gap-1.5 text-emerald-300">
              <CheckCircle2 :size="13" />
              已识别：{{ preview.label }} · {{ preview.count }} 条
            </span>
            <span v-else class="text-slate-400">
              推荐使用浏览器扩展「Get cookies.txt LOCALLY」或「Cookie-Editor」导出。
            </span>
          </div>
          <p
            v-if="contentError"
            :id="contentErrorId"
            aria-live="polite"
            class="flex items-center gap-1.5 text-xs text-rose-300"
          >
            <AlertCircle :size="13" class="shrink-0" />
            <span>{{ contentError }}</span>
          </p>
        </div>

        <div class="flex items-center gap-2.5 pt-1">
          <input
            :id="enabledId"
            v-model="enabled"
            type="checkbox"
            name="enabled"
            class="h-4 w-4 rounded border-white/20 bg-slate-900 accent-cyan-300 focus-visible:ring-2 focus-visible:ring-cyan-300/60"
          />
          <label :for="enabledId" class="text-xs text-slate-300">
            立即启用该站点 Cookie
          </label>
        </div>

        <p
          v-if="submitError"
          role="alert"
          class="flex items-start gap-2 rounded-xl border border-rose-300/20 bg-rose-500/10 px-3 py-2.5 text-xs leading-relaxed text-rose-200"
        >
          <AlertCircle :size="15" class="mt-0.5 shrink-0" />
          <span>{{ submitError }}</span>
        </p>

        <div class="flex items-center justify-end gap-2 pt-2">
          <button
            type="button"
            class="btn-ghost min-h-11"
            :disabled="saving"
            @click="requestClose"
          >
            取消
          </button>
          <button type="submit" class="btn-primary min-h-11" :disabled="saving">
            <LoaderCircle v-if="saving" :size="16" class="animate-spin" />
            <Save v-else :size="16" />
            {{ saving ? '保存中…' : isEdit ? '保存修改' : '保存配置' }}
          </button>
        </div>
      </form>
    </div>
  </dialog>
</template>
