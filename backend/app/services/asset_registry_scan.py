"""에셋 대장 훑기 — **자식 프로세스 전용**(NAS 읽기만). 설계: docs/ASSET_REGISTRY.md '12. NAS 읽기 안정성'.

부모(services/asset_registry.py)가 작업 파일(JSON)을 주고 이 모듈을 따로 실행한다:
    python -m app.services.asset_registry_scan <job.json>
  · DB 를 열지 않는다 — 반영은 부모만 한다(풀 epoch·유지보수 관문은 부모 메모리에만 있다, Codex).
  · SMB 에 멈추면 부모가 프로세스째 끝낸다(스레드는 못 끊는다). 그래서 무거운 앱 모듈을 불러오지 않는다.
  · 결과는 JSONL 로 흘려 쓴다(메모리에 전부 쌓지 않는다). 마지막 줄 {"t":"end"} 가 없으면 부모는 미완주로 본다.

순서: ① 목록(폴더마다 scandir 한 번, 초당 dir_rate 폴더 이하, 항목별 stat 없음) → ② 지문(1 MiB 단위 token bucket).
결과물 모드(job["results"], docs/NAS_RESULTS.md): 대장과 같은 목록 규칙이되 render 까지, 지문 대신 파일마다 앞 64KiB sha256 과
PNG 속 번호(hf-job-id·mvhub.job_id·mvhub.gen_id)만 낸다 — 결과 줄은 {"t":"result",...}.
  · 목록을 끝까지 못 읽으면(폴더 읽기 오류·시간 초과·항목 상한) complete=false — 부모가 결과 전체를 버린다.
  · 파일 하나가 잠김·읽기 실패·0바이트·읽는 중 바뀜이면 그 파일만 undetermined.
  · 예산(시간) 안에 못 낸 지문은 pending — 다음 주기가 이어서 한다. 혼자서 예산을 넘는 큰 파일은 why=large.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import stat as stat_mod
import sys
import time
import zlib
from pathlib import Path
from typing import Any, Iterator, Optional

from .media_types import AUDIO_EXTENSIONS, IMAGE_EXTENSIONS, VIDEO_EXTENSIONS

_MEDIA = frozenset(IMAGE_EXTENSIONS + VIDEO_EXTENSIONS + AUDIO_EXTENSIONS)
_CHUNK = 1 << 20  # 1 MiB
_REPARSE_POINT = 0x400  # FILE_ATTRIBUTE_REPARSE_POINT — 정션·링크 폴더는 따라가지 않는다(에셋 트리와 같게)
# 결과물 모드 — 앞부분 지문 크기는 결과 파일 부분 지문(docs/RESULT_FINGERPRINT.md)과 같아야 서로 맞춰 볼 수 있다.
HEAD_BYTES = 65536
_RESULT_FILE_S = 30.0  # 파일 하나(앞부분 + PNG 걷기)의 시간 상한
_PNG_SIG = b"\x89PNG\r\n\x1a\n"
_TEXT_MAX = 4096  # 텍스트 청크 본문은 이보다 크면 읽지 않는다(번호 칸은 수십 바이트)
_PNG_KEYS = {b"hf-job-id": "hf", b"mvhub.job_id": "mj", b"mvhub.gen_id": "mg"}
ROOT_UNREADABLE = "루트 폴더를 열 수 없음"  # 관리자 창이 이 글자로 시작하면 '로컬 · 이 PC 로 바꾸라' 안내를 띄운다(AssetRegistryTab)
_ROOT_WHY = {5: "접근 거부", 65: "접근 거부", 86: "NAS 암호 틀림", 1219: "NAS 자격 증명 충돌", 1326: "NAS 로그인 실패"}
_UUID_RE = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")


def hidden_name(name: str) -> bool:
    """에셋 트리와 같은 숨김 규칙(services/asset_tree.is_hidden_name) — 무거운 모듈을 안 불러오려고 옮겨 둔 사본.
    둘이 어긋나지 않게 시험(test_asset_registry_scan)이 대조한다."""
    return name.startswith((".", "_")) or name.lower() == "readme.md"


class _Limiter:
    """평균 속도 상한 — 누적 양 / 속도 만큼의 시간이 지나기 전에는 쉰다(token bucket 과 같은 효과, 단순형)."""

    def __init__(self, per_second: float) -> None:
        self.per_second = max(float(per_second), 1e-6)
        self.start = time.monotonic()
        self.spent = 0.0

    def take(self, amount: float) -> None:
        self.spent += amount
        ahead = self.spent / self.per_second - (time.monotonic() - self.start)
        if ahead > 0:
            time.sleep(ahead)


class _Abort(Exception):
    """목록을 끝까지 못 읽었다(또는 부모가 사라졌다) — 결과 전체가 무효."""


def _process_alive(pid: int) -> bool:
    """그 PID 가 아직 살아 있나. ★Windows 에서 os.kill(pid, 0) 은 '확인'이 아니라 TerminateProcess 다 — 쓰지 않는다."""
    if pid <= 0:
        return True
    if os.name == "nt":
        import ctypes

        kernel32 = ctypes.windll.kernel32
        kernel32.OpenProcess.restype = ctypes.c_void_p
        handle = kernel32.OpenProcess(0x00100000, False, pid)  # SYNCHRONIZE
        if not handle:
            return False
        try:
            return kernel32.WaitForSingleObject(ctypes.c_void_p(handle), 0) == 0x102  # WAIT_TIMEOUT = 아직 돈다
        finally:
            kernel32.CloseHandle(ctypes.c_void_p(handle))
    try:
        os.kill(pid, 0)
        return True
    except OSError:
        return False


class _ParentWatch:
    """부모(서버)가 강제로 꺼지면 스스로 멈춘다 — 안 그러면 시간 상한(최대 45분)까지 NAS 를 읽는 고아가 된다.
    부모의 정상 종료는 taskkill /T /F 로 이 프로세스를 끝내고, 이것은 그 밖의 경우(작업 관리자 강제 종료 등)를 막는다.
    ponytail: PID 가 곧바로 재사용되면 못 알아챈다 — 그때도 자기 시간 상한에서 끝난다(Job Object 는 필요할 때)."""

    def __init__(self, pid: int, every: float = 2.0) -> None:
        self.pid, self.every, self.last = int(pid or 0), every, time.monotonic()

    def check(self) -> None:
        now = time.monotonic()
        if self.pid and now - self.last >= self.every:
            self.last = now
            if not _process_alive(self.pid):
                raise _Abort("부모 프로세스가 없음")


def _check_root(root: Path) -> None:
    """3.12 의 is_dir 는 '없음'만 False 로 넘기고 접근 거부·로그인 실패는 던진다 — 받지 않으면 자식이 '(1)'로 죽어 까닭이 사라진다."""
    try:
        ok = root.is_dir()
    except OSError as exc:
        code = getattr(exc, "winerror", None) or exc.errno
        raise _Abort(f"{ROOT_UNREADABLE}: {_ROOT_WHY.get(code, type(exc).__name__)}({code})") from exc
    if not ok:
        raise _Abort(ROOT_UNREADABLE)


def _walk(
    root: Path, dirs: _Limiter, deadline: float, max_entries: int, hide_render: bool, watch: _ParentWatch
) -> Iterator[tuple[str, Optional[int], Optional[int]]]:
    """(상대경로, 크기, 수정시각 ns) — 파일 정보를 못 읽으면 크기·시각이 None(그 파일만 미판정).
    Windows scandir 는 목록 한 번에 크기·시각을 주므로 항목마다 NAS 에 묻지 않는다."""
    stack: list[tuple[str, str]] = [("", str(root))]
    count = 0
    while stack:
        if time.monotonic() > deadline:
            raise _Abort("목록 시간 초과")
        watch.check()
        rel_dir, abs_dir = stack.pop()
        dirs.take(1)
        try:
            with os.scandir(abs_dir) as it:
                entries = list(it)
        except OSError as exc:
            raise _Abort(f"폴더 읽기 실패: {type(exc).__name__}") from exc
        for entry in entries:
            name = entry.name
            if hidden_name(name):
                continue
            rel = f"{rel_dir}/{name}" if rel_dir else name
            # 폴더는 종류·링크 속성을 못 읽으면 안전하게 내려갈 수 없다 → 루트 미완주(목록을 끝까지 못 읽음).
            # (Windows 의 DirEntry.is_dir·stat 은 scandir 가 받아 둔 값을 쓴다 — 항목마다 NAS 에 다시 묻지 않는다.)
            try:
                is_dir = entry.is_dir(follow_symlinks=False)
                if is_dir:
                    attrs = getattr(entry.stat(follow_symlinks=False), "st_file_attributes", 0)
                    linked = entry.is_symlink() or bool(attrs & _REPARSE_POINT)
            except OSError as exc:
                raise _Abort(f"폴더 속성 읽기 실패: {type(exc).__name__}") from exc
            if is_dir:
                if not linked and not (hide_render and name.casefold() == "render"):
                    stack.append((rel, entry.path))
                continue
            if os.path.splitext(name)[1].lower() not in _MEDIA:
                continue
            # 파일 하나의 정보를 못 읽으면 **그 파일만** 미판정(size None) — 루트 전체를 버리지 않는다(Codex P1).
            try:
                if entry.is_symlink():
                    continue
                st = entry.stat(follow_symlinks=False)
                if not stat_mod.S_ISREG(st.st_mode):
                    continue
                size, mtime = int(st.st_size), int(st.st_mtime_ns)
            except OSError:
                size = mtime = None
            count += 1
            if count > max_entries:
                raise _Abort("항목 상한 초과")
            yield rel, size, mtime


def _hash(path: Path, limiter: _Limiter, deadline: float, watch: _ParentWatch) -> tuple[str, Optional[str], int, int]:
    """(status, sha, bytes, mtime_ns). stat → hash → stat 이 어긋나면 undetermined."""
    try:
        before = os.stat(path)
        if before.st_size <= 0:
            return "undetermined:empty", None, 0, int(before.st_mtime_ns)
        digest = hashlib.sha256()
        with open(path, "rb") as handle:
            while True:
                if time.monotonic() > deadline:
                    return "pending:budget", None, int(before.st_size), int(before.st_mtime_ns)
                watch.check()
                block = handle.read(_CHUNK)
                if not block:
                    break
                digest.update(block)
                limiter.take(len(block))
        after = os.stat(path)
    except PermissionError:
        return "undetermined:locked", None, 0, 0
    except OSError:
        return "undetermined:error", None, 0, 0
    if (before.st_size, before.st_mtime_ns) != (after.st_size, after.st_mtime_ns):
        return "undetermined:changed", None, int(after.st_size), int(after.st_mtime_ns)
    return "ok", digest.hexdigest(), int(after.st_size), int(after.st_mtime_ns)


def _text_chunk(ctype: bytes, body: bytes) -> tuple[bytes, Optional[str]]:
    """PNG 텍스트 청크 → (키, 값). 형식이 어긋나거나 압축된 iTXt 면 값 None(번호로 쓰지 않는다)."""
    key, sep, rest = body.partition(b"\0")
    if not sep or not 1 <= len(key) <= 79:
        return b"", None
    if ctype == b"tEXt":
        value = rest.decode("latin-1")
    else:  # iTXt: 압축 표시(1) · 압축 방식(1) · 언어\0 · 번역 키\0 · 본문(UTF-8)
        if len(rest) < 2 or rest[0] != 0 or rest[1] != 0:  # 압축됐거나 정의되지 않은 방식이면 번호로 쓰지 않는다
            return key, None
        _lang, sep1, rest2 = rest[2:].partition(b"\0")
        _translated, sep2, text = rest2.partition(b"\0")
        if not (sep1 and sep2):
            return key, None
        try:
            value = text.decode("utf-8")
        except UnicodeDecodeError:
            return key, None
    return key, value.strip().lower()


def _png_ids(handle, size: int, deadline: float, limiter: _Limiter, watch: _ParentWatch) -> dict[str, Optional[str]]:
    """PNG 를 **시작부터** 청크 머리(길이·타입)를 따라 걷는다 — 큰 청크(IDAT 등)는 seek 로 건너뛰고 텍스트 청크만 읽는다.
    길이가 파일 끝을 넘거나 타입이 4글자 영문이 아니면 거기서 멈춘다(그때까지 못 본 번호는 미관측). 끝부분을 '찾아 내는'
    검색은 하지 않는다 — 이미지 데이터 안의 바이트를 번호로 오인하지 않게(Codex r2).
    번호로 쓰는 텍스트 청크는 CRC 까지 맞아야 한다. 같은 키에 다른 번호가 있으면 고르지 않고 "x" 로 충돌을 알린다
    (앱 각인은 기존 청크를 두고 더하므로 실제로 겹칠 수 있다 — Codex 리뷰)."""
    seen: dict[str, set[str]] = {}
    pos, chunks = len(_PNG_SIG), 0
    while pos + 12 <= size:
        if time.monotonic() > deadline:
            break
        chunks += 1
        if chunks % 256 == 0:
            watch.check()
        handle.seek(pos)
        header = handle.read(8)
        if len(header) < 8:
            break
        length, ctype = int.from_bytes(header[:4], "big"), header[4:]
        if not (ctype.isascii() and ctype.isalpha()) or pos + 12 + length > size:
            break
        limiter.take(8)
        if ctype in (b"tEXt", b"iTXt") and length <= _TEXT_MAX:
            body = handle.read(length + 4)
            limiter.take(len(body))
            if len(body) != length + 4:
                break
            body, crc = body[:length], int.from_bytes(body[length:], "big")
            if zlib.crc32(ctype + body) == crc:  # 깨진 청크의 값은 번호로 쓰지 않는다(걷기는 계속 — 길이는 믿을 만하다)
                key, value = _text_chunk(ctype, body)
                slot = _PNG_KEYS.get(key)
                if slot and value and _UUID_RE.fullmatch(value):
                    seen.setdefault(slot, set()).add(value)
        if ctype == b"IEND":
            break
        pos += 12 + length
    found: dict[str, Optional[str]] = {slot: next(iter(values)) for slot, values in seen.items() if len(values) == 1}
    if any(len(values) > 1 for values in seen.values()):
        found["x"] = "1"
    return found


def _probe_result(
    path: Path, limiter: _Limiter, deadline: float, watch: _ParentWatch
) -> tuple[str, int, int, Optional[str], dict[str, str]]:
    """(status, bytes, mtime_ns, 앞부분 지문, PNG 번호들). stat → 읽기 → stat 이 어긋나면 undetermined."""
    try:
        before = os.stat(path)
        if before.st_size <= 0:
            return "undetermined:empty", 0, int(before.st_mtime_ns), None, {}
        file_deadline = min(deadline, time.monotonic() + _RESULT_FILE_S)
        with open(path, "rb") as handle:
            head = handle.read(HEAD_BYTES)
            limiter.take(len(head))
            ids = _png_ids(handle, before.st_size, file_deadline, limiter, watch) if head.startswith(_PNG_SIG) else {}
        after = os.stat(path)
    except PermissionError:
        return "undetermined:locked", 0, 0, None, {}
    except OSError:
        return "undetermined:error", 0, 0, None, {}
    if (before.st_size, before.st_mtime_ns) != (after.st_size, after.st_mtime_ns):
        return "undetermined:changed", int(after.st_size), int(after.st_mtime_ns), None, {}
    if len(head) != min(HEAD_BYTES, before.st_size):
        return "undetermined:short", int(after.st_size), int(after.st_mtime_ns), None, {}
    return "ok", int(after.st_size), int(after.st_mtime_ns), hashlib.sha256(head).hexdigest(), ids


def run_results(job: dict[str, Any]) -> dict[str, Any]:
    """결과물 모드 — 목록을 끝까지 읽으면 complete. 시간이 모자라 못 읽은 파일은 pending(값 없음)으로 남기고 다음 회차가 채운다."""
    started = time.monotonic()
    deadline = started + float(job["deadline_s"])
    root = Path(job["root"])
    end: dict[str, Any] = {"t": "end", "complete": False, "files": 0, "read": 0, "undetermined": 0, "pending": 0,
                           "note": ""}
    with open(Path(job["out"]), "w", encoding="utf-8", newline="\n") as out:

        def emit(rel: str, size: int, mtime: int, head: Optional[str], ids: dict[str, str], status: str) -> None:
            state = status.partition(":")[0]
            line = {"t": "result", "p": rel, "b": size, "m": mtime, "h": head,
                    "hf": ids.get("hf"), "mj": ids.get("mj"), "mg": ids.get("mg"), "x": 1 if ids.get("x") else 0,
                    "st": state}
            out.write(json.dumps(line, ensure_ascii=False) + "\n")
            end["files"] += 1
            if state in ("undetermined", "pending"):
                end[state] += 1
            else:
                end["read"] += 1

        watch = _ParentWatch(int(job.get("parent_pid") or 0))
        limiter = _Limiter(float(job["rate_bytes"]))
        try:
            _check_root(root)
            for rel, size, mtime in _walk(root, _Limiter(float(job["dir_rate"])), deadline,
                                          int(job["max_entries"]), False, watch):
                watch.check()
                if size is None:
                    emit(rel, 0, 0, None, {}, "undetermined:stat")
                elif time.monotonic() > deadline - _RESULT_FILE_S:
                    emit(rel, size, mtime, None, {}, "pending:budget")  # 목록은 계속 — 스냅샷은 완주해야 쓴다
                else:
                    status, got_size, got_mtime, head, ids = _probe_result(root / rel, limiter, deadline, watch)
                    emit(rel, got_size or size, got_mtime or mtime, head, ids, status)
        except _Abort as exc:
            end["note"] = str(exc)
            end["elapsed_ms"] = int((time.monotonic() - started) * 1000)
            out.write(json.dumps(end, ensure_ascii=False) + "\n")
            return end
        end["complete"] = True
        end["elapsed_ms"] = int((time.monotonic() - started) * 1000)
        out.write(json.dumps(end, ensure_ascii=False) + "\n")
    return end


def run(job: dict[str, Any]) -> dict[str, Any]:
    if job.get("results"):
        return run_results(job)
    started = time.monotonic()
    deadline = started + float(job["deadline_s"])
    root = Path(job["root"])
    known: dict[str, list] = job.get("known") or {}
    priority = set(job.get("priority") or ())
    rate = float(job["rate_bytes"])
    end: dict[str, Any] = {"t": "end", "complete": False, "files": 0, "hashed": 0, "hashed_bytes": 0,
                           "undetermined": 0, "pending": 0, "note": ""}
    out_path = Path(job["out"])
    with open(out_path, "w", encoding="utf-8", newline="\n") as out:

        def emit(rel: str, size: int, mtime: int, sha: Optional[str], status: str) -> None:
            state, _, why = status.partition(":")
            line = {"t": "file", "p": rel, "b": size, "m": mtime, "s": sha, "st": state}
            if why:
                line["why"] = why
            out.write(json.dumps(line, ensure_ascii=False) + "\n")
            end["files"] += 1
            if state in ("undetermined", "pending"):
                end[state] += 1

        queue: list[tuple[str, int, int]] = []
        watch = _ParentWatch(int(job.get("parent_pid") or 0))
        try:
            if job.get("hash_only") is not None:
                for rel in job["hash_only"]:
                    queue.append((rel, 0, 0))
            else:
                _check_root(root)
                for rel, size, mtime in _walk(root, _Limiter(float(job["dir_rate"])), deadline,
                                              int(job["max_entries"]), bool(job.get("hide_render", True)), watch):
                    if size is None:
                        emit(rel, 0, 0, None, "undetermined:stat")  # 정보를 못 읽은 파일 — 그 파일만 미판정
                        continue
                    k = known.get(rel)
                    if k and int(k[0]) == size and int(k[1]) == mtime and k[2]:
                        emit(rel, size, mtime, k[2], "ok")  # 크기·시각이 같으면 이번엔 다시 안 읽는다(판정 근거 아님)
                    else:
                        queue.append((rel, size, mtime))

            # 지문: 지난번에 못 한 것 먼저, 그다음 작은 것부터(한 주기에 더 많이 끝낸다).
            queue.sort(key=lambda item: (item[0] not in priority, item[1]))
            limiter = _Limiter(rate)
            budget_s = max(deadline - time.monotonic(), 0.0)
            for rel, size, mtime in queue:
                watch.check()
                left = deadline - time.monotonic()
                if size and size / rate > budget_s:
                    emit(rel, size, mtime, None, "pending:large")
                    continue
                if left <= 0 or (size and size / rate > left):
                    emit(rel, size, mtime, None, "pending:budget")
                    continue
                status, sha, got_size, got_mtime = _hash(root / rel, limiter, deadline, watch)
                if status == "ok":
                    end["hashed"] += 1
                    end["hashed_bytes"] += got_size
                emit(rel, got_size or size, got_mtime or mtime, sha, status)
        except _Abort as exc:
            end["note"] = str(exc)
            end["elapsed_ms"] = int((time.monotonic() - started) * 1000)
            out.write(json.dumps(end, ensure_ascii=False) + "\n")
            return end
        end["complete"] = True
        end["elapsed_ms"] = int((time.monotonic() - started) * 1000)
        out.write(json.dumps(end, ensure_ascii=False) + "\n")
    return end


def main(argv: list[str]) -> int:
    if len(argv) != 2:
        print("usage: python -m app.services.asset_registry_scan <job.json>", file=sys.stderr)
        return 2
    job = json.loads(Path(argv[1]).read_text(encoding="utf-8"))
    run(job)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
