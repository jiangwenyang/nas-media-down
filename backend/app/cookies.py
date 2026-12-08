"""自定义站点 Cookie 管理：多格式解析、按域名路由与 Netscape 文件持久化。"""

from __future__ import annotations

import json
import logging
import os
import re
import sqlite3
import uuid
from dataclasses import dataclass
from pathlib import Path
from typing import Any
from urllib.parse import urlparse

from . import db
from .config import Settings

logger = logging.getLogger(__name__)

COOKIES_SUBDIR = "cookies"
MAX_DOMAINS_PER_CONFIG = 20
MAX_COOKIE_ENTRIES = 5000

_DOMAIN_PATTERN = re.compile(
    r"^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?"
    r"(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$"
)
_COOKIE_NAME_PATTERN = re.compile(r"^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$")
_COOKIE_ID_PATTERN = re.compile(r"^[0-9a-f]{32}$")
_HTTPONLY_PREFIX = "#HttpOnly_"


class CookieConfigError(Exception):
    """自定义 Cookie 配置校验或读写失败，消息可直接展示给用户。"""


@dataclass(frozen=True)
class CookieEntry:
    """单条 Netscape Cookie 记录。"""

    domain: str
    include_subdomains: bool
    path: str
    secure: bool
    expires: int
    name: str
    value: str
    http_only: bool = False

    def to_netscape_line(self) -> str:
        domain = f"{_HTTPONLY_PREFIX}{self.domain}" if self.http_only else self.domain
        flag = "TRUE" if self.include_subdomains else "FALSE"
        secure = "TRUE" if self.secure else "FALSE"
        return "\t".join(
            [
                domain,
                flag,
                self.path or "/",
                secure,
                str(max(0, self.expires)),
                self.name,
                self.value,
            ]
        )


@dataclass(frozen=True)
class ParsedCookies:
    """解析后的 Cookie 集合及元数据。"""

    source_format: str  # "netscape" | "json" | "header"
    entries: list[CookieEntry]
    detected_domains: list[str]
    expires_at: int | None


def cookies_dir(settings: Settings) -> Path:
    """自定义站点 Cookie 文件保存目录（DATA_DIR/cookies）。"""
    return settings.data_dir / COOKIES_SUBDIR


def cookie_file_path(settings: Settings, cookie_id: str) -> Path:
    """单份站点 Cookie 对应的 Netscape 文件路径。"""
    if not _COOKIE_ID_PATTERN.fullmatch(cookie_id):
        raise CookieConfigError("无效的 Cookie 配置 ID")
    return cookies_dir(settings) / f"{cookie_id}.txt"


def _db_path(settings: Settings) -> Path:
    return settings.data_dir / "nas-media-down.db"


def _clean_field(value: str) -> str:
    return value.replace("\t", "").replace("\r", "").replace("\n", "")


def normalize_domain(raw: str) -> str:
    """规范化单个域名规则：支持主域名、带协议 URL、前导点或 *. 通配。"""
    text = (raw or "").strip().lower()
    if not text:
        return ""
    if text == "*":
        return "*"
    if "://" in text:
        parsed = urlparse(text)
        text = (parsed.hostname or "").lower()
    else:
        # 去掉路径、查询串与端口
        text = text.split("/", 1)[0].split("?", 1)[0].split("#", 1)[0]
        if ":" in text:
            text = text.split(":", 1)[0]
    if text.startswith("*."):
        text = text[2:]
    text = text.strip(".")
    if not text:
        return ""
    if text == "*":
        return "*"
    if not _DOMAIN_PATTERN.fullmatch(text):
        raise CookieConfigError(f"域名格式无效：{raw.strip()!r}（示例：youtube.com）")
    return text


def normalize_domains(domains: list[str]) -> list[str]:
    """规范化并去重域名列表。"""
    result: list[str] = []
    seen: set[str] = set()
    for raw in domains:
        # 兼容前端或调用方把逗号/换行分隔字符串塞进单个元素
        for token in re.split(r"[\s,，;；]+", raw or ""):
            token = token.strip()
            if not token:
                continue
            normalized = normalize_domain(token)
            if normalized and normalized not in seen:
                seen.add(normalized)
                result.append(normalized)
    if len(result) > MAX_DOMAINS_PER_CONFIG:
        raise CookieConfigError(f"单个配置最多填写 {MAX_DOMAINS_PER_CONFIG} 个域名")
    return result


def _collapse_detected_domains(raw_domains: list[str]) -> list[str]:
    """从 Cookie 条目中提取去重域名，并用父域名合并多余子域名。"""
    cleaned: list[str] = []
    seen: set[str] = set()
    for raw in raw_domains:
        host = raw.strip().lstrip(".").lower()
        if host and _DOMAIN_PATTERN.fullmatch(host) and host not in seen:
            seen.add(host)
            cleaned.append(host)

    # 如果已存在 example.com，则不再保留 www.example.com
    domain_set = set(cleaned)
    collapsed: list[str] = []
    for host in cleaned:
        parts = host.split(".")
        covered = False
        for i in range(1, len(parts) - 1):
            parent = ".".join(parts[i:])
            if parent in domain_set:
                covered = True
                break
        if not covered:
            collapsed.append(host)
    return collapsed[:MAX_DOMAINS_PER_CONFIG]


def _parse_expiry(raw: Any) -> int:
    if raw is None or raw == "" or isinstance(raw, bool):
        return 0
    try:
        value = int(float(raw))
    except (TypeError, ValueError):
        return 0
    return max(0, value)


def _max_expiry(entries: list[CookieEntry]) -> int | None:
    expiries = [entry.expires for entry in entries if entry.expires > 0]
    return max(expiries) if expiries else None


def _try_parse_netscape(content: str) -> ParsedCookies | None:
    """尝试按 Netscape cookies.txt 格式解析；不匹配时返回 None。"""
    entries: list[CookieEntry] = []
    raw_domains: list[str] = []

    for raw_line in content.splitlines():
        line = raw_line.strip()
        if not line:
            continue
        http_only = False
        if line.startswith(_HTTPONLY_PREFIX):
            http_only = True
            line = line[len(_HTTPONLY_PREFIX) :]
        elif line.startswith("#"):
            continue

        parts = line.split("\t")
        if len(parts) < 7:
            continue

        domain_raw = _clean_field(parts[0].strip())
        if not domain_raw:
            continue
        flag = parts[1].strip().upper()
        path = _clean_field(parts[2].strip()) or "/"
        secure = parts[3].strip().upper() == "TRUE"
        expires = _parse_expiry(parts[4].strip())
        name = _clean_field(parts[5].strip())
        value = _clean_field("\t".join(parts[6:]))
        if not name:
            continue

        include_sub = flag == "TRUE" if flag in ("TRUE", "FALSE") else domain_raw.startswith(".")
        entries.append(
            CookieEntry(
                domain=domain_raw,
                include_subdomains=include_sub,
                path=path,
                secure=secure,
                expires=expires,
                name=name,
                value=value,
                http_only=http_only,
            )
        )
        raw_domains.append(domain_raw)
        if len(entries) >= MAX_COOKIE_ENTRIES:
            break

    if not entries:
        return None
    return ParsedCookies(
        source_format="netscape",
        entries=entries,
        detected_domains=_collapse_detected_domains(raw_domains),
        expires_at=_max_expiry(entries),
    )


def _try_parse_json(content: str, fallback_domains: list[str]) -> ParsedCookies | None:
    """尝试按 Cookie-Editor / EditThisCookie 导出的 JSON 格式解析。"""
    stripped = content.strip()
    if not stripped.startswith(("[", "{")):
        return None
    try:
        payload = json.loads(stripped)
    except ValueError:
        return None

    items: list[Any]
    if isinstance(payload, list):
        items = payload
    elif isinstance(payload, dict) and isinstance(payload.get("cookies"), list):
        items = payload["cookies"]
    else:
        return None

    entries: list[CookieEntry] = []
    raw_domains: list[str] = []
    explicit_domains = [d for d in fallback_domains if d != "*"]

    for item in items:
        if not isinstance(item, dict):
            continue
        name = _clean_field(str(item.get("name") or "").strip())
        if not name:
            continue
        value = _clean_field(str(item.get("value") if item.get("value") is not None else ""))
        path = _clean_field(str(item.get("path") or "/").strip()) or "/"
        secure = bool(item.get("secure", False))
        http_only = bool(item.get("httpOnly") or item.get("http_only") or False)
        expires = _parse_expiry(
            item.get("expirationDate")
            if item.get("expirationDate") is not None
            else item.get("expires")
        )

        raw_domain = _clean_field(str(item.get("domain") or "").strip())
        target_domains = [raw_domain] if raw_domain else [f".{d}" for d in explicit_domains]
        if not target_domains:
            continue

        for dom in target_domains:
            host_only = item.get("hostOnly")
            if isinstance(host_only, bool):
                include_sub = not host_only
            else:
                include_sub = dom.startswith(".")
            normalized_dom = dom if (not include_sub or dom.startswith(".")) else f".{dom}"
            entries.append(
                CookieEntry(
                    domain=normalized_dom,
                    include_subdomains=include_sub,
                    path=path,
                    secure=secure,
                    expires=expires,
                    name=name,
                    value=value,
                    http_only=http_only,
                )
            )
            raw_domains.append(normalized_dom)
            if len(entries) >= MAX_COOKIE_ENTRIES:
                break
        if len(entries) >= MAX_COOKIE_ENTRIES:
            break

    if not entries:
        raise CookieConfigError("JSON 中未解析出有效的 Cookie 条目（每项需包含 name、value 与 domain）")

    return ParsedCookies(
        source_format="json",
        entries=entries,
        detected_domains=_collapse_detected_domains(raw_domains),
        expires_at=_max_expiry(entries),
    )


def _parse_header_string(content: str, domains: list[str]) -> ParsedCookies:
    """解析浏览器请求头格式的 Cookie 字符串（key1=val1; key2=val2）。"""
    explicit_domains = [d for d in domains if d != "*"]
    if not explicit_domains:
        raise CookieConfigError(
            "使用 Cookie 请求头字符串格式时，请至少填写一个具体域名（如 youtube.com）"
        )

    cleaned = content.strip()
    if cleaned.lower().startswith("cookie:"):
        cleaned = cleaned[len("cookie:") :].strip()
    if len(cleaned) >= 2 and cleaned[0] == cleaned[-1] and cleaned[0] in ("'", '"'):
        cleaned = cleaned[1:-1].strip()

    pairs: list[tuple[str, str]] = []
    for chunk in re.split(r"[;\r\n]+", cleaned):
        item = chunk.strip()
        if not item or "=" not in item:
            continue
        name, value = item.split("=", 1)
        name = _clean_field(name.strip())
        value = _clean_field(value.strip())
        if not name or not _COOKIE_NAME_PATTERN.fullmatch(name):
            continue
        pairs.append((name, value))

    if not pairs:
        raise CookieConfigError(
            "未能解析 Cookie 内容：请粘贴 Netscape cookies.txt、JSON 或 key=value; 形式的 Cookie"
        )

    entries: list[CookieEntry] = []
    for domain in explicit_domains:
        cookie_domain = f".{domain}"
        for name, value in pairs:
            entries.append(
                CookieEntry(
                    domain=cookie_domain,
                    include_subdomains=True,
                    path="/",
                    secure=False,
                    expires=0,
                    name=name,
                    value=value,
                    http_only=False,
                )
            )
            if len(entries) >= MAX_COOKIE_ENTRIES:
                break
        if len(entries) >= MAX_COOKIE_ENTRIES:
            break

    return ParsedCookies(
        source_format="header",
        entries=entries,
        detected_domains=list(explicit_domains),
        expires_at=None,
    )


def parse_cookie_content(content: str, domains: list[str]) -> ParsedCookies:
    """自动识别 Netscape / JSON / Header 格式并解析为标准 Cookie 条目。"""
    if not content or not content.strip():
        raise CookieConfigError("Cookie 内容不能为空")

    netscape = _try_parse_netscape(content)
    if netscape is not None:
        return netscape

    parsed_json = _try_parse_json(content, domains)
    if parsed_json is not None:
        return parsed_json

    return _parse_header_string(content, domains)


def _write_netscape_file(path: Path, entries: list[CookieEntry]) -> None:
    """原子写入 Netscape 格式 Cookie 文件并设置 600 权限。"""
    path.parent.mkdir(parents=True, exist_ok=True)
    lines = ["# Netscape HTTP Cookie File", "# Generated by nas-media-down"]
    lines.extend(entry.to_netscape_line() for entry in entries)
    tmp = path.with_name(path.name + ".tmp")
    try:
        tmp.write_text("\n".join(lines) + "\n", encoding="utf-8")
        os.chmod(tmp, 0o600)
        tmp.replace(path)
        os.chmod(path, 0o600)
    except OSError as exc:
        raise CookieConfigError(f"无法保存 Cookie 文件：{exc}") from exc


def _read_header_pairs_from_file(path: Path) -> list[tuple[str, str]]:
    """从已有 header 转换的 Netscape 文件中提取去重后的 (name, value) 对。"""
    try:
        content = path.read_text(encoding="utf-8")
    except OSError:
        return []
    pairs: list[tuple[str, str]] = []
    seen: set[str] = set()
    for line in content.splitlines():
        if not line or line.startswith("#"):
            continue
        parts = line.split("\t")
        if len(parts) < 7:
            continue
        name, value = parts[5], parts[6]
        if name and name not in seen:
            seen.add(name)
            pairs.append((name, value))
    return pairs


def _row_to_payload(row: sqlite3.Row) -> dict[str, Any]:
    try:
        domains = json.loads(row["domains"])
        if not isinstance(domains, list):
            domains = []
    except (TypeError, ValueError):
        domains = []
    return {
        "id": row["id"],
        "name": row["name"],
        "domains": domains,
        "format": row["format"],
        "cookie_count": int(row["cookie_count"] or 0),
        "enabled": bool(row["enabled"]),
        "expires_at": row["expires_at"],
        "created_at": int(row["created_at"]),
        "updated_at": int(row["updated_at"]),
    }


def list_site_cookies(settings: Settings) -> list[dict[str, Any]]:
    """列出所有自定义站点 Cookie 元数据（不返回敏感 Cookie 值）。"""
    path = _db_path(settings)
    if not path.exists():
        return []
    with db.session(path) as conn:
        rows = conn.execute(
            "SELECT * FROM site_cookies ORDER BY updated_at DESC, created_at DESC"
        ).fetchall()
    return [_row_to_payload(row) for row in rows]


def get_site_cookie(settings: Settings, cookie_id: str) -> dict[str, Any] | None:
    """读取单条自定义站点 Cookie 详情，包含已保存的原文与结构化条目。"""
    target = cookie_file_path(settings, cookie_id)
    path = _db_path(settings)
    if not path.exists():
        return None
    with db.session(path) as conn:
        row = conn.execute(
            "SELECT * FROM site_cookies WHERE id = ?", (cookie_id,)
        ).fetchone()
    if row is None:
        return None

    payload = _row_to_payload(row)
    try:
        raw_content = target.read_text(encoding="utf-8") if target.is_file() else ""
    except OSError as exc:
        raise CookieConfigError(f"无法读取 Cookie 文件：{exc}") from exc

    parsed = _try_parse_netscape(raw_content) if raw_content.strip() else None
    entries = [
        {
            "domain": entry.domain,
            "path": entry.path,
            "name": entry.name,
            "value": entry.value,
            "secure": entry.secure,
            "http_only": entry.http_only,
            "expires": entry.expires or None,
        }
        for entry in (parsed.entries if parsed else [])
    ]
    payload["content"] = raw_content
    payload["entries"] = entries
    return payload


def create_site_cookie(
    settings: Settings,
    *,
    name: str,
    domains: list[str],
    content: str,
    enabled: bool = True,
) -> dict[str, Any]:
    """校验并创建一条自定义站点 Cookie 配置。"""
    clean_name = (name or "").strip()
    if not clean_name:
        raise CookieConfigError("请填写站点名称")

    normalized_domains = normalize_domains(domains)
    parsed = parse_cookie_content(content, normalized_domains)

    final_domains = normalized_domains or parsed.detected_domains
    if not final_domains:
        raise CookieConfigError("未能从 Cookie 中识别域名，请手动填写适用域名（如 youtube.com）")

    cookie_id = uuid.uuid4().hex
    target = cookie_file_path(settings, cookie_id)
    _write_netscape_file(target, parsed.entries)

    now = db.now_ts()
    # header 格式会按域名复制条目，展示时记唯一 Cookie 键数更直观
    unique_count = (
        len({entry.name for entry in parsed.entries})
        if parsed.source_format == "header"
        else len(parsed.entries)
    )

    try:
        with db.session(_db_path(settings)) as conn:
            conn.execute(
                """
                INSERT INTO site_cookies
                    (id, name, domains, format, cookie_count, enabled, expires_at, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    cookie_id,
                    clean_name,
                    json.dumps(final_domains, ensure_ascii=False),
                    parsed.source_format,
                    unique_count,
                    1 if enabled else 0,
                    parsed.expires_at,
                    now,
                    now,
                ),
            )
            row = conn.execute(
                "SELECT * FROM site_cookies WHERE id = ?", (cookie_id,)
            ).fetchone()
    except Exception:
        target.unlink(missing_ok=True)
        raise

    logger.info("已保存自定义站点 Cookie：%s（域名：%s）", clean_name, ", ".join(final_domains))
    return _row_to_payload(row)


def update_site_cookie(
    settings: Settings,
    cookie_id: str,
    *,
    name: str | None = None,
    domains: list[str] | None = None,
    content: str | None = None,
    enabled: bool | None = None,
) -> dict[str, Any] | None:
    """更新站点 Cookie 的名称、域名、启用状态或替换 Cookie 内容。"""
    target = cookie_file_path(settings, cookie_id)
    with db.session(_db_path(settings)) as conn:
        row = conn.execute(
            "SELECT * FROM site_cookies WHERE id = ?", (cookie_id,)
        ).fetchone()
    if row is None:
        return None

    existing = _row_to_payload(row)
    next_name = existing["name"] if name is None else name.strip()
    if not next_name:
        raise CookieConfigError("请填写站点名称")

    next_domains = (
        existing["domains"] if domains is None else normalize_domains(domains)
    )
    next_enabled = existing["enabled"] if enabled is None else bool(enabled)
    next_format = existing["format"]
    next_count = existing["cookie_count"]
    next_expires = existing["expires_at"]

    if content is not None and content.strip():
        parsed = parse_cookie_content(content, next_domains)
        if not next_domains:
            next_domains = parsed.detected_domains
        if not next_domains:
            raise CookieConfigError("请至少填写一个适用域名")
        _write_netscape_file(target, parsed.entries)
        next_format = parsed.source_format
        next_count = (
            len({entry.name for entry in parsed.entries})
            if parsed.source_format == "header"
            else len(parsed.entries)
        )
        next_expires = parsed.expires_at
    else:
        if not next_domains:
            raise CookieConfigError("请至少填写一个适用域名")
        if next_format == "header" and domains is not None:
            explicit_domains = [d for d in next_domains if d != "*"]
            if not explicit_domains:
                raise CookieConfigError("Cookie 请求头格式需要至少一个具体域名（不支持 * 通配）")
            pairs = _read_header_pairs_from_file(target)
            if pairs:
                regenerated = [
                    CookieEntry(
                        domain=f".{dom}",
                        include_subdomains=True,
                        path="/",
                        secure=False,
                        expires=0,
                        name=k,
                        value=v,
                    )
                    for dom in explicit_domains
                    for k, v in pairs
                ]
                _write_netscape_file(target, regenerated)

    now = db.now_ts()
    with db.session(_db_path(settings)) as conn:
        conn.execute(
            """
            UPDATE site_cookies
               SET name = ?, domains = ?, format = ?, cookie_count = ?,
                   enabled = ?, expires_at = ?, updated_at = ?
             WHERE id = ?
            """,
            (
                next_name,
                json.dumps(next_domains, ensure_ascii=False),
                next_format,
                next_count,
                1 if next_enabled else 0,
                next_expires,
                now,
                cookie_id,
            ),
        )
        updated = conn.execute(
            "SELECT * FROM site_cookies WHERE id = ?", (cookie_id,)
        ).fetchone()
    if updated is None:
        return None
    return _row_to_payload(updated)


def delete_site_cookie(settings: Settings, cookie_id: str) -> bool:
    """删除站点 Cookie 记录及磁盘文件。"""
    target = cookie_file_path(settings, cookie_id)
    with db.session(_db_path(settings)) as conn:
        cursor = conn.execute("DELETE FROM site_cookies WHERE id = ?", (cookie_id,))
        deleted = cursor.rowcount > 0
    target.unlink(missing_ok=True)
    target.with_name(target.name + ".tmp").unlink(missing_ok=True)
    if deleted:
        logger.info("已删除自定义站点 Cookie：%s", cookie_id)
    return deleted


def domain_matches(host: str, pattern: str) -> int:
    """返回匹配优先级分数；不匹配返回 -1，* 返回 0，具体域名返回域名长度。"""
    if pattern == "*":
        return 0
    if host == pattern or host.endswith(f".{pattern}"):
        return len(pattern)
    return -1


def match_cookiefile(url: str, settings: Settings) -> Path | None:
    """根据 URL 域名匹配最佳已启用的自定义站点 Cookie 文件。

    优先级：最长域名匹配优先（如 music.youtube.com > youtube.com > *），
    同长度时按最近更新时间优先。
    """
    host = (urlparse(url).hostname or "").lower().strip(".")
    if not host:
        return None

    path = _db_path(settings)
    if not path.exists():
        return None

    try:
        with db.session(path) as conn:
            rows = conn.execute(
                """
                SELECT id, domains, updated_at
                  FROM site_cookies
                 WHERE enabled = 1
                 ORDER BY updated_at DESC, created_at DESC
                """
            ).fetchall()
    except sqlite3.OperationalError:
        return None

    best_score = -1
    best_path: Path | None = None

    for row in rows:
        cookie_id = str(row["id"])
        if not _COOKIE_ID_PATTERN.fullmatch(cookie_id):
            continue
        candidate = cookies_dir(settings) / f"{cookie_id}.txt"
        if not candidate.exists() or candidate.stat().st_size == 0:
            continue
        try:
            domains = json.loads(row["domains"])
        except (TypeError, ValueError):
            continue
        if not isinstance(domains, list):
            continue

        row_best = -1
        for pattern in domains:
            if not isinstance(pattern, str):
                continue
            score = domain_matches(host, pattern.lower())
            if score > row_best:
                row_best = score

        if row_best > best_score:
            best_score = row_best
            best_path = candidate

    return best_path
