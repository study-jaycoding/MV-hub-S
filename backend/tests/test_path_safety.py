"""경로 표기만 다른 Windows 경로의 포함 검사와 실제 IO 경로 보존."""

from __future__ import annotations

import os
from pathlib import Path, PurePosixPath, PureWindowsPath
from unittest import mock

import pytest

from app.services import path_safety


@pytest.mark.skipif(os.name != "nt", reason="Windows resolve 경로 표기 회귀")
@pytest.mark.parametrize("extended_base", [False, True])
@pytest.mark.parametrize("extended_candidate", [False, True])
@pytest.mark.parametrize("unc", [False, True])
def test_safe_join_accepts_mixed_resolved_prefix_and_preserves_io_path(
    extended_base: bool, extended_candidate: bool, unc: bool,
):
    plain = r"\\server\share\프로젝트" if unc else r"C:\프로젝트"
    extended = "\\\\?\\UNC\\" + plain[2:] if unc else "\\\\?\\" + plain
    base = Path(extended if extended_base else plain)
    candidate = Path(extended if extended_candidate else plain) / "out" / "final_00.mp4"
    with mock.patch.object(Path, "resolve", side_effect=[base, candidate]) as resolve:
        result = path_safety.safe_join(Path(plain), "out/final_00.mp4")
    assert result is candidate
    assert resolve.call_count == 2


@pytest.mark.parametrize(
    ("normal", "extended"),
    [
        (r"C:\Project\file.mp4", r"\\?\C:\Project\file.mp4"),
        (r"c:\project\FILE.MP4", r"\\?\C:\Project\file.mp4"),
        ("C:\\", "\\\\?\\C:\\"),
        (r"\\server\share\file.mp4", r"\\?\UNC\server\share\file.mp4"),
        (r"\\SERVER\SHARE\File.MP4", r"\\?\unc\server\share\file.mp4"),
        (r"\\server\share", r"\\?\UNC\server\share"),
        (r"C:\Project\trailing. ", r"\\?\C:\Project\trailing. "),
    ],
)
def test_comparison_key_only_unifies_known_windows_prefixes(normal: str, extended: str):
    normal_key = path_safety.path_comparison_key(PureWindowsPath(normal))
    extended_key = path_safety.path_comparison_key(PureWindowsPath(extended))
    assert normal_key == extended_key
    assert hash(normal_key) == hash(extended_key)


@pytest.mark.parametrize(
    "raw",
    [
        r"\\?\GLOBALROOT\Device\HarddiskVolume1\file.mp4",
        r"\\.\C:\Project\file.mp4",
        r"\\?\Volume{example}\file.mp4",
        r"\\?\C:relative.mp4",
        r"\\?\UNC\server",
    ],
)
def test_comparison_key_does_not_rewrite_unknown_namespaces(raw: str):
    path = PureWindowsPath(raw)
    assert path_safety.path_comparison_key(path) is path


def test_comparison_key_preserves_posix_case_and_backslashes():
    path = PurePosixPath(r"/media/Project/\\?\C:\file.mp4")
    assert path_safety.path_comparison_key(path) is path
    assert path_safety.path_comparison_key(PurePosixPath("/media/Project")) != (
        path_safety.path_comparison_key(PurePosixPath("/media/project"))
    )


@pytest.mark.skipif(os.name != "nt", reason="Windows resolve 경로 표기 회귀")
@pytest.mark.parametrize(
    ("base_raw", "candidate_raw"),
    [
        (r"C:\base", r"\\?\C:\base-other\file.mp4"),
        (r"\\?\C:\base", r"C:\outside\file.mp4"),
        (r"C:\base", r"\\?\D:\base\file.mp4"),
        (r"\\server\share\base", r"\\?\UNC\server\other\base\file.mp4"),
        (r"\\server\share\base", r"\\?\UNC\other\share\base\file.mp4"),
        (r"C:\base", r"\\?\GLOBALROOT\Device\HarddiskVolume1\base\file.mp4"),
    ],
)
def test_safe_join_rejects_outside_even_with_extended_prefix(base_raw, candidate_raw):
    with mock.patch.object(
        Path, "resolve", side_effect=[Path(base_raw), Path(candidate_raw)],
    ):
        assert path_safety.safe_join(Path(base_raw), "file.mp4") is None


@pytest.mark.skipif(os.name != "nt", reason="Windows 불완전 resolve 방어 계약")
@pytest.mark.parametrize("extended", [False, True])
@pytest.mark.parametrize("on_base", [False, True])
def test_safe_join_rejects_unresolved_parent_components(extended, on_base):
    # 현재 bundled 3.14의 실제 resolve는 이 '..'를 제거한다. 해석 결과에 남는
    # 경우에도 relative_to의 문자 컴포넌트 비교를 안전 판정으로 오인하지 않는다.
    prefix = "\\\\?\\" if extended else ""
    if on_base:
        base = Path(prefix + r"C:\base\missing\..")
        candidate = base / "file.mp4"
    else:
        base = Path(r"C:\base")
        candidate = Path(prefix + r"C:\base\missing\..\..\outside.mp4")
    with mock.patch.object(Path, "resolve", side_effect=[base, candidate]):
        assert path_safety.safe_join(base, candidate) is None


@pytest.mark.skipif(os.name != "nt", reason="Windows 실제 extended traversal 검사")
@pytest.mark.parametrize(
    "tail", [r"..\..\outside.mp4", r"missing\..\..\outside.mp4", r"..\outside.mp4"],
)
def test_safe_join_rejects_extended_parent_traversal_after_actual_resolve(tmp_path, tail):
    base = tmp_path / "base"
    base.mkdir()
    candidate = Path("\\\\?\\" + str(base) + "\\" + tail)
    assert path_safety.safe_join(base, candidate) is None


@pytest.mark.parametrize("existing", [False, True])
def test_safe_join_accepts_fully_resolved_parent_component_inside_base(tmp_path, existing):
    (tmp_path / "inside").mkdir()
    expected = tmp_path / "file.mp4"
    if existing:
        expected.write_bytes(b"existing-content")
    result = path_safety.safe_join(tmp_path, Path("inside") / ".." / "file.mp4")
    assert result == expected.resolve()
    if existing:
        assert result.read_bytes() == b"existing-content"


@pytest.mark.parametrize("failure", [OSError("unavailable"), ValueError("bad path")])
@pytest.mark.parametrize("on_candidate", [False, True])
def test_safe_join_resolve_failure_is_denied(tmp_path, failure, on_candidate):
    outcomes = [tmp_path, failure] if on_candidate else [failure]
    with mock.patch.object(Path, "resolve", side_effect=outcomes):
        assert path_safety.safe_join(tmp_path, "file.mp4") is None


def test_safe_join_rejects_parent_traversal_and_absolute_escape(tmp_path):
    base = tmp_path / "base"
    base.mkdir()
    outside = tmp_path / "outside.mp4"
    outside.write_bytes(b"outside")
    assert path_safety.safe_join(base, "../outside.mp4") is None
    assert path_safety.safe_join(base, outside) is None
    assert outside.read_bytes() == b"outside"


def test_safe_join_accepts_absolute_path_inside_base(tmp_path):
    candidate = tmp_path / "out" / "file.mp4"
    assert path_safety.safe_join(tmp_path, candidate) == candidate.resolve()


def test_safe_join_resolves_symlink_and_rejects_escape(tmp_path):
    base = tmp_path / "base"
    outside = tmp_path / "outside"
    base.mkdir()
    outside.mkdir()
    link = base / "link"
    try:
        link.symlink_to(outside, target_is_directory=True)
    except OSError as exc:
        if os.name == "nt" and getattr(exc, "winerror", None) == 1314:
            pytest.skip("Windows symbolic-link creation privilege is unavailable")
        raise
    assert path_safety.safe_join(base, "link/file.mp4") is None
    # 기준 자체가 링크이면 실체 경로 안의 정상 대상은 허용한다.
    assert path_safety.safe_join(link, "file.mp4") == outside.resolve() / "file.mp4"


@pytest.mark.skipif(os.name != "nt", reason="Windows junction 경로 검사")
def test_safe_join_resolves_junction_and_rejects_escape(tmp_path):
    import _winapi

    base = tmp_path / "base"
    outside = tmp_path / "outside"
    base.mkdir()
    outside.mkdir()
    link = base / "junction"
    _winapi.CreateJunction(str(outside), str(link))
    assert path_safety.safe_join(base, "junction/file.mp4") is None
    assert path_safety.safe_join(link, "file.mp4") == outside.resolve() / "file.mp4"


@pytest.mark.skipif(os.name != "nt", reason="Windows 긴 경로 IO 검사")
def test_safe_join_preserves_long_extended_io_path(tmp_path):
    base = tmp_path.resolve()
    extended_base = Path("\\\\?\\" + str(base))
    rel = Path(*(["긴경로" * 8] * 12)) / "원본.mp4"
    candidate = extended_base / rel
    candidate.parent.mkdir(parents=True)
    candidate.write_bytes(b"long-path-content")
    result = path_safety.safe_join(extended_base, rel)
    assert result is not None
    assert str(result).startswith("\\\\?\\")
    assert len(str(result)) > 260
    assert result.read_bytes() == b"long-path-content"


def test_request_join_context_resolves_root_once_and_matches_uncached_join(tmp_path, monkeypatch):
    base = tmp_path / "base"
    base.mkdir()
    relatives = [f"out/{index}.mp4" for index in range(100)]
    expected = [path_safety.safe_join(base, relative) for relative in relatives]
    original = Path.resolve
    calls = []

    def resolve(path, *args, **kwargs):
        calls.append(path)
        return original(path, *args, **kwargs)

    monkeypatch.setattr(Path, "resolve", resolve)
    context = path_safety.SafeJoinContext(base)
    assert [path_safety.safe_join(base, relative, context=context) for relative in relatives] == expected
    assert calls.count(base) == 1
    assert len(calls) == 101  # One root proof plus every candidate's real link resolution.


@pytest.mark.parametrize("relative", ["inside/../file.mp4", "../outside.mp4", "../../outside.mp4"])
def test_request_join_context_retains_parent_traversal_decisions(tmp_path, relative):
    base = tmp_path / "base"
    (base / "inside").mkdir(parents=True)
    assert path_safety.safe_join(base, relative, context=path_safety.SafeJoinContext(base)) == (
        path_safety.safe_join(base, relative)
    )


def test_request_join_context_rejects_another_configured_root_before_io(tmp_path):
    base, other = tmp_path / "base", tmp_path / "other"
    context = path_safety.SafeJoinContext(base)
    assert path_safety.safe_join(base, "one.mp4", context=context) == base / "one.mp4"
    with mock.patch.object(Path, "resolve", side_effect=AssertionError("wrong root proof reached IO")):
        assert path_safety.safe_join(other, "one.mp4", context=context) is None
    assert path_safety.safe_join(other, "one.mp4", context=path_safety.SafeJoinContext(other)) == other / "one.mp4"


@pytest.mark.parametrize("failure", [OSError("unavailable"), ValueError("bad root")])
def test_request_join_context_keeps_failed_root_denied_without_repeated_io(tmp_path, failure):
    context = path_safety.SafeJoinContext(tmp_path)
    with mock.patch.object(Path, "resolve", side_effect=failure) as resolve:
        assert path_safety.safe_join(tmp_path, "one.mp4", context=context) is None
        assert path_safety.safe_join(tmp_path, "two.mp4", context=context) is None
    assert resolve.call_count == 1


@pytest.mark.parametrize("failure", [OSError("unavailable"), ValueError("bad candidate")])
def test_request_join_context_candidate_failure_does_not_poison_valid_root(tmp_path, failure):
    context = path_safety.SafeJoinContext(tmp_path)
    candidate = tmp_path / "two.mp4"
    with mock.patch.object(Path, "resolve", side_effect=[tmp_path, failure, candidate]) as resolve:
        assert path_safety.safe_join(tmp_path, "one.mp4", context=context) is None
        assert path_safety.safe_join(tmp_path, "two.mp4", context=context) is candidate
    assert resolve.call_count == 3


@pytest.mark.skipif(os.name != "nt", reason="Windows incomplete resolution proof")
@pytest.mark.parametrize("on_root", [False, True])
def test_request_join_context_rejects_unresolved_parent_components(on_root):
    source = Path(r"C:\base")
    root = Path(r"C:\base\missing\..") if on_root else source
    candidate = source / r"missing\..\..\outside.mp4"
    context = path_safety.SafeJoinContext(source)
    with mock.patch.object(Path, "resolve", side_effect=[root, candidate]):
        assert path_safety.safe_join(source, "file.mp4", context=context) is None


@pytest.mark.skipif(os.name != "nt", reason="Windows UNC/extended root proof")
@pytest.mark.parametrize("unc", [False, True])
@pytest.mark.parametrize("extended_root", [False, True])
def test_request_join_context_preserves_unc_prefix_decisions_and_io_path(unc, extended_root):
    plain = r"\\server\share\base" if unc else r"C:\base"
    extended = "\\\\?\\UNC\\" + plain[2:] if unc else "\\\\?\\" + plain
    base = Path(plain)
    root = Path(extended if extended_root else plain)
    inside = Path(plain) / "one.mp4"
    second = Path(extended) / "two.mp4"
    outside = Path(r"\\server\other\one.mp4" if unc else r"C:\outside\one.mp4")
    context = path_safety.SafeJoinContext(base)
    with mock.patch.object(Path, "resolve", side_effect=[root, inside, second, outside]) as resolve:
        assert path_safety.safe_join(base, "one.mp4", context=context) is inside
        assert path_safety.safe_join(base, "two.mp4", context=context) is second
        assert path_safety.safe_join(base, "escape/one.mp4", context=context) is None
    assert resolve.call_count == 4


@pytest.mark.parametrize("junction", [False, True])
def test_request_join_context_resolves_changed_candidate_links_each_time(tmp_path, junction):
    if junction and os.name != "nt":
        pytest.skip("Windows junction proof")
    base, inside, outside = tmp_path / "base", tmp_path / "base" / "inside", tmp_path / "outside"
    inside.mkdir(parents=True)
    outside.mkdir()
    link = base / "link"

    def point_at(target):
        if junction:
            import _winapi
            _winapi.CreateJunction(str(target), str(link))
        else:
            try:
                link.symlink_to(target, target_is_directory=True)
            except OSError as exc:
                if os.name == "nt" and getattr(exc, "winerror", None) == 1314:
                    pytest.skip("Windows symbolic-link creation privilege is unavailable")
                raise

    point_at(inside)
    context = path_safety.SafeJoinContext(base)
    assert path_safety.safe_join(base, "link/file.mp4", context=context) == path_safety.safe_join(base, "link/file.mp4")
    if junction:
        link.rmdir()
    else:
        link.unlink()
    point_at(outside)
    assert path_safety.safe_join(base, "link/file.mp4", context=context) is None
    assert path_safety.safe_join(base, "link/file.mp4") is None


@pytest.mark.parametrize("kind", ["missing", "missing-parent", "file-as-parent"])
def test_absence_probe_uses_one_stat_without_resolve(tmp_path, kind):
    relative = "missing.png" if kind == "missing" else "parent/child.png"
    if kind == "file-as-parent":
        (tmp_path / "parent").write_bytes(b'not-a-directory')
    seen = []
    def stat(path):
        seen.append(path)
        return path.stat()
    with mock.patch.object(Path, "resolve", side_effect=AssertionError("missing candidate resolved")):
        assert path_safety.probe_relative_absence(tmp_path, relative, stat_file=stat)
    assert seen == [tmp_path / relative]


@pytest.mark.parametrize("kind", ["regular", "zero", "directory"])
def test_absence_probe_never_shortcuts_existing_or_nonregular_candidates(tmp_path, kind):
    target = tmp_path / "target.png"
    if kind == "directory":
        target.mkdir()
    else:
        target.write_bytes(b'fixture' if kind == "regular" else b'')
    assert not path_safety.probe_relative_absence(tmp_path, "target.png")


@pytest.mark.parametrize("error", [PermissionError("denied"), OSError("unknown IO"), ValueError("bad path")])
def test_absence_probe_other_errors_require_the_original_guard(tmp_path, error):
    stat = mock.Mock(side_effect=error)
    assert not path_safety.probe_relative_absence(tmp_path, "candidate.png", stat_file=stat)
    stat.assert_called_once_with(tmp_path / "candidate.png")


@pytest.mark.parametrize("relative", [
    "", ".", "..", "../escape.png", "nested/../escape.png", "nested\\..\\escape.png",
    "/absolute.png", "\\absolute.png", r"C:\absolute.png", "C:relative.png",
    r"\\server\share\file.png", r"\\?\C:\file.png", r"\\.\NUL",
    "image.png:stream", "folder:stream/image.png", "file\x00.png", "file?.png", "folder/../NUL.png",
])
def test_absence_probe_excludes_nonclean_paths_before_stat(tmp_path, relative):
    stat = mock.Mock(side_effect=AssertionError("unsafe syntax reached raw stat"))
    assert not path_safety.probe_relative_absence(tmp_path, relative, stat_file=stat)
    stat.assert_not_called()


@pytest.mark.parametrize("device", ["CON", "NUL", "AUX", "PRN", *[f"COM{i}" for i in range(1, 10)],
    *[f"LPT{i}" for i in range(1, 10)], "COM¹", "LPT²", "CONIN$", "CONOUT$", "CLOCK$"])
@pytest.mark.parametrize("tail", ["", ".png", ".", " ", " .png", ".png. "])
def test_absence_probe_excludes_windows_devices_and_spelling_variants(tmp_path, device, tail):
    stat = mock.Mock(side_effect=AssertionError("device reached raw stat"))
    assert not path_safety.probe_relative_absence(tmp_path, f"nested/{device.lower()}{tail}", stat_file=stat)
    stat.assert_not_called()


@pytest.mark.parametrize("relative", ["console.png", "NULish.png", "COM10.png", "LPT10.png", "nested/file.png"])
def test_absence_probe_allows_regular_relative_names(tmp_path, relative):
    stat = mock.Mock(side_effect=FileNotFoundError("missing"))
    assert path_safety.probe_relative_absence(tmp_path, relative, stat_file=stat)
    stat.assert_called_once_with(tmp_path / relative)


def test_absence_probe_context_rejects_another_root_without_stat(tmp_path):
    stat = mock.Mock(side_effect=AssertionError("different root was probed"))
    context = path_safety.SafeJoinContext(tmp_path / "first")
    assert not path_safety.probe_relative_absence(tmp_path / "second", "file.png", context=context, stat_file=stat)
    stat.assert_not_called()


@pytest.mark.skipif(os.name != "nt", reason="Windows configured-root junction")
def test_absence_probe_uses_the_same_pinned_root_as_its_later_join(tmp_path):
    import _winapi
    first, second = tmp_path / "first", tmp_path / "second"
    first.mkdir()
    second.mkdir()
    (first / "kept.png").write_bytes(b'existing')
    root = tmp_path / "root"
    _winapi.CreateJunction(str(first), str(root))
    context = path_safety.SafeJoinContext(root)
    assert path_safety.safe_join(root, "kept.png", context=context) == first / "kept.png"
    root.rmdir()
    _winapi.CreateJunction(str(second), str(root))
    assert not path_safety.probe_relative_absence(root, "kept.png", context=context)
    assert path_safety.probe_relative_absence(root, "kept.png")
    assert path_safety.safe_join(root, "kept.png", context=context) == first / "kept.png"


def _fake_windll(wnet_code: int, unc: str = "", drive_type: int = 3):
    calls = []

    def fake_wnet(drive, buffer, _size):
        calls.append(drive)
        buffer.value = unc
        return wnet_code

    fake = mock.Mock()
    fake.mpr.WNetGetConnectionW.side_effect = fake_wnet
    fake.kernel32.GetDriveTypeW.return_value = drive_type
    return fake, calls


def test_unc_for_drive_maps_network_drives_and_asks_windows_only_for_drive_letters():
    fake, calls = _fake_windll(0, r"\\nas\share")
    with mock.patch.object(path_safety.os, "name", "nt"), mock.patch.object(path_safety.ctypes, "windll", fake, create=True):
        assert path_safety.unc_for_drive(r"Z:\PROJECT\@davinci") == r"\\nas\share\PROJECT\@davinci"
        assert path_safety.unc_for_drive(r"\\nas\share\x") == r"\\nas\share\x"
        assert path_safety.unc_for_drive("relative/x") == "relative/x"
    assert calls == ["Z:"]


@pytest.mark.parametrize(("drive_type", "expected"), [(3, r"C:\Users"), (2, r"C:\Users"), (1, None), (0, None), (4, None)])
def test_unc_for_drive_keeps_local_drives_and_says_unknown_otherwise(drive_type, expected):
    # 2250(ERROR_NOT_CONNECTED)은 로컬 드라이브와 연결 안 된 빈 글자가 똑같이 돌려준다(2026-09-22 실측) — 종류로 가른다.
    fake, _ = _fake_windll(2250, drive_type=drive_type)
    with mock.patch.object(path_safety.os, "name", "nt"), mock.patch.object(path_safety.ctypes, "windll", fake, create=True):
        assert path_safety.unc_for_drive(r"C:\Users") == expected


@pytest.mark.skipif(os.name != "nt", reason="Windows 확장 접두")
@pytest.mark.parametrize("plain", ["Z:" + chr(92) + "PROJECT" + chr(92) + "a.png",
                                   chr(92) * 2 + "192.168.1.203" + chr(92) + "millionvolt" + chr(92) + "PROJECT" + chr(92) + "a.png"])
def test_extended_path_round_trips_to_the_plain_form(plain: str):
    """긴 경로용 확장 접두(2026-10-01) — 비교·표시용 보통 형태로 그대로 돌아오고, 두 번 붙이지 않고, 상대경로는 그대로."""
    extended = path_safety.extended_path(Path(plain))
    assert str(extended).startswith(chr(92) * 2 + "?" + chr(92))
    assert str(path_safety.path_comparison_key(extended)) == plain
    assert path_safety.extended_path(extended) == extended
    assert path_safety.extended_path(Path("rel") / "x.png") == Path("rel") / "x.png"
