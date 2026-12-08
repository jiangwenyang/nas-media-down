"""自定义站点 Cookie 解析、域名路由与 API 路由测试。"""

from __future__ import annotations

import json
import stat
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi import HTTPException, Response
from yt_dlp.cookies import YoutubeDLCookieJar

from app import bilibili, cookies, db, main
from app.config import Settings
from app.models import SiteCookieCreateBody, SiteCookieUpdateBody


def make_settings(tmp_path: Path, cookies_file: Path | None = None) -> Settings:
    settings = Settings(
        access_password="test-password",
        download_dir=tmp_path / "downloads",
        data_dir=tmp_path / "data",
        max_concurrent=2,
        max_playlist_items=100,
        merge_format="mp4/mkv",
        cookies_file=cookies_file,
        cookie_secure=False,
        port=8080,
    )
    settings.data_dir.mkdir(parents=True, exist_ok=True)
    db.init_db(settings.data_dir / "nas-media-down.db")
    return settings


def test_normalize_domains() -> None:
    assert cookies.normalize_domains(
        [
            "https://www.YouTube.com/watch?v=1",
            "*.youtu.be",
            ".x.com",
            "twitter.com, x.com",
            "*",
        ]
    ) == ["www.youtube.com", "youtu.be", "x.com", "twitter.com", "*"]

    with pytest.raises(cookies.CookieConfigError):
        cookies.normalize_domains(["not-a-domain"])


def test_parse_and_save_netscape_with_httponly(tmp_path: Path) -> None:
    settings = make_settings(tmp_path)
    raw = (
        "# Netscape HTTP Cookie File\n"
        ".youtube.com\tTRUE\t/\tTRUE\t1999999999\tSID\tabc123\n"
        "#HttpOnly_.youtube.com\tTRUE\t/\tTRUE\t1999999999.5\tHSID\tsec456\n"
        "www.youtube.com\tFALSE\t/\tTRUE\t0\tPREF\ttz=UTC\n"
    )
    created = cookies.create_site_cookie(
        settings,
        name="YouTube",
        domains=[],
        content=raw,
    )

    assert created["name"] == "YouTube"
    assert created["format"] == "netscape"
    assert created["domains"] == ["youtube.com"]
    assert created["cookie_count"] == 3
    assert created["expires_at"] == 1999999999
    assert created["enabled"] is True

    path = cookies.cookie_file_path(settings, created["id"])
    assert path.exists()
    assert stat.S_IMODE(path.stat().st_mode) == 0o600

    jar = YoutubeDLCookieJar()
    jar.load(str(path), ignore_discard=True, ignore_expires=True)
    loaded = {c.name: c.value for c in jar}
    assert loaded == {"SID": "abc123", "HSID": "sec456", "PREF": "tz=UTC"}


def test_parse_json_export(tmp_path: Path) -> None:
    settings = make_settings(tmp_path)
    payload = json.dumps(
        [
            {
                "name": "auth_token",
                "value": "tok_1",
                "domain": ".x.com",
                "path": "/",
                "secure": True,
                "httpOnly": True,
                "expirationDate": 1988888888.9,
            },
            {
                "name": "ct0",
                "value": "csrf_2",
                "domain": ".twitter.com",
                "path": "/",
                "secure": True,
            },
        ]
    )

    created = cookies.create_site_cookie(
        settings,
        name="X",
        domains=[],
        content=payload,
    )

    assert created["format"] == "json"
    assert created["domains"] == ["x.com", "twitter.com"]
    assert created["cookie_count"] == 2
    assert created["expires_at"] == 1988888888

    path = cookies.cookie_file_path(settings, created["id"])
    jar = YoutubeDLCookieJar()
    jar.load(str(path), ignore_discard=True, ignore_expires=True)
    assert {(c.domain, c.name, c.value) for c in jar} == {
        (".x.com", "auth_token", "tok_1"),
        (".twitter.com", "ct0", "csrf_2"),
    }


def test_parse_header_string_and_regenerate_on_domain_update(tmp_path: Path) -> None:
    settings = make_settings(tmp_path)

    with pytest.raises(cookies.CookieConfigError):
        cookies.create_site_cookie(
            settings,
            name="NoDomain",
            domains=[],
            content="session=abc; token=xyz",
        )

    with pytest.raises(cookies.CookieConfigError):
        cookies.create_site_cookie(
            settings,
            name="WildcardHeader",
            domains=["*"],
            content="session=abc",
        )

    created = cookies.create_site_cookie(
        settings,
        name="4kcz",
        domains=["4kcz.com"],
        content="Cookie: cf_clearance=abc123; sid=hello=world",
    )
    assert created["format"] == "header"
    assert created["cookie_count"] == 2
    assert created["expires_at"] is None

    updated = cookies.update_site_cookie(
        settings,
        created["id"],
        domains=["4kcz.com", "cdn.4kcz.com"],
    )
    assert updated is not None
    assert updated["domains"] == ["4kcz.com", "cdn.4kcz.com"]

    path = cookies.cookie_file_path(settings, created["id"])
    jar = YoutubeDLCookieJar()
    jar.load(str(path), ignore_discard=True, ignore_expires=True)
    assert {(c.domain, c.name, c.value) for c in jar} == {
        (".4kcz.com", "cf_clearance", "abc123"),
        (".4kcz.com", "sid", "hello=world"),
        (".cdn.4kcz.com", "cf_clearance", "abc123"),
        (".cdn.4kcz.com", "sid", "hello=world"),
    }


def test_cookiefile_for_routing_and_priority(tmp_path: Path) -> None:
    global_cookie = tmp_path / "global.txt"
    global_cookie.write_text("# global\n", encoding="utf-8")
    settings = make_settings(tmp_path, cookies_file=global_cookie)

    yt = cookies.create_site_cookie(
        settings,
        name="YouTube",
        domains=["youtube.com", "youtu.be"],
        content=".youtube.com\tTRUE\t/\tTRUE\t0\tSID\tyt\n",
    )
    yt_music = cookies.create_site_cookie(
        settings,
        name="YT Music",
        domains=["music.youtube.com"],
        content=".music.youtube.com\tTRUE\t/\tTRUE\t0\tSID\tmusic\n",
    )
    wildcard = cookies.create_site_cookie(
        settings,
        name="Fallback",
        domains=["*"],
        content=".example.org\tTRUE\t/\tTRUE\t0\tA\t1\n",
    )
    bili_custom = cookies.create_site_cookie(
        settings,
        name="B站自定义",
        domains=["bilibili.com"],
        content=".bilibili.com\tTRUE\t/\tTRUE\t0\tSESSDATA\tcustom\n",
    )

    yt_path = cookies.cookie_file_path(settings, yt["id"])
    music_path = cookies.cookie_file_path(settings, yt_music["id"])
    wildcard_path = cookies.cookie_file_path(settings, wildcard["id"])
    bili_custom_path = cookies.cookie_file_path(settings, bili_custom["id"])

    assert bilibili.cookiefile_for("https://www.youtube.com/watch?v=1", settings) == yt_path
    assert bilibili.cookiefile_for("https://youtu.be/abc", settings) == yt_path
    assert bilibili.cookiefile_for("https://music.youtube.com/watch?v=1", settings) == music_path
    # 未匹配具体域名时使用 * 兜底（优先级高于全局 COOKIES_FILE）
    assert bilibili.cookiefile_for("https://notyoutube.com/v", settings) == wildcard_path

    # B 站未扫码登录时，自定义 bilibili.com 配置生效
    assert bilibili.cookiefile_for("https://www.bilibili.com/video/BV1", settings) == bili_custom_path

    # B 站扫码登录后，扫码登录 Cookie 优先于自定义配置
    managed_bili = bilibili.cookie_path(settings)
    managed_bili.write_text("# managed\n", encoding="utf-8")
    assert bilibili.cookiefile_for("https://www.bilibili.com/video/BV1", settings) == managed_bili

    # 停用自定义与兜底后，回退到全局 COOKIES_FILE
    cookies.update_site_cookie(settings, yt["id"], enabled=False)
    cookies.update_site_cookie(settings, wildcard["id"], enabled=False)
    assert bilibili.cookiefile_for("https://www.youtube.com/watch?v=1", settings) == global_cookie

    # 删除后文件一并清理
    assert cookies.delete_site_cookie(settings, yt["id"]) is True
    assert not yt_path.exists()
    assert cookies.delete_site_cookie(settings, yt["id"]) is False


def test_cookies_api_handlers(tmp_path: Path) -> None:
    settings = make_settings(tmp_path)
    req = SimpleNamespace(app=SimpleNamespace(state=SimpleNamespace(settings=settings)))

    # 确认路由已挂载在受认证保护的 /api 路由器下
    route_paths = {getattr(route, "path", None) for route in main.api.routes}
    assert "/api/cookies" in route_paths
    assert "/api/cookies/{cookie_id}" in route_paths

    assert main.list_site_cookies(req) == {"cookies": [], "global_cookies_file": False}

    created = main.create_site_cookie(
        SiteCookieCreateBody(
            name="YouTube",
            domains=["youtube.com", "youtu.be"],
            content=".youtube.com\tTRUE\t/\tTRUE\t1999999999\tSID\tsuper-secret-token\n",
        ),
        req,
    )
    assert created["name"] == "YouTube"
    assert created["domains"] == ["youtube.com", "youtu.be"]
    assert created["cookie_count"] == 1
    assert "super-secret-token" not in json.dumps(created)

    listed = main.list_site_cookies(req)
    assert len(listed["cookies"]) == 1
    assert "super-secret-token" not in json.dumps(listed)

    detail_res = Response()
    detail = main.get_site_cookie(created["id"], req, detail_res)
    assert detail["id"] == created["id"]
    assert "super-secret-token" in detail["content"]
    assert detail["entries"] == [
        {
            "domain": ".youtube.com",
            "path": "/",
            "name": "SID",
            "value": "super-secret-token",
            "secure": True,
            "http_only": False,
            "expires": 1999999999,
        }
    ]
    assert detail_res.headers.get("cache-control") == "private, no-store"

    with pytest.raises(HTTPException) as bad_get_exc:
        main.get_site_cookie("bad-id", req, Response())
    assert bad_get_exc.value.status_code == 400

    with pytest.raises(HTTPException) as missing_get_exc:
        main.get_site_cookie("0" * 32, req, Response())
    assert missing_get_exc.value.status_code == 404

    updated = main.update_site_cookie(
        created["id"],
        SiteCookieUpdateBody(name="YouTube 主账号", enabled=False),
        req,
    )
    assert updated["name"] == "YouTube 主账号"
    assert updated["enabled"] is False

    with pytest.raises(HTTPException) as bad_id_exc:
        main.update_site_cookie("bad-id", SiteCookieUpdateBody(enabled=True), req)
    assert bad_id_exc.value.status_code == 400

    with pytest.raises(HTTPException) as missing_exc:
        main.update_site_cookie("0" * 32, SiteCookieUpdateBody(enabled=True), req)
    assert missing_exc.value.status_code == 404

    res = main.delete_site_cookie(created["id"], req)
    assert res.status_code == 204
    assert main.list_site_cookies(req)["cookies"] == []
