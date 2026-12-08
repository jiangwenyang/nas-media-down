"""哔哩哔哩扫码登录：生成二维码、轮询状态并保存 yt-dlp 可用的 Cookie。"""

from __future__ import annotations

import logging
import math
import os
import re
import time
from http.cookies import SimpleCookie
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, urlparse

import requests

from . import cookies as site_cookies
from .config import Settings

logger = logging.getLogger(__name__)

BILIBILI_COOKIE_FILENAME = "bilibili-cookies.txt"
GENERATE_URL = "https://passport.bilibili.com/x/passport-login/web/qrcode/generate"
POLL_URL = "https://passport.bilibili.com/x/passport-login/web/qrcode/poll"
NAV_URL = "https://api.bilibili.com/x/web-interface/nav"
VIEW_URL = "https://api.bilibili.com/x/web-interface/view"
PAGELIST_URL = "https://api.bilibili.com/x/player/pagelist"
SEASONS_ARCHIVES_URL = "https://api.bilibili.com/x/polymer/web-space/seasons_archives_list"
SERIES_ARCHIVES_URL = "https://api.bilibili.com/x/series/archives"
MEDIALIST_URL = "https://api.bilibili.com/x/v2/medialist/resource/list"
FAV_LIST_URL = "https://api.bilibili.com/x/v3/fav/resource/list"
WATCHLATER_URL = "https://api.bilibili.com/x/v2/history/toview/web"
PGC_SEASON_URL = "https://api.bilibili.com/pgc/view/web/season"
PROBE_API_TIMEOUT = 10
MAX_ENRICH_PAGES = 25

_BVID_PATTERN = re.compile(r"\b(BV[0-9A-Za-z]{6,20})\b")
_AVID_PATTERN = re.compile(r"/video/av(\d+)", re.IGNORECASE)
_EPID_PATTERN = re.compile(r"/bangumi/play/ep(\d+)", re.IGNORECASE)
USER_AGENT = (
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)
HEADERS = {"User-Agent": USER_AGENT, "Referer": "https://www.bilibili.com/"}
COOKIE_TTL = 180 * 24 * 3600
URL_COOKIE_NAMES = {
    "SESSDATA",
    "bili_jct",
    "DedeUserID",
    "DedeUserID__ckMd5",
    "sid",
    "b_nut",
}
QR_MESSAGES = {
    0: "登录成功",
    86101: "等待扫码",
    86090: "已扫码，请在手机确认",
    86038: "二维码已过期",
}


class BilibiliError(Exception):
    """B 站接口调用失败，消息可直接展示。"""


def cookie_path(settings: Settings) -> Path:
    """B 站登录 Cookie 的保存位置（容器内 /data 卷）。"""
    return settings.data_dir / BILIBILI_COOKIE_FILENAME


def cookie_values(settings: Settings) -> dict[str, str]:
    """读取扫码登录保存的 Cookie，供 B 站 API 请求使用。"""
    path = cookie_path(settings)
    if not path.exists():
        return {}
    return {name: value for name, value, _ in _read_cookie_entries(path)}


def self_uid(settings: Settings) -> str | None:
    """从登录 Cookie 中读取当前账号的 UID。"""
    return cookie_values(settings).get("DedeUserID") or None


def is_bilibili_url(url: str) -> bool:
    """判断 URL 是否属于哔哩哔哩域名。"""
    host = (urlparse(url).hostname or "").lower()
    return host in {"bilibili.com", "b23.tv"} or host.endswith(
        (".bilibili.com", ".b23.tv")
    )


def https_url(url: str | None) -> str | None:
    """把 B 站返回的 http 图片地址升级为 https，避免混合内容拦截。"""
    if not url or not isinstance(url, str):
        return None
    cleaned = url.strip()
    if not cleaned:
        return None
    if cleaned.startswith("//"):
        return f"https:{cleaned}"
    if cleaned.startswith("http://"):
        return cleaned.replace("http://", "https://", 1)
    return cleaned


def is_bilibili_image_url(url: str) -> bool:
    """判断图片 URL 是否来自 B 站 CDN。"""
    host = (urlparse(url).hostname or "").lower()
    return host.endswith((".hdslb.com", ".biliimg.com", ".bilibili.com"))


def cookiefile_for(
    url: str,
    settings: Settings,
    *,
    referer: str | None = None,
) -> Path | None:
    """为 URL 选择 Cookie 文件。

    优先级：B 站扫码登录 > 已启用的自定义站点 Cookie（目标 URL 优先，其次来源页 Referer）> 全局 COOKIES_FILE。
    """
    if is_bilibili_url(url):
        managed = cookie_path(settings)
        if managed.exists() and managed.stat().st_size > 0:
            return managed
    custom = site_cookies.match_cookiefile(url, settings)
    if custom is not None:
        return custom
    if referer:
        ref_custom = site_cookies.match_cookiefile(referer, settings)
        if ref_custom is not None:
            return ref_custom
    if settings.cookies_file and settings.cookies_file.exists():
        return settings.cookies_file
    return None


def _get_json(url: str) -> dict:
    try:
        response = requests.get(url, headers=HEADERS, timeout=15)
        response.raise_for_status()
        payload = response.json()
    except requests.RequestException as exc:
        raise BilibiliError(f"无法连接哔哩哔哩：{exc}") from exc
    except ValueError as exc:
        raise BilibiliError("哔哩哔哩返回了无效响应") from exc
    if not isinstance(payload, dict):
        raise BilibiliError("哔哩哔哩返回了无效响应")
    return payload


def generate_qrcode() -> dict[str, str]:
    """请求官方接口生成登录二维码。"""
    payload = _get_json(GENERATE_URL)
    if payload.get("code") != 0:
        raise BilibiliError(str(payload.get("message") or "生成二维码失败"))
    data = payload.get("data") or {}
    if not data.get("url") or not data.get("qrcode_key"):
        raise BilibiliError("未能生成登录二维码")
    return {"url": str(data["url"]), "key": str(data["qrcode_key"])}


def poll_qrcode(settings: Settings, key: str) -> dict:
    """轮询扫码状态；成功后把 Cookie 写入本地文件。"""
    try:
        response = requests.get(
            POLL_URL,
            params={"qrcode_key": key, "source": "main-fe-header"},
            headers=HEADERS,
            timeout=15,
        )
        response.raise_for_status()
        payload = response.json()
    except requests.RequestException as exc:
        raise BilibiliError(f"无法连接哔哩哔哩：{exc}") from exc
    except ValueError as exc:
        raise BilibiliError("哔哩哔哩返回了无效响应") from exc

    if not isinstance(payload, dict):
        raise BilibiliError("哔哩哔哩返回了无效响应")
    data = payload.get("data")
    if not isinstance(data, dict):
        data = {}
    try:
        code = int(data.get("code", -1))
    except (TypeError, ValueError):
        code = -1

    result: dict = {
        "code": code,
        "status": QR_MESSAGES.get(code, str(data.get("message") or "未知状态")),
        "logged_in": False,
        "uname": None,
        "vip": False,
    }
    if code != 0:
        return result

    cookies = _collect_cookies(
        str(data.get("url") or ""), _set_cookie_headers(response)
    )
    if "SESSDATA" not in cookies:
        raise BilibiliError("登录成功但未取得 SESSDATA，请重试")
    _write_cookies(settings, cookies)
    logger.info("哔哩哔哩扫码登录成功，Cookie 已保存")

    status = session_status(settings)
    result.update(
        {
            "logged_in": bool(status.get("logged_in")),
            "uname": status.get("uname"),
            "vip": bool(status.get("vip")),
        }
    )
    return result


def session_status(settings: Settings) -> dict:
    """读取本地 Cookie 并调用 nav 接口验证登录态。"""
    path = cookie_path(settings)
    entries = _read_cookie_entries(path) if path.exists() else []
    if not entries:
        return {"logged_in": False, "uname": None, "vip": False, "expires_at": None}

    values = {name: value for name, value, _ in entries}
    expires_at = max((expiry for _, _, expiry in entries), default=None)
    if "SESSDATA" not in values:
        return {"logged_in": False, "uname": None, "vip": False, "expires_at": None}

    try:
        response = requests.get(
            NAV_URL, headers=HEADERS, cookies=values, timeout=15
        )
        payload = response.json()
    except (requests.RequestException, ValueError):
        # 网络暂时不可用时保留“已保存登录信息”的状态，不强制重新扫码
        return {"logged_in": True, "uname": None, "vip": False, "expires_at": expires_at}

    if not isinstance(payload, dict):
        return {"logged_in": True, "uname": None, "vip": False, "expires_at": expires_at}
    data = payload.get("data")
    if not isinstance(data, dict):
        data = {}
    code = payload.get("code")
    if code == -101:
        return {"logged_in": False, "uname": None, "vip": False, "expires_at": None}
    if code != 0:
        # 接口风控等异常时，只要本地 Cookie 还在就保留登录状态
        return {"logged_in": True, "uname": None, "vip": False, "expires_at": expires_at}
    logged_in = bool(data.get("isLogin"))
    return {
        "logged_in": logged_in,
        "uname": data.get("uname") if logged_in else None,
        "vip": bool(data.get("vipStatus") == 1) if logged_in else False,
        "expires_at": expires_at if logged_in else None,
    }


def logout(settings: Settings) -> None:
    """删除本地登录 Cookie。"""
    path = cookie_path(settings)
    path.unlink(missing_ok=True)
    path.with_name(path.name + ".tmp").unlink(missing_ok=True)
    logger.info("已删除哔哩哔哩登录 Cookie")


def _clean_cookie_value(value: str) -> str:
    return value.replace("\t", "").replace("\r", "").replace("\n", "")


def _set_cookie_headers(response: requests.Response) -> list[str]:
    """读取响应中的多条 Set-Cookie；requests 的 headers 不提供 getlist。"""
    raw_headers = getattr(response.raw, "headers", None)
    if raw_headers is not None and hasattr(raw_headers, "getlist"):
        return list(raw_headers.getlist("Set-Cookie"))
    value = response.headers.get("Set-Cookie")
    return [value] if value else []


def _collect_cookies(url: str, set_cookie_headers: list[str]) -> dict[str, dict]:
    """合并 Set-Cookie 与登录跳转 URL 中的 Cookie，只保留 B 站域名。"""
    now = int(time.time())
    default_expiry = now + COOKIE_TTL
    cookies: dict[str, dict] = {}

    for header in set_cookie_headers:
        jar = SimpleCookie()
        try:
            jar.load(header)
        except Exception:  # noqa: BLE001 - 单条 Cookie 解析失败不影响登录
            continue
        for name, morsel in jar.items():
            domain = morsel["domain"] or ".bilibili.com"
            if "bilibili.com" not in domain:
                continue
            expiry = default_expiry
            max_age = morsel["max-age"]
            if max_age not in (None, ""):
                try:
                    expiry = now + int(max_age)
                except (TypeError, ValueError):
                    pass
            cookies[name] = {
                "value": _clean_cookie_value(morsel.value),
                "domain": domain if domain.startswith(".") else f".{domain}",
                "path": morsel["path"] or "/",
                "secure": bool(morsel["secure"]),
                "expires": expiry,
            }

    # parse_qs 已完成 URL 解码，不能再 unquote 一次
    for name, values in parse_qs(urlparse(url).query).items():
        if name not in URL_COOKIE_NAMES and not name.startswith("buvid"):
            continue
        if not values:
            continue
        cookies[name] = {
            "value": _clean_cookie_value(values[-1]),
            "domain": ".bilibili.com",
            "path": "/",
            "secure": True,
            "expires": default_expiry,
        }
    return cookies


def _write_cookies(settings: Settings, cookies: dict[str, dict]) -> None:
    """按 Netscape 格式原子写入 Cookie 文件，权限 600。"""
    path = cookie_path(settings)
    path.parent.mkdir(parents=True, exist_ok=True)
    lines = ["# Netscape HTTP Cookie File", "# Generated by nas-media-down"]
    for name, info in sorted(cookies.items()):
        domain = str(info["domain"])
        include_sub = "TRUE" if domain.startswith(".") else "FALSE"
        secure = "TRUE" if info["secure"] else "FALSE"
        lines.append(
            "\t".join(
                [
                    domain,
                    include_sub,
                    str(info["path"]),
                    secure,
                    str(info["expires"]),
                    name,
                    str(info["value"]),
                ]
            )
        )
    tmp = path.with_name(path.name + ".tmp")
    try:
        tmp.write_text("\n".join(lines) + "\n", encoding="utf-8")
        os.chmod(tmp, 0o600)
        tmp.replace(path)
        os.chmod(path, 0o600)
    except OSError as exc:
        raise BilibiliError(f"无法保存登录 Cookie：{exc}") from exc


def _read_cookie_entries(path: Path) -> list[tuple[str, str, int]]:
    """读取 Netscape Cookie 文件的 (name, value, expiry)。"""
    try:
        content = path.read_text(encoding="utf-8")
    except OSError:
        return []
    entries: list[tuple[str, str, int]] = []
    for line in content.splitlines():
        if not line or line.startswith("#"):
            continue
        parts = line.split("\t")
        if len(parts) < 7:
            continue
        try:
            expiry = int(parts[4])
        except ValueError:
            expiry = 0
        entries.append((parts[5], parts[6], expiry))
    return entries


# ------------------------------------------------------- playlist enrichment


def _parse_duration(value: Any, *, ms: bool = False) -> float | None:
    """解析 B 站接口返回的时长（秒、毫秒或 MM:SS / HH:MM:SS 字符串）。"""
    if isinstance(value, bool) or value is None:
        return None
    if isinstance(value, (int, float)):
        seconds = float(value) / 1000.0 if ms else float(value)
        return seconds if seconds > 0 else None
    if isinstance(value, str) and ":" in value:
        parts = value.strip().split(":")
        try:
            total = 0.0
            for part in parts:
                total = total * 60.0 + float(part)
            return total if total > 0 else None
        except ValueError:
            return None
    return None


def _probe_json(
    url: str,
    params: dict[str, Any] | None,
    cookies: dict[str, str],
) -> dict | None:
    """用于探测补全的轻量请求；异常统一降级为 None，不影响主探测流程。"""
    try:
        response = requests.get(
            url,
            params=params,
            headers=HEADERS,
            cookies=cookies,
            timeout=PROBE_API_TIMEOUT,
        )
        response.raise_for_status()
        payload = response.json()
    except (requests.RequestException, ValueError) as exc:
        logger.debug("B 站列表元数据补全请求失败 %s: %s", url, exc)
        return None
    return payload if isinstance(payload, dict) else None


def _extract_bvid(raw: dict) -> str | None:
    for candidate in (raw.get("id"), raw.get("url"), raw.get("webpage_url")):
        if not isinstance(candidate, str):
            continue
        match = _BVID_PATTERN.search(candidate)
        if match:
            return match.group(1)
    return None


def _extract_epid(raw: dict) -> str | None:
    raw_id = raw.get("id")
    if isinstance(raw_id, int) or (isinstance(raw_id, str) and raw_id.isdigit()):
        return str(raw_id)
    for candidate in (raw.get("url"), raw.get("webpage_url")):
        if not isinstance(candidate, str):
            continue
        match = _EPID_PATTERN.search(candidate)
        if match:
            return match.group(1)
    return None


def _is_bilibili_playlist(info: dict, raw_entries: list[dict], source_url: str) -> bool:
    if source_url and is_bilibili_url(source_url):
        return True
    webpage_url = info.get("webpage_url")
    if isinstance(webpage_url, str) and is_bilibili_url(webpage_url):
        return True
    extractor = str(info.get("extractor_key") or info.get("extractor") or "").lower()
    if extractor.startswith("bilibili"):
        return True
    for raw in raw_entries[:3]:
        ie_key = str(raw.get("ie_key") or "").lower()
        entry_url = str(raw.get("url") or "")
        if ie_key.startswith("bilibili") or (entry_url and is_bilibili_url(entry_url)):
            return True
    return False


def _anthology_video_key(
    info: dict, raw_entries: list[dict], source_url: str
) -> dict[str, str] | None:
    """识别分P视频（Anthology）并返回用于调用 view/pagelist 接口的 bvid 或 aid。"""
    has_part_url = any(
        "p=" in str(raw.get("url") or "") for raw in raw_entries[:5]
    )
    extractor = str(info.get("extractor_key") or "")
    if not has_part_url and extractor != "BiliBili":
        return None

    for candidate in (
        info.get("id"),
        *(raw.get("url") for raw in raw_entries[:3]),
        info.get("webpage_url"),
        source_url,
    ):
        if not isinstance(candidate, str):
            continue
        match = _BVID_PATTERN.search(candidate)
        if match:
            return {"bvid": match.group(1)}
        av_match = _AVID_PATTERN.search(candidate)
        if av_match:
            return {"aid": av_match.group(1)}
    return None


def _enrich_anthology(
    video_key: dict[str, str],
    raw_entries: list[dict],
    cookies: dict[str, str],
) -> None:
    """通过 view（降级 pagelist）接口补全多 P 视频每集标题、时长与封面。"""
    cover: str | None = None
    resolved_bvid = video_key.get("bvid")
    pages: list[dict] = []

    view_payload = _probe_json(VIEW_URL, video_key, cookies)
    if view_payload and view_payload.get("code") == 0:
        data = view_payload.get("data")
        if isinstance(data, dict):
            cover = https_url(data.get("pic"))
            if isinstance(data.get("bvid"), str) and data["bvid"]:
                resolved_bvid = data["bvid"]
            if isinstance(data.get("pages"), list):
                pages = [item for item in data["pages"] if isinstance(item, dict)]

    if not pages:
        pagelist_payload = _probe_json(
            PAGELIST_URL, {**video_key, "jsonp": "jsonp"}, cookies
        )
        if pagelist_payload and pagelist_payload.get("code") == 0:
            raw_pages = pagelist_payload.get("data")
            if isinstance(raw_pages, list):
                pages = [item for item in raw_pages if isinstance(item, dict)]

    if not pages:
        return

    by_page: dict[int, dict] = {}
    for item in pages:
        try:
            page_no = int(item["page"])
        except (KeyError, TypeError, ValueError):
            continue
        by_page[page_no] = item

    video_prefix = resolved_bvid or video_key.get("aid") or "video"
    for fallback_idx, raw in enumerate(raw_entries, start=1):
        page_no: int | None = None
        raw_url = str(raw.get("url") or "")
        if raw_url:
            p_values = parse_qs(urlparse(raw_url).query).get("p")
            if p_values:
                try:
                    page_no = int(p_values[-1])
                except (TypeError, ValueError):
                    page_no = None
        if page_no is None:
            try:
                page_no = int(raw["playlist_index"])
            except (KeyError, TypeError, ValueError):
                page_no = fallback_idx

        page_info = by_page.get(page_no)
        if not page_info:
            continue

        part_title = str(page_info.get("part") or "").strip()
        if not raw.get("title"):
            raw["title"] = part_title or f"P{page_no}"
        if not raw.get("id"):
            raw["id"] = f"{video_prefix}_p{page_no}"
        if raw.get("duration") is None:
            duration = _parse_duration(page_info.get("duration"))
            if duration is not None:
                raw["duration"] = duration
        if not raw.get("thumbnail"):
            thumb = https_url(page_info.get("first_frame")) or cover
            if thumb:
                raw["thumbnail"] = thumb


def _apply_bvid_meta(raw_entries: list[dict], meta_by_bvid: dict[str, dict]) -> None:
    if not meta_by_bvid:
        return
    for raw in raw_entries:
        bvid = _extract_bvid(raw)
        if not bvid:
            continue
        meta = meta_by_bvid.get(bvid)
        if not meta:
            continue
        if not raw.get("id"):
            raw["id"] = bvid
        if not raw.get("title") and meta.get("title"):
            raw["title"] = meta["title"]
        if raw.get("duration") is None and meta.get("duration") is not None:
            raw["duration"] = meta["duration"]
        if not raw.get("thumbnail") and meta.get("thumbnail"):
            raw["thumbnail"] = meta["thumbnail"]


def _record_archive_item(
    meta: dict[str, dict],
    item: dict,
    *,
    bvid_keys: tuple[str, ...] = ("bvid", "bv_id"),
) -> None:
    bvid = next(
        (
            str(item[key]).strip()
            for key in bvid_keys
            if isinstance(item.get(key), str) and item[key].strip()
        ),
        None,
    )
    if not bvid:
        return
    title = str(item.get("title") or "").strip()
    meta[bvid] = {
        "title": title or None,
        "duration": _parse_duration(item.get("duration") or item.get("length")),
        "thumbnail": https_url(item.get("pic") or item.get("cover")),
    }


def _fetch_collection_meta(
    mid: str, sid: str, wanted: set[str], cookies: dict[str, str]
) -> dict[str, dict]:
    meta: dict[str, dict] = {}
    max_pages = min(MAX_ENRICH_PAGES, max(1, math.ceil(len(wanted) / 100) + 1))
    for page_num in range(1, max_pages + 1):
        payload = _probe_json(
            SEASONS_ARCHIVES_URL,
            {"mid": mid, "season_id": sid, "page_num": page_num, "page_size": 100},
            cookies,
        )
        if not payload or payload.get("code") != 0:
            break
        data = payload.get("data")
        archives = data.get("archives") if isinstance(data, dict) else None
        if not isinstance(archives, list) or not archives:
            break
        for item in archives:
            if isinstance(item, dict):
                _record_archive_item(meta, item)
        if wanted <= meta.keys() or len(archives) < 100:
            break
    return meta


def _fetch_series_meta(
    mid: str, sid: str, wanted: set[str], cookies: dict[str, str]
) -> dict[str, dict]:
    meta: dict[str, dict] = {}
    max_pages = min(MAX_ENRICH_PAGES, max(1, math.ceil(len(wanted) / 100) + 1))
    for page_num in range(1, max_pages + 1):
        payload = _probe_json(
            SERIES_ARCHIVES_URL,
            {"mid": mid, "series_id": sid, "pn": page_num, "ps": 100},
            cookies,
        )
        if not payload or payload.get("code") != 0:
            break
        data = payload.get("data")
        archives = data.get("archives") if isinstance(data, dict) else None
        if not isinstance(archives, list) or not archives:
            break
        for item in archives:
            if isinstance(item, dict):
                _record_archive_item(meta, item)
        if wanted <= meta.keys() or len(archives) < 100:
            break
    return meta


def _fetch_medialist_meta(
    list_type: str, biz_id: str, wanted: set[str], cookies: dict[str, str]
) -> dict[str, dict]:
    meta: dict[str, dict] = {}
    page_size = 100
    oid: Any = None
    for _ in range(MAX_ENRICH_PAGES):
        params: dict[str, Any] = {
            "type": list_type,
            "biz_id": biz_id,
            "ps": page_size,
            "with_current": "false",
        }
        if oid is not None:
            params["oid"] = oid
        payload = _probe_json(MEDIALIST_URL, params, cookies)
        if (
            (not payload or payload.get("code") != 0)
            and page_size > 20
            and oid is None
        ):
            page_size = 20
            params["ps"] = page_size
            payload = _probe_json(MEDIALIST_URL, params, cookies)
        if not payload or payload.get("code") != 0:
            break
        data = payload.get("data")
        media_list = data.get("media_list") if isinstance(data, dict) else None
        if not isinstance(media_list, list) or not media_list:
            break
        for item in media_list:
            if isinstance(item, dict):
                _record_archive_item(meta, item)
        oid = media_list[-1].get("id") if isinstance(media_list[-1], dict) else None
        if wanted <= meta.keys() or not data.get("has_more") or oid is None:
            break
    return meta


def _fetch_favlist_meta(
    fid: str, wanted: set[str], cookies: dict[str, str]
) -> dict[str, dict]:
    meta: dict[str, dict] = {}
    max_pages = min(MAX_ENRICH_PAGES, max(1, math.ceil(len(wanted) / 20) + 1))
    for page_num in range(1, max_pages + 1):
        payload = _probe_json(
            FAV_LIST_URL,
            {"media_id": fid, "pn": page_num, "ps": 20},
            cookies,
        )
        if not payload or payload.get("code") != 0:
            break
        data = payload.get("data")
        medias = data.get("medias") if isinstance(data, dict) else None
        if not isinstance(medias, list) or not medias:
            break
        for item in medias:
            if isinstance(item, dict):
                _record_archive_item(meta, item)
        if wanted <= meta.keys() or not data.get("has_more"):
            break
    return meta


def _fetch_watchlater_meta(cookies: dict[str, str]) -> dict[str, dict]:
    meta: dict[str, dict] = {}
    payload = _probe_json(WATCHLATER_URL, {"jsonp": "jsonp"}, cookies)
    if not payload or payload.get("code") != 0:
        return meta
    data = payload.get("data")
    items = data.get("list") if isinstance(data, dict) else None
    if isinstance(items, list):
        for item in items:
            if isinstance(item, dict):
                _record_archive_item(meta, item)
    return meta


def _enrich_bangumi(
    info: dict, raw_entries: list[dict], cookies: dict[str, str]
) -> None:
    params: dict[str, Any] | None = None
    extractor = str(info.get("extractor_key") or "")
    playlist_id = str(info.get("id") or "").strip()
    if extractor == "BiliBiliBangumiSeason" and playlist_id.isdigit():
        params = {"season_id": playlist_id}
    else:
        first_ep = next(
            (ep for ep in (_extract_epid(raw) for raw in raw_entries) if ep),
            None,
        )
        if first_ep:
            params = {"ep_id": first_ep}
    if not params:
        return

    payload = _probe_json(PGC_SEASON_URL, params, cookies)
    if not payload or payload.get("code") != 0:
        return
    result = payload.get("result")
    if not isinstance(result, dict):
        return

    all_episodes: list[dict] = []
    if isinstance(result.get("episodes"), list):
        all_episodes.extend(
            ep for ep in result["episodes"] if isinstance(ep, dict)
        )
    if isinstance(result.get("section"), list):
        for section in result["section"]:
            if isinstance(section, dict) and isinstance(section.get("episodes"), list):
                all_episodes.extend(
                    ep for ep in section["episodes"] if isinstance(ep, dict)
                )

    by_ep: dict[str, dict] = {}
    for ep in all_episodes:
        ep_id = ep.get("ep_id") or ep.get("id")
        if ep_id is None:
            continue
        show_title = str(ep.get("show_title") or "").strip()
        if not show_title:
            short = str(ep.get("title") or "").strip()
            long_t = str(ep.get("long_title") or "").strip()
            show_title = f"{short} {long_t}".strip()
        by_ep[str(ep_id)] = {
            "title": show_title or None,
            "duration": _parse_duration(ep.get("duration"), ms=True),
            "thumbnail": https_url(ep.get("cover")),
        }

    for raw in raw_entries:
        ep_key = _extract_epid(raw)
        if not ep_key or ep_key not in by_ep:
            continue
        meta = by_ep[ep_key]
        if not raw.get("title") and meta["title"]:
            raw["title"] = meta["title"]
        if raw.get("duration") is None and meta["duration"] is not None:
            raw["duration"] = meta["duration"]
        if not raw.get("thumbnail") and meta["thumbnail"]:
            raw["thumbnail"] = meta["thumbnail"]


def enrich_playlist_entries(
    info: dict,
    raw_entries: list[dict],
    settings: Settings,
    *,
    source_url: str = "",
) -> None:
    """补全 yt-dlp 在 extract_flat 模式下缺失的 B 站列表条目名称、时长与封面。"""
    if not raw_entries or all(raw.get("title") for raw in raw_entries):
        return
    if not _is_bilibili_playlist(info, raw_entries, source_url):
        return

    cookies = cookie_values(settings)
    anthology_key = _anthology_video_key(info, raw_entries, source_url)
    if anthology_key:
        _enrich_anthology(anthology_key, raw_entries, cookies)
        return

    extractor = str(info.get("extractor_key") or "")
    if extractor in ("BiliBiliBangumiSeason", "BiliBiliBangumiMedia"):
        _enrich_bangumi(info, raw_entries, cookies)
        return

    wanted = {bvid for raw in raw_entries if (bvid := _extract_bvid(raw))}
    if not wanted:
        return

    playlist_id = str(info.get("id") or "").strip()
    meta_by_bvid: dict[str, dict] = {}
    if extractor == "BilibiliCollectionList" and "_" in playlist_id:
        mid, sid = playlist_id.split("_", 1)
        meta_by_bvid = _fetch_collection_meta(mid, sid, wanted, cookies)
    elif extractor == "BilibiliSeriesList" and "_" in playlist_id:
        mid, sid = playlist_id.split("_", 1)
        meta_by_bvid = _fetch_series_meta(mid, sid, wanted, cookies)
    elif extractor == "BilibiliPlaylist" and "_" in playlist_id:
        list_type, biz_id = playlist_id.split("_", 1)
        meta_by_bvid = _fetch_medialist_meta(list_type, biz_id, wanted, cookies)
    elif extractor == "BilibiliFavoritesList" and playlist_id:
        meta_by_bvid = _fetch_favlist_meta(playlist_id, wanted, cookies)
    elif extractor == "BilibiliWatchlater":
        meta_by_bvid = _fetch_watchlater_meta(cookies)

    _apply_bvid_meta(raw_entries, meta_by_bvid)
