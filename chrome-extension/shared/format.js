/**
 * 展示文案与数值格式化工具。
 */

/**
 * 格式化视频时长（秒 -> MM:SS 或 HH:MM:SS）。
 * @param {number | null | undefined} seconds
 * @returns {string}
 */
export function formatDuration(seconds) {
  if (seconds == null || !Number.isFinite(seconds) || seconds < 0) return '--:--';
  const total = Math.floor(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = (n) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}

/**
 * 格式化字节大小。
 * @param {number | null | undefined} bytes
 * @returns {string}
 */
export function formatBytes(bytes) {
  if (bytes == null || !Number.isFinite(bytes) || bytes <= 0) return '';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let val = bytes;
  let idx = 0;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx += 1;
  }
  return `${val >= 100 || idx === 0 ? Math.round(val) : val.toFixed(1)} ${units[idx]}`;
}

/**
 * 格式化下载速度。
 * @param {number | null | undefined} speed
 * @returns {string}
 */
export function formatSpeed(speed) {
  const formatted = formatBytes(speed);
  return formatted ? `${formatted}/s` : '';
}

/**
 * 任务状态中文文案与样式类别。
 * @param {string} status
 * @returns {{ label: string, tone: string }}
 */
export function jobStatusMeta(status) {
  switch (status) {
    case 'queued':
      return { label: '排队中', tone: 'sky' };
    case 'running':
      return { label: '下载中', tone: 'cyan' };
    case 'completed':
      return { label: '已完成', tone: 'emerald' };
    case 'partial':
      return { label: '部分完成', tone: 'amber' };
    case 'failed':
      return { label: '失败', tone: 'rose' };
    case 'cancelled':
      return { label: '已取消', tone: 'slate' };
    case 'interrupted':
      return { label: '已中断', tone: 'amber' };
    default:
      return { label: status || '未知', tone: 'slate' };
  }
}

/**
 * 截取 URL 的简短可读展示（域名 + 末尾文件名）。
 * @param {string} rawUrl
 * @returns {string}
 */
export function compactUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    const path = parsed.pathname.length > 42
      ? `${parsed.pathname.slice(0, 18)}…${parsed.pathname.slice(-20)}`
      : parsed.pathname;
    return `${parsed.host}${path}`;
  } catch {
    return rawUrl || '';
  }
}

/**
 * 格式化 Unix 秒级时间戳为 YYYY-MM-DD 或 YYYY-MM-DD HH:mm。
 * @param {number | null | undefined} tsSeconds
 * @param {boolean} [withTime]
 * @returns {string}
 */
export function formatDate(tsSeconds, withTime = false) {
  if (tsSeconds == null || !Number.isFinite(tsSeconds) || tsSeconds <= 0) return '';
  const d = new Date(tsSeconds * 1000);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n) => String(n).padStart(2, '0');
  const datePart = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  if (!withTime) return datePart;
  return `${datePart} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/**
 * 站点 Cookie 格式的中文展示标签。
 * @param {string} format
 * @returns {string}
 */
export function cookieFormatLabel(format) {
  switch (format) {
    case 'netscape':
      return 'Netscape';
    case 'json':
      return 'JSON';
    case 'header':
      return '请求头';
    default:
      return format || '未知';
  }
}

/**
 * 从任意异常提取用户可读消息。
 * @param {unknown} error
 * @returns {string}
 */
export function errorMessage(error) {
  if (error instanceof Error && error.message) return error.message;
  if (typeof error === 'string' && error) return error;
  return '发生未知错误';
}
