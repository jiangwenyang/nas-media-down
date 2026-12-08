"""登录鉴权与 Bearer 令牌测试。"""

from __future__ import annotations

from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi import HTTPException, Response
from starlette.requests import Request

from app import auth, db
from app.config import Settings
from app.models import LoginBody


def _make_request(
    db_path: Path,
    *,
    password: str = "secret",
    headers: dict[str, str] | None = None,
    cookies: dict[str, str] | None = None,
    limiter: auth.LoginRateLimiter | None = None,
) -> Request:
    raw_headers: list[tuple[bytes, bytes]] = []
    for k, v in (headers or {}).items():
        raw_headers.append((k.lower().encode("latin-1"), v.encode("latin-1")))
    if cookies:
        cookie_str = "; ".join(f"{k}={v}" for k, v in cookies.items())
        raw_headers.append((b"cookie", cookie_str.encode("latin-1")))

    settings = Settings(
        access_password=password,
        download_dir=db_path.parent / "downloads",
        data_dir=db_path.parent,
        max_concurrent=2,
        max_playlist_items=100,
        merge_format="mp4/mkv",
        cookies_file=None,
        cookie_secure=False,
        port=8080,
    )
    app_stub = SimpleNamespace(
        state=SimpleNamespace(
            settings=settings,
            db_path=db_path,
            login_limiter=limiter or auth.LoginRateLimiter(),
        )
    )
    scope = {
        "type": "http",
        "method": "POST",
        "path": "/api/auth/login",
        "headers": raw_headers,
        "client": ("127.0.0.1", 12345),
        "app": app_stub,
    }
    return Request(scope)


def test_login_default_omits_token_and_sets_cookie(tmp_path: Path) -> None:
    db_path = tmp_path / "test.db"
    db.init_db(db_path)

    req = _make_request(db_path, password="secret")
    res = Response()
    payload = auth.login(LoginBody(password="secret"), req, res)

    assert payload == {"ok": True}
    assert "token" not in payload
    assert "nmd_session=" in res.headers.get("set-cookie", "")


def test_login_with_include_token_supports_bearer_auth_and_logout(tmp_path: Path) -> None:
    db_path = tmp_path / "test.db"
    db.init_db(db_path)

    login_req = _make_request(db_path, password="secret")
    login_res = Response()
    payload = auth.login(LoginBody(password="secret", include_token=True), login_req, login_res)

    assert payload["ok"] is True
    token = payload["token"]
    assert isinstance(token, str) and len(token) >= 32

    authed_req = _make_request(db_path, headers={"Authorization": f"Bearer {token}"})
    assert auth.me(authed_req) == {"authenticated": True}
    auth.require_auth(authed_req)

    # Logout via Bearer token revokes the session
    logout_res = Response()
    assert auth.logout(authed_req, logout_res) == {"ok": True}
    assert auth.me(authed_req) == {"authenticated": False}
    with pytest.raises(HTTPException) as exc_info:
        auth.require_auth(authed_req)
    assert exc_info.value.status_code == 401


def test_bearer_header_takes_precedence_and_invalid_fails(tmp_path: Path) -> None:
    db_path = tmp_path / "test.db"
    db.init_db(db_path)

    bad_req = _make_request(db_path, headers={"Authorization": "Bearer invalid-token"})
    assert auth.me(bad_req) == {"authenticated": False}
    with pytest.raises(HTTPException) as exc_info:
        auth.require_auth(bad_req)
    assert exc_info.value.status_code == 401
