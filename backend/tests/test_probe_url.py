"""分享文本链接提取与 B 站播放列表探测补全测试。"""

from __future__ import annotations

import json
from pathlib import Path

import pytest
import requests

from app import bilibili, probe
from app.config import Settings
from app.probe import probe_url, validate_url


def make_settings(tmp_path: Path) -> Settings:
    return Settings(
        access_password="test",
        download_dir=tmp_path / "downloads",
        data_dir=tmp_path / "data",
        max_concurrent=2,
        max_playlist_items=100,
        merge_format="mp4/mkv",
        cookies_file=None,
        cookie_secure=False,
        port=8080,
    )


def fake_json_response(payload: dict) -> requests.Response:
    response = requests.Response()
    response.status_code = 200
    response._content = json.dumps(payload).encode("utf-8")
    return response


class FakeYoutubeDL:
    """用预设 info 替代真实 yt-dlp 网络请求。"""

    info_payload: dict | None = None

    def __init__(self, opts: dict) -> None:
        self.opts = opts

    def __enter__(self) -> FakeYoutubeDL:
        return self

    def __exit__(self, *args: object) -> None:
        return None

    def extract_info(self, url: str, download: bool = False) -> dict | None:  # noqa: ARG002
        return self.info_payload


@pytest.mark.parametrize(
    ("text", "expected"),
    [
        (
            "【新能源车买得起修不起？汽修厂：有些品牌也不敢修-哔哩哔哩】 https://b23.tv/ojgNeqq",
            "https://b23.tv/ojgNeqq",
        ),
        (
            "看这个 https://www.bilibili.com/video/BV1xx411c7mD，很有意思",
            "https://www.bilibili.com/video/BV1xx411c7mD",
        ),
        (
            "【标题】https://b23.tv/abc】",
            "https://b23.tv/abc",
        ),
        (
            "https://example.com/watch?v=1&list=2",
            "https://example.com/watch?v=1&list=2",
        ),
        (
            "第一个 https://a.example/x 第二个 https://b.example/y",
            "https://a.example/x",
        ),
        (
            "  https://example.com/movie.mkv  ",
            "https://example.com/movie.mkv",
        ),
    ],
)
def test_extracts_first_url(text: str, expected: str) -> None:
    assert validate_url(text) == expected


@pytest.mark.parametrize(
    "text",
    [
        "",
        "没有链接的分享文本",
        "ftp://example.com/file",
        "javascript:alert(1)",
    ],
)
def test_rejects_text_without_http_url(text: str) -> None:
    with pytest.raises(ValueError):
        validate_url(text)


def test_probe_bilibili_anthology_enriches_part_titles(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    settings = make_settings(tmp_path)
    FakeYoutubeDL.info_payload = {
        "_type": "playlist",
        "id": "BV1Rm421N7Jy",
        "title": "【2026年新版】Go语言教程_Golang入门实战全套视频教程",
        "extractor_key": "BiliBili",
        "playlist_count": 3,
        "entries": [
            {
                "_type": "url",
                "url": "https://www.bilibili.com/video/BV1Rm421N7Jy?p=1",
                "ie_key": "BiliBili",
            },
            {
                "_type": "url",
                "url": "https://www.bilibili.com/video/BV1Rm421N7Jy?p=2",
                "ie_key": "BiliBili",
            },
            {
                "_type": "url",
                "url": "https://www.bilibili.com/video/BV1Rm421N7Jy?p=3",
                "ie_key": "BiliBili",
            },
        ],
    }
    monkeypatch.setattr(probe.yt_dlp, "YoutubeDL", FakeYoutubeDL)

    def fake_get(url: str, **kwargs: object) -> requests.Response:
        assert url == bilibili.VIEW_URL
        assert kwargs.get("params") == {"bvid": "BV1Rm421N7Jy"}
        return fake_json_response(
            {
                "code": 0,
                "data": {
                    "bvid": "BV1Rm421N7Jy",
                    "pic": "http://i0.hdslb.com/bfs/archive/main_cover.jpg",
                    "pages": [
                        {
                            "page": 1,
                            "part": "01_Go语言课程介绍",
                            "duration": 310,
                            "first_frame": "http://i0.hdslb.com/bfs/storyff/p1.jpg",
                        },
                        {
                            "page": 2,
                            "part": "02_开发环境安装",
                            "duration": 485,
                        },
                        {
                            "page": 3,
                            "part": "",
                            "duration": 120,
                        },
                    ],
                },
            }
        )

    monkeypatch.setattr(bilibili.requests, "get", fake_get)

    result = probe_url(
        "https://www.bilibili.com/video/BV1Rm421N7Jy/?spm_id_from=333.337.search-card.all.click&vd_source=9eb8ea1c98818eabfde11582a7018e37",
        settings,
    )

    assert result["kind"] == "playlist"
    playlist = result["playlist"]
    assert playlist["title"] == "【2026年新版】Go语言教程_Golang入门实战全套视频教程"
    assert playlist["count"] == 3
    assert playlist["entries"] == [
        {
            "index": 1,
            "id": "BV1Rm421N7Jy_p1",
            "title": "01_Go语言课程介绍",
            "duration": 310.0,
            "thumbnail": "https://i0.hdslb.com/bfs/storyff/p1.jpg",
        },
        {
            "index": 2,
            "id": "BV1Rm421N7Jy_p2",
            "title": "02_开发环境安装",
            "duration": 485.0,
            "thumbnail": "https://i0.hdslb.com/bfs/archive/main_cover.jpg",
        },
        {
            "index": 3,
            "id": "BV1Rm421N7Jy_p3",
            "title": "P3",
            "duration": 120.0,
            "thumbnail": "https://i0.hdslb.com/bfs/archive/main_cover.jpg",
        },
    ]


def test_probe_bilibili_anthology_falls_back_to_pagelist(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    settings = make_settings(tmp_path)
    FakeYoutubeDL.info_payload = {
        "_type": "playlist",
        "id": "BV1Rm421N7Jy",
        "title": "分P测试",
        "extractor_key": "BiliBili",
        "entries": [
            {
                "_type": "url",
                "url": "https://www.bilibili.com/video/BV1Rm421N7Jy?p=1",
                "ie_key": "BiliBili",
            }
        ],
    }
    monkeypatch.setattr(probe.yt_dlp, "YoutubeDL", FakeYoutubeDL)

    def fake_get(url: str, **kwargs: object) -> requests.Response:  # noqa: ARG001
        if url == bilibili.VIEW_URL:
            return fake_json_response({"code": -400, "message": "error"})
        if url == bilibili.PAGELIST_URL:
            return fake_json_response(
                {"code": 0, "data": [{"page": 1, "part": "第一讲", "duration": 95}]}
            )
        raise AssertionError(f"unexpected url: {url}")

    monkeypatch.setattr(bilibili.requests, "get", fake_get)

    result = probe_url("https://b23.tv/abc123", settings)
    assert result["playlist"]["entries"][0]["title"] == "第一讲"
    assert result["playlist"]["entries"][0]["duration"] == 95.0


def test_probe_bilibili_collection_and_medialist_enrichment(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    settings = make_settings(tmp_path)
    FakeYoutubeDL.info_payload = {
        "_type": "playlist",
        "id": "2142762_3662502",
        "title": "合集·测试",
        "extractor_key": "BilibiliCollectionList",
        "entries": [
            {
                "_type": "url",
                "id": "BV1aaaa11111",
                "url": "https://www.bilibili.com/video/BV1aaaa11111",
                "ie_key": "BiliBili",
            },
            {
                "_type": "url",
                "id": "BV1bbbb22222",
                "url": "https://www.bilibili.com/video/BV1bbbb22222",
                "ie_key": "BiliBili",
            },
        ],
    }
    monkeypatch.setattr(probe.yt_dlp, "YoutubeDL", FakeYoutubeDL)
    monkeypatch.setattr(
        bilibili.requests,
        "get",
        lambda url, **kw: fake_json_response(
            {
                "code": 0,
                "data": {
                    "archives": [
                        {
                            "bvid": "BV1aaaa11111",
                            "title": "合集第一期",
                            "duration": 600,
                            "pic": "http://i1.hdslb.com/a.jpg",
                        },
                        {
                            "bvid": "BV1bbbb22222",
                            "title": "合集第二期",
                            "duration": 720,
                            "pic": "http://i1.hdslb.com/b.jpg",
                        },
                    ]
                },
            }
        ),
    )

    result = probe_url(
        "https://space.bilibili.com/2142762/lists/3662502?type=season", settings
    )
    titles = [entry["title"] for entry in result["playlist"]["entries"]]
    assert titles == ["合集第一期", "合集第二期"]
    assert result["playlist"]["entries"][0]["thumbnail"] == "https://i1.hdslb.com/a.jpg"


def test_probe_bilibili_enrichment_failure_gracefully_degrades(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    settings = make_settings(tmp_path)
    FakeYoutubeDL.info_payload = {
        "_type": "playlist",
        "id": "BV1Rm421N7Jy",
        "title": "网络异常降级",
        "extractor_key": "BiliBili",
        "entries": [
            {
                "_type": "url",
                "url": "https://www.bilibili.com/video/BV1Rm421N7Jy?p=1",
                "ie_key": "BiliBili",
            }
        ],
    }
    monkeypatch.setattr(probe.yt_dlp, "YoutubeDL", FakeYoutubeDL)

    def fail_get(*args: object, **kwargs: object) -> requests.Response:
        raise requests.ConnectionError("network down")

    monkeypatch.setattr(bilibili.requests, "get", fail_get)

    result = probe_url("https://www.bilibili.com/video/BV1Rm421N7Jy/", settings)
    assert result["playlist"]["entries"][0]["title"] == "第 1 个视频"


def test_http_context_and_impersonate_retry(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    settings = make_settings(tmp_path)
    seen_opts: list[dict] = []

    class RetryingYoutubeDL:
        def __init__(self, opts: dict) -> None:
            self.opts = opts
            seen_opts.append(opts)

        def __enter__(self) -> RetryingYoutubeDL:
            return self

        def __exit__(self, *args: object) -> None:
            return None

        def extract_info(self, url: str, download: bool = False) -> dict:  # noqa: ARG002
            if len(seen_opts) == 1:
                raise probe.yt_dlp.utils.DownloadError(
                    'ERROR: [generic] Got HTTP Error 403 caused by Cloudflare anti-bot challenge; try again with --extractor-args "generic:impersonate"'
                )
            return {"id": "ready2", "title": "Ready or Not 2"}

    monkeypatch.setattr(probe.yt_dlp, "YoutubeDL", RetryingYoutubeDL)
    monkeypatch.setattr(probe, "impersonate_available", lambda: True)

    result = probe_url(
        "https://v2.ddys.app/v2/movie/Ready.or.Not.2.mp4",
        settings,
        referer="https://ddys.app/ready-or-not-2/",
        user_agent="Mozilla/5.0 TestChrome/131.0",
    )

    assert result["kind"] == "video"
    assert result["video"]["title"] == "Ready or Not 2"
    assert len(seen_opts) == 2
    assert seen_opts[0]["http_headers"] == {
        "Referer": "https://ddys.app/ready-or-not-2/",
        "User-Agent": "Mozilla/5.0 TestChrome/131.0",
    }
    assert "impersonate" not in seen_opts[0]
    assert seen_opts[1]["http_headers"] == {"Referer": "https://ddys.app/ready-or-not-2/"}
    assert seen_opts[1]["extractor_args"]["generic"]["impersonate"] == ["chrome"]
    assert str(seen_opts[1]["impersonate"]) == "chrome"


def test_cookiefile_for_falls_back_to_referer(tmp_path: Path) -> None:
    from app import cookies, db

    settings = make_settings(tmp_path)
    settings.data_dir.mkdir(parents=True, exist_ok=True)
    db.init_db(settings.data_dir / "nas-media-down.db")

    saved = cookies.create_site_cookie(
        settings,
        name="ddys",
        domains=["ddys.app"],
        content=".ddys.app\tTRUE\t/\tTRUE\t1999999999\tvis\tok\n",
    )
    expected = cookies.cookie_file_path(settings, saved["id"])
    assert (
        bilibili.cookiefile_for(
            "https://cdn.other-host.example/movie.mp4",
            settings,
            referer="https://ddys.app/movie/1/",
        )
        == expected
    )


def test_needs_impersonate_retry_covers_ssl_eof_and_403() -> None:
    assert probe.needs_impersonate_retry(
        RuntimeError(
            "Unable to download webpage: [SSL: UNEXPECTED_EOF_WHILE_READING] EOF occurred in violation of protocol"
        )
    )
    assert probe.needs_impersonate_retry(RuntimeError("HTTP Error 403: Forbidden"))
    assert not probe.needs_impersonate_retry(RuntimeError("HTTP Error 404: Not Found"))
