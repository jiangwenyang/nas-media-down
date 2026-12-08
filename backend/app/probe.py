"""用 yt-dlp 探测 URL：识别单视频或播放列表，只返回必要的元数据。"""

from __future__ import annotations

import importlib.util
import logging
import re
import shutil
from urllib.parse import urlparse

import yt_dlp
from yt_dlp.networking.impersonate import ImpersonateTarget

from .bilibili import cookiefile_for, enrich_playlist_entries, https_url, is_bilibili_image_url
from .config import Settings
from .errors import friendly_error

logger = logging.getLogger(__name__)

# 从 B 站等 App 的分享文本中提取链接
URL_PATTERN = re.compile(
    r"https?://[A-Za-z0-9\-._~:/?#\[\]@!$&'()*+,;=%]+",
    re.IGNORECASE,
)
TRAILING_PUNCTUATION = ".,;:!?)]}>，。；：！？、】」』》〉\"'"


class ProbeError(Exception):
    """探测失败，消息可直接展示给用户。"""


def validate_url(text: str) -> str:
    """从网址或分享文本中提取第一个 http/https 链接并规范化。"""
    raw = (text or "").strip()
    match = URL_PATTERN.search(raw)
    if not match:
        raise ValueError("未找到有效链接，请粘贴网址或完整分享文本")
    cleaned = match.group(0).rstrip(TRAILING_PUNCTUATION)
    parsed = urlparse(cleaned)
    if parsed.scheme not in ("http", "https") or not parsed.netloc:
        raise ValueError("请输入有效的 http/https 网址")
    return cleaned


def sanitize_referer(raw: str | None) -> str | None:
    """规范化可选的 Referer 地址，仅允许单行 http/https URL。"""
    if not raw or not isinstance(raw, str):
        return None
    cleaned = raw.replace("\r", "").replace("\n", "").strip()
    if not cleaned:
        return None
    parsed = urlparse(cleaned)
    if parsed.scheme not in ("http", "https") or not parsed.netloc:
        return None
    return cleaned[:4096]


def sanitize_user_agent(raw: str | None) -> str | None:
    """规范化可选的 User-Agent 请求头，剔除换行控制字符。"""
    if not raw or not isinstance(raw, str):
        return None
    cleaned = raw.replace("\r", "").replace("\n", "").strip()
    return cleaned[:1024] if cleaned else None


def impersonate_available() -> bool:
    """检查运行环境是否已安装 yt-dlp 浏览器指纹依赖 curl-cffi。"""
    return importlib.util.find_spec("curl_cffi") is not None


def needs_impersonate_retry(exc: BaseException) -> bool:
    """判断异常是否适合切换到 curl-cffi（Chrome BoringSSL TLS 栈）重试。

    覆盖两类常见场景：
    1. Cloudflare / WAF 403 或 yt-dlp 明确建议 generic:impersonate；
    2. Python OpenSSL 3.x 在代理或 CDN 场景下的 TLS 握手异常（如 UNEXPECTED_EOF_WHILE_READING）。
    """
    lowered = str(exc).lower()
    return (
        "generic:impersonate" in lowered
        or "cloudflare anti-bot challenge" in lowered
        or "impersonation" in lowered
        or "http error 403" in lowered
        or "403: forbidden" in lowered
        or "unexpected_eof_while_reading" in lowered
        or "eof occurred in violation of protocol" in lowered
        or "sslerror" in lowered
    )


def apply_http_context(
    opts: dict,
    *,
    referer: str | None = None,
    user_agent: str | None = None,
    impersonate: bool = False,
) -> dict:
    """向 yt-dlp 参数注入 Referer、User-Agent 及可选的 curl-cffi 浏览器指纹配置。"""
    headers = dict(opts.get("http_headers") or {})
    clean_ref = sanitize_referer(referer)
    if clean_ref:
        headers["Referer"] = clean_ref

    use_impersonate = impersonate and impersonate_available()
    if use_impersonate:
        # 启用 impersonate 时交由 curl-cffi 维护一致的 Chrome TLS / UA / Client-Hints
        opts["impersonate"] = ImpersonateTarget("chrome")
        extractor_args = dict(opts.get("extractor_args") or {})
        generic_args = dict(extractor_args.get("generic") or {})
        generic_args["impersonate"] = ["chrome"]
        extractor_args["generic"] = generic_args
        opts["extractor_args"] = extractor_args
    else:
        clean_ua = sanitize_user_agent(user_agent)
        if clean_ua:
            headers["User-Agent"] = clean_ua

    if headers:
        opts["http_headers"] = headers
    return opts


def _base_opts(
    url: str,
    settings: Settings,
    *,
    referer: str | None = None,
    user_agent: str | None = None,
    impersonate: bool = False,
) -> dict:
    opts: dict = {
        "quiet": True,
        "no_warnings": True,
        "skip_download": True,
        "socket_timeout": 20,
        "retries": 3,
        "noplaylist": False,
    }
    clean_ref = sanitize_referer(referer)
    cookiefile = cookiefile_for(url, settings, referer=clean_ref)
    if cookiefile:
        opts["cookiefile"] = str(cookiefile)
    if shutil.which("deno"):
        opts["js_runtimes"] = {"deno": {}}
    return apply_http_context(
        opts, referer=clean_ref, user_agent=user_agent, impersonate=impersonate
    )


def _thumbnail(info: dict) -> str | None:
    raw = info.get("thumbnail")
    if not raw:
        thumbs = info.get("thumbnails") or []
        if thumbs:
            raw = thumbs[-1].get("url")
    if not isinstance(raw, str) or not raw.strip():
        return None
    return https_url(raw) if is_bilibili_image_url(raw) else raw.strip()


def _video_view(info: dict | None) -> dict | None:
    if not info:
        return None
    return {
        "id": info.get("id"),
        "title": info.get("title") or info.get("id") or "未命名视频",
        "duration": info.get("duration"),
        "thumbnail": _thumbnail(info),
        "uploader": info.get("uploader") or info.get("channel") or info.get("creator"),
        "webpage_url": info.get("webpage_url") or info.get("original_url"),
    }


def _entry_view(entry: dict, fallback_index: int) -> dict:
    raw_index = entry.get("playlist_index")
    try:
        index = int(raw_index) if raw_index is not None else fallback_index
    except (TypeError, ValueError):
        index = fallback_index
    return {
        "index": index,
        "id": entry.get("id"),
        "title": entry.get("title") or f"第 {index} 个视频",
        "duration": entry.get("duration"),
        "thumbnail": _thumbnail(entry),
    }


def probe_url(
    url: str,
    settings: Settings,
    *,
    referer: str | None = None,
    user_agent: str | None = None,
) -> dict:
    """探测 URL：返回单视频信息或播放列表条目，供前端展示与勾选。"""
    url = validate_url(url)
    clean_ref = sanitize_referer(referer)
    clean_ua = sanitize_user_agent(user_agent)

    def _run_extract(*, impersonate: bool) -> dict | None:
        opts = _base_opts(
            url,
            settings,
            referer=clean_ref,
            user_agent=clean_ua,
            impersonate=impersonate,
        )
        opts.update(
            {
                "extract_flat": "in_playlist",
                "playlist_items": f"1-{settings.max_playlist_items}",
            }
        )
        with yt_dlp.YoutubeDL(opts) as ydl:
            return ydl.extract_info(url, download=False)

    try:
        info = _run_extract(impersonate=False)
    except Exception as exc:  # noqa: BLE001 - yt-dlp 异常类型繁多，统一转译
        if needs_impersonate_retry(exc) and impersonate_available():
            logger.info("探测遇到浏览器指纹校验，启用 curl-cffi 重试：%s", url)
            try:
                info = _run_extract(impersonate=True)
            except Exception as retry_exc:  # noqa: BLE001
                raise ProbeError(friendly_error(retry_exc)) from retry_exc
        else:
            raise ProbeError(friendly_error(exc)) from exc

    if not info:
        raise ProbeError("未能解析该链接，请确认网址正确")

    if info.get("_type") in ("playlist", "multi_video"):
        raw_entries = [
            raw for raw in (info.get("entries") or []) if raw and isinstance(raw, dict)
        ]
        if not raw_entries:
            raise ProbeError("播放列表为空或无法读取")

        enrich_playlist_entries(info, raw_entries, settings, source_url=url)
        entries = [_entry_view(raw, idx) for idx, raw in enumerate(raw_entries, start=1)]

        playlist_count = int(info.get("playlist_count") or len(entries))
        video = None
        # YouTube 的 watch?v=X&list=Y 同时包含单个视频与播放列表，额外探测当前视频
        if "v=" in url and "list=" in url:
            single_opts = _base_opts(
                url, settings, referer=clean_ref, user_agent=clean_ua
            )
            single_opts["noplaylist"] = True
            try:
                with yt_dlp.YoutubeDL(single_opts) as ydl:
                    video = _video_view(ydl.extract_info(url, download=False))
            except Exception:  # noqa: BLE001 - 单个视频信息只用于展示，失败不影响列表
                video = None

        return {
            "kind": "playlist",
            "video": video,
            "playlist": {
                "id": info.get("id"),
                "title": info.get("title") or "未命名播放列表",
                "count": playlist_count,
                "truncated": playlist_count > len(entries),
                "entries": entries,
            },
        }

    return {"kind": "video", "video": _video_view(info), "playlist": None}
