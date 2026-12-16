"""경로 안전 결합 공용 — base 아래로만 해석되게 join(traversal·symlink 이탈 차단).

라우터·서비스 여러 곳에서 `(base / rel).resolve()` 후 `relative_to(base)` 로 이탈을 막던 동일 패턴을
한 곳에 모은다. 보안 로직이므로 동작을 그대로 보존한다:
  · `resolve()` 로 symlink 까지 실제 해석해 base 밖을 가리키면 차단(문자열 prefix 검사보다 강함).
  · 절대경로 rel 이라도 최종 위치가 base 안이면 허용(기존 `(base / rel).resolve()` 동작 유지).
  · 해석 실패(ValueError/OSError)는 안전측(None)으로 — 못 여는 경로는 접근 거부.
"""

from __future__ import annotations

import ctypes
import hashlib
import os
import re
from pathlib import Path, PurePath, PureWindowsPath
from typing import Callable, Optional, Union


def asset_storage_context(raw: str, drives: str = "") -> Optional[tuple[Path, str]]:
    """Pure configured Assets root proof shared by writes and read projections."""
    value=(raw or "").strip()
    if not value:
        return None
    mapping={}
    for item in drives.split(';'):
        drive,sep,share=item.partition('=')
        if sep and re.fullmatch('[A-Za-z]:',drive.strip()) and share.strip():
            mapping[drive.strip().upper()]=share.strip().rstrip('\\/')
    match=re.match(r'^([A-Za-z]:)[\\/]?(.*)$',value)
    if match and match.group(1).upper() in mapping:
        tail=match.group(2).replace('/','\\').strip('\\')
        value=mapping[match.group(1).upper()]+('\\'+tail if tail else '')
    root=Path(value)
    if not root.is_absolute():
        return None
    # Proof is configuration identity; resolve symlinks only at actual confined file IO.
    root=Path(os.path.normpath(str(root)))
    return root,hashlib.sha256(os.path.normcase(str(root)).encode('utf-8')).hexdigest()


def unc_for_drive(path: str) -> Optional[str]:
    """연결된 네트워크 드라이브(Z: 등)로 시작하면 그 공유의 UNC 로 바꾼다. 드라이브 글자가 없거나 로컬 드라이브면 그대로.
    드라이브 글자인데 어디에 걸렸는지 이 PC 에서 알 수 없으면 None(모름) — 같은 폴더인지 판정하는 쪽이 안전측을 고른다.

    같은 NAS 를 `Z:` 와 UNC 로 달리 적으면 경로 대조가 빗나간다(Codex P1 — Resolve 라이브러리·완료 탭 미러).
    Windows 가 기억하는 드라이브 → 공유 대응표(WNetGetConnectionW)와 드라이브 종류(GetDriveTypeW)만 묻고 네트워크는
    건드리지 않는다. ★연결 안 된 빈 글자도 로컬 드라이브와 같은 2250(ERROR_NOT_CONNECTED)을 돌려준다(2026-09-22 이 PC
    실측 — C:·D: 와 Q:·Y:) → 드라이브 종류로 '있는 로컬 드라이브'일 때만 그대로 둔다.
    """
    drive, rest = os.path.splitdrive(path)
    if os.name != "nt" or len(drive) != 2 or drive[1] != ":":
        return path
    buffer = ctypes.create_unicode_buffer(1024)
    size = ctypes.c_ulong(len(buffer))
    try:
        code = ctypes.windll.mpr.WNetGetConnectionW(drive, buffer, ctypes.byref(size))
        # 0 = 연결됨, 1201 = 지금은 끊겼지만 기억된 연결 — 둘 다 대응표로는 유효하다.
        if code in (0, 1201) and buffer.value:
            return buffer.value + rest
        kind = ctypes.windll.kernel32.GetDriveTypeW(drive + "\\")
    except (AttributeError, OSError):
        return None
    # 2 이동식 · 3 고정 · 5 CD · 6 RAM 디스크 = 로컬. 0 모름 · 1 없는 글자 · 4 네트워크인데 대응표를 못 읽음 = 모름.
    return path if kind in (2, 3, 5, 6) else None


def extended_path(path: Path) -> Path:
    """Windows 에서 260자가 넘는 경로도 열리게 확장 접두(드라이브 `\\\\?\\` · UNC `\\\\?\\UNC\\`)를 붙인다.

    시스템 설정 LongPathsEnabled 가 꺼진 PC(윈도우 기본)는 긴 경로의 목록·열기가 OSError 라, NAS 의 깊은 폴더를 가진
    프로젝트를 끝까지 못 훑어 레퍼런스가 전부 '확인 못 함'이 됐다(2026-10-01 실측 — 뻘뻘뻘 1,142항목이 260자 이상).
    확장 접두는 이 설정과 무관하게 동작한다. 이미 붙었거나 상대경로거나 Windows 가 아니면 그대로.
    비교·표시·외부 프로그램(탐색기·클립보드)에는 path_comparison_key 로 되돌린 보통 형태를 쓴다.
    """
    if os.name != "nt" or not path.is_absolute():
        return path
    text = str(path)
    if text.startswith("\\\\?\\"):
        return path
    if text.startswith("\\\\"):
        return Path("\\\\?\\UNC\\" + text[2:])
    return Path("\\\\?\\" + text)


def path_comparison_key(path: PurePath) -> PurePath:
    """해석된 경로의 비교용 키. IO 경로를 바꾸거나 다시 resolve하지 않는다.

    Windows resolve가 파일 교체 중 extended 접두사를 남기는 경우도 같은 경로로
    비교한다. 일반 드라이브·UNC의 알려진 표기만 통일하며 device namespace는 보존한다.
    PureWindowsPath의 컴포넌트·대소문자 비교 규칙을 그대로 사용한다.
    """
    if not isinstance(path, PureWindowsPath):
        return path
    drive = path.drive
    if (
        path.root
        and len(drive) == 6
        and drive[:4] == "\\\\?\\"
        and drive[4] in "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz"
        and drive[5] == ":"
    ):
        return PureWindowsPath(str(path)[4:])
    if path.root and drive[:8].upper() == "\\\\?\\UNC\\":
        server_share = drive[8:].split("\\")
        if len(server_share) == 2 and all(
            part not in {"", ".", "..", "?"} for part in server_share
        ):
            return PureWindowsPath("\\\\" + str(path)[8:])
    return path


class SafeJoinContext:
    """One request's root proof; candidate links are still resolved on every join."""

    def __init__(self, base: Path):
        self._source = Path(base)
        self._attempted = False
        self._resolved: Optional[tuple[Path, PurePath]] = None

    def _root(self, base: Path) -> Optional[tuple[Path, PurePath]]:
        # A proof for another configured root is never a shortcut to that root.
        if Path(base) != self._source:
            return None
        if not self._attempted:
            self._attempted = True
            try:
                resolved = base.resolve()
                key = path_comparison_key(resolved)
                if ".." not in key.parts:
                    self._resolved = resolved, key
            except (ValueError, OSError):
                pass
        return self._resolved


def probe_relative_absence(
    base: Path, rel: Union[str, Path], *, context: Optional[SafeJoinContext] = None,
    stat_file: Optional[Callable[[Path], object]] = None,
) -> bool:
    """Only a confirmed missing clean relative path may skip full link resolution.

    False is not a path proof: present files, errors and unusual Windows syntax
    still require safe_join and a fresh stat of its final canonical target.
    """
    raw = str(rel)
    relative = PureWindowsPath(raw)
    if (not raw or not base.is_absolute() or relative.drive or relative.root
            or any(character in raw for character in ':<>"|?*')
            or any(ord(character) < 32 for character in raw)):
        return False
    for part in re.split(r"[\\/]", raw):
        # Win32 trims these spellings; never probe device names or parent aliases.
        if not part or part in {".", ".."} or part != part.rstrip(" ."):
            return False
        stem = part.split(".", 1)[0].rstrip(" ")
        if re.fullmatch(r"(?i:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³]|CONIN\$|CONOUT\$|CLOCK\$)", stem):
            return False
    try:
        if context is not None:
            root = context._root(base)
            if root is None:
                return False
            base = root[0]
        target = base / rel
        target.stat() if stat_file is None else stat_file(target)
    except (FileNotFoundError, NotADirectoryError):
        return True
    except (OSError, ValueError):
        pass
    return False


def safe_join(base: Path, rel: Union[str, Path], *, context: Optional[SafeJoinContext] = None) -> Optional[Path]:
    """base 아래로 안전하게 결합한 절대경로. 최종 해석 경로가 base 밖이면 None."""
    try:
        if context is None:
            base = base.resolve()
            base_key = path_comparison_key(base)
        else:
            root = context._root(base)
            if root is None:
                return None
            base, base_key = root
        cand = (base / rel).resolve()
        cand_key = path_comparison_key(cand)
        # resolve가 완전히 해석하지 못한 상위 이동은 비교로 추측하지 않는다.
        if ".." in base_key.parts or ".." in cand_key.parts:
            return None
        cand_key.relative_to(base_key)
    except (ValueError, OSError):
        return None
    return cand
