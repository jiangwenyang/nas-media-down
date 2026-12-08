"""播放列表索引压缩与目录名清洗测试。"""

from __future__ import annotations

from pathlib import Path

import pytest

from app.config import Settings
from app.downloader import (
    ItemState,
    JobManager,
    JobRuntime,
    _is_direct_or_generic_stream,
    build_items_spec,
    sanitize_filename,
)


@pytest.mark.parametrize(
    ("indices", "expected"),
    [
        ([1], "1"),
        ([1, 2, 3], "1-3"),
        ([1, 3, 4, 5], "1,3-5"),
        ([5, 3, 1], "1,3,5"),
        ([2, 2, 3], "2-3"),
        ([1, 2, 4, 6, 7, 9], "1-2,4,6-7,9"),
    ],
)
def test_build_items_spec(indices: list[int], expected: str) -> None:
    assert build_items_spec(indices) == expected


def test_build_items_spec_requires_items() -> None:
    with pytest.raises(ValueError):
        build_items_spec([])


def test_sanitize_filename_replaces_invalid_chars() -> None:
    assert sanitize_filename('a/b:c*d?e"f<g>h|i') == "a_b_c_d_e_f_g_h_i"


def test_sanitize_filename_strips_and_falls_back() -> None:
    assert sanitize_filename("  ...  ") == "未命名"
    assert sanitize_filename("") == "未命名"


def test_sanitize_filename_truncates_utf8_bytes() -> None:
    name = "中文" * 40
    result = sanitize_filename(name, max_bytes=12)
    assert len(result.encode("utf-8")) <= 12
    assert result == "中文中文"


def test_direct_stream_uses_custom_outtmpl_and_avoids_collisions(tmp_path: Path) -> None:
    settings = Settings(
        access_password="test",
        download_dir=tmp_path / "downloads",
        data_dir=tmp_path / "data",
        max_concurrent=1,
        max_playlist_items=100,
        merge_format="mp4/mkv",
        cookies_file=None,
        cookie_secure=False,
        port=8080,
    )
    settings.download_dir.mkdir(parents=True, exist_ok=True)
    manager = JobManager(settings)
    try:
        signed_url = (
            "https://lf9-csp-sign.bytetos.com/tos-cn-v-5f73e7/o8o0b8ftHQ0lWeSEIYfA0AGiLfeA7JBEgSd3WW"
            "?x-expires=1796702727&x-signature=abc&name=bgm.mp4"
        )
        assert _is_direct_or_generic_stream(
            signed_url, "https://www.4kcz.com/v_play/test.html"
        )
        assert not _is_direct_or_generic_stream(
            "https://www.youtube.com/watch?v=abc", "https://www.youtube.com/"
        )

        runtime = JobRuntime(
            id="12345678abcdef",
            url=signed_url,
            kind="video",
            title="流浪地球2 100% 4K",
            target_dir=settings.download_dir,
            items={1: ItemState(idx=1, title="流浪地球2 100% 4K")},
            referer="https://www.4kcz.com/v_play/test.html",
        )
        opts = manager._build_item_opts(runtime, 1)
        assert opts["outtmpl"]["default"] == "流浪地球2 100%% 4K.%(ext)s"

        # 目标目录已存在同名文件时追加短任务 ID 避免跳过覆盖
        (settings.download_dir / "流浪地球2 100% 4K.mp4").write_bytes(b"old")
        opts_collision = manager._build_item_opts(runtime, 1)
        assert opts_collision["outtmpl"]["default"] == "流浪地球2 100%% 4K [12345678].%(ext)s"
    finally:
        manager.shutdown()
