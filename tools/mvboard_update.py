"""MV Board 패키지·포인터 계약. Hub와 서버 관리 창이 같은 검사를 사용한다."""
from __future__ import annotations

import hashlib
from contextlib import contextmanager
import importlib.util
import json
import os
from pathlib import Path, PureWindowsPath
import re
import shutil
import stat
import tempfile
import threading
import time
import uuid
from datetime import datetime, timezone
import zipfile

_spec = importlib.util.spec_from_file_location("mvboard_pointer_io", Path(__file__).parent / "mcp_adapter/update.py")
_io = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(_io)
Error = _io.Error
exclusive_lock = _io.exclusive_lock
atomic = _io._atomic
MAX_JSON = 1024 * 1024
MAX_ZIP = 1024 ** 3
MAX_FILES = 30000
MAX_UNPACKED = 2 * 1024 ** 3
EXE_NAME = "MV Board.exe"
_active_installs = set()


def digest(data):
    return hashlib.sha256(data).hexdigest()


def sha(value):
    if not isinstance(value, str) or not re.fullmatch(r"[0-9a-f]{64}", value):
        raise Error("파일 확인값이 올바르지 않습니다")
    return value


def version(value):
    if not isinstance(value, str) or not re.fullmatch(r"[0-9][0-9A-Za-z.+_-]{0,79}", value) or value.endswith("."):
        raise Error("버전 이름이 올바르지 않습니다")
    return value


def plain(path):
    path = Path(path).absolute()
    for item in (path, *path.parents):
        if item.is_symlink() or item.is_junction():
            raise Error("설치·게시 경로에 링크를 사용할 수 없습니다")
    return path


def read(path):
    with plain(path).open("rb") as handle:
        data = handle.read(MAX_JSON + 1)
    if len(data) > MAX_JSON:
        raise Error("정보 파일이 너무 큽니다")
    return data


def decode(raw):
    try:
        value = json.loads(raw)
    except (ValueError, UnicodeError) as exc:
        raise Error("정보 파일이 손상됐습니다") from exc
    if not isinstance(value, dict):
        raise Error("정보 파일 형식이 올바르지 않습니다")
    return value


def ref(value):
    if not isinstance(value, dict):
        raise Error("버전 정보가 올바르지 않습니다")
    return {"version": version(value.get("version")), "manifest_sha256": sha(value.get("manifest_sha256"))}


def pointer(base):
    path = plain(Path(base) / "published.json")
    try:
        value = decode(read(path))
    except FileNotFoundError:
        # Windows의 끊긴 UNC도 FileNotFoundError이므로 릴리스 폴더 접근을 확인한다.
        with os.scandir(path.parent.parent):
            pass
        return None
    if value.get("schema") != 1 or not isinstance(value.get("published_at"), str) or not isinstance(value.get("published_by"), str):
        raise Error("공개 정보가 손상됐습니다")
    ref(value)
    if value.get("previous") is not None:
        ref(value["previous"])
    return value


def pointer_token(base):
    path = plain(Path(base) / "published.json")
    return digest(read(path)) if path.exists() else None


def manifest(base, ver, expected=None):
    folder = plain(Path(base) / "versions" / version(ver))
    raw = read(folder / "manifest.json")
    value = _manifest_value(raw, ver)
    if expected is not None and digest(raw) != sha(expected):
        raise Error("공개된 설치 정보와 파일이 다릅니다. 다시 확인하세요")
    return value, raw


def _manifest_value(raw, ver):
    value = decode(raw)
    if (value.get("schema") != 1 or value.get("app") != "mvboard" or value.get("version") != ver
            or value.get("os") != "win" or value.get("arch") != "x64"
            or value.get("file") != f"MVBoard-{ver}-win-x64.zip"
            or type(value.get("size")) is not int or not 0 < value["size"] <= MAX_ZIP):
        raise Error("MV Board 설치 정보가 올바르지 않습니다")
    sha(value.get("sha256"))
    return value


def file_hash(path):
    result = hashlib.sha256()
    with plain(path).open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            result.update(chunk)
    return result.hexdigest()


def zip_entries(archive):
    entries = archive.infolist()
    if len(entries) > MAX_FILES or sum(item.file_size for item in entries) > MAX_UNPACKED:
        raise Error("설치 파일 수 또는 해제 용량이 한도를 넘습니다")
    seen = {}
    normalized = []
    for item in entries:
        name = item.orig_filename
        while name.startswith("./"):
            name = name[2:]
        name = name.rstrip("/")
        if not name and item.is_dir() and item.orig_filename.startswith("./"):
            continue
        parts = name.split("/")
        mode = item.external_attr >> 16
        if (item.orig_filename != item.filename or not name or "\\" in name or PureWindowsPath(name).drive or name.startswith("/")
                or any(not part or part in (".", "..") or part.endswith((".", " "))
                       or re.search(r'[<>:"|?*\x00-\x1f]', part)
                       or re.fullmatch(r"(?i:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\..*)?", part) for part in parts)
                or stat.S_IFMT(mode) not in (0, stat.S_IFREG, stat.S_IFDIR)
                or item.flag_bits & 1 or item.compress_type not in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED)):
            raise Error("안전하지 않은 ZIP 경로·링크·파일 형식입니다")
        key = name.casefold()
        if key in seen:
            raise Error("ZIP에 중복된 경로가 있습니다")
        seen[key] = item.is_dir()
        normalized.append((item, name))
    for key in seen:
        parts = key.split("/")
        if any(seen.get("/".join(parts[:end])) is False for end in range(1, len(parts))):
            raise Error("ZIP의 파일과 폴더 경로가 충돌합니다")
    if seen.get(EXE_NAME.casefold()) is not False or any(key.startswith(".mvboard-") for key in seen):
        raise Error("설치 ZIP에 MV Board.exe가 없거나 예약 파일이 있습니다")
    check_receipt_size({name: "0" * 64 for item, name in normalized if not item.is_dir()})
    return normalized


def check_receipt_size(receipt):
    if len(_io._bytes(receipt)) > MAX_JSON:  # atomic()이 실제로 쓰는 UTF-8 형식
        raise Error("설치 확인 정보가 너무 큽니다")


def verify_package(base, value):
    path = plain(Path(base) / "versions" / value["version"] / value["file"])
    if path.stat().st_size != value["size"] or file_hash(path) != value["sha256"]:
        raise Error("설치 파일의 크기 또는 확인값이 다릅니다")
    with zipfile.ZipFile(path) as archive:
        zip_entries(archive)
        if archive.testzip() is not None:
            raise Error("설치 ZIP이 손상됐습니다")


def published(base):
    value = pointer(base)
    if value:
        manifest(base, value["version"], value["manifest_sha256"])
    return ref(value) if value else None


def publication_view(base):
    base = plain(base)
    token = pointer_token(base)
    current = pointer(base)
    rows = []
    versions = plain(base / "versions")
    if versions.exists():
        for folder in sorted(versions.iterdir(), key=lambda item: tuple(
                (0, int(part)) if part.isdigit() else (1, part.casefold())
                for part in re.findall(r"\d+|\D+", item.name)), reverse=True):
            try:
                value, raw = manifest(base, folder.name)
            except (OSError, ValueError, zipfile.BadZipFile):
                continue  # 목록은 manifest만 검사하고 ZIP은 공개 직전에 검사한다.
            rows.append({**ref({"version": value["version"], "manifest_sha256": digest(raw)}),
                         "size": value["size"], "uploaded_at": datetime.fromtimestamp((folder / "manifest.json").stat().st_mtime).strftime("%Y-%m-%d %H:%M"),
                         "state": "공개 중" if current and ref(current) == ref({"version": value["version"], "manifest_sha256": digest(raw)}) else "후보"})
    if token != pointer_token(base):
        raise Error("공개 정보가 바뀌었습니다. 목록을 다시 확인하세요")
    return {"source": str(base), "token": token, "current": current,
            "previous": current.get("previous") if current else None, "rows": rows}


def publish(base, selected, expected_token, by, rollback=False, before_commit=None):
    base = plain(base)
    with exclusive_lock(base / "publish.lock"):
        if pointer_token(base) != expected_token:
            raise Error("공개 기준이 바뀌었습니다. 목록을 다시 확인하세요")
        prior = pointer(base)
        target = prior.get("previous") if rollback and prior else selected
        target = ref(target)
        value, _ = manifest(base, target["version"], target["manifest_sha256"])
        verify_package(base, value)
        manifest(base, target["version"], target["manifest_sha256"])
        if pointer_token(base) != expected_token:
            raise Error("공개 기준이 바뀌었습니다. 목록을 다시 확인하세요")
        if before_commit:
            before_commit()
        if prior and ref(prior) == target:
            return prior
        result = {"schema": 1, **target, "published_at": datetime.now(timezone.utc).isoformat(),
                  "published_by": by, "previous": ref(prior) if prior else None}
        atomic(base / "published.json", result)
        return result


def pointer_entry(home, value):
    entry = ref(value)
    app = plain(Path(home) / "app")
    exe = value.get("exe")
    if not isinstance(exe, str) or not Path(exe).is_absolute():
        raise Error("설치된 실행 파일 경로가 올바르지 않습니다")
    folder = Path(os.path.abspath(exe)).parent
    if folder.parent != app or not re.fullmatch(re.escape(entry["version"]) + r"(?:-repair-[0-9a-f]{32})?", folder.name):
        raise Error("설치된 프로그램 폴더가 손상됐습니다")
    for key in ("exe", "icon"):
        name = value.get(key)
        if not isinstance(name, str) or not Path(name).is_absolute():
            raise Error("설치된 프로그램 경로가 올바르지 않습니다")
        path = Path(os.path.abspath(name))
        if not path.is_relative_to(folder):
            raise Error("설치된 프로그램 경로가 손상됐습니다")
        entry[key] = str(plain(path))
    if Path(entry["exe"]) != folder / EXE_NAME:
        raise Error("설치된 실행 파일 이름이 올바르지 않습니다")
    return entry


def local_entry(home, value, verify=False):
    entry = pointer_entry(home, value)
    folder = Path(entry["exe"]).parent
    if not all(Path(entry[key]).is_file() for key in ("exe", "icon")):
        raise Error("설치된 프로그램 경로가 손상됐습니다")
    raw = read(folder / ".mvboard-manifest.json")
    if digest(raw) != entry["manifest_sha256"]:
        raise Error("설치된 버전 정보가 손상됐습니다")
    if verify:
        _, files = installed_files(folder)
        for path, expected in files:
            if file_hash(path) != expected:
                raise Error("설치 파일이 손상됐습니다")
    return entry


def installed_files(folder):
    folder = plain(folder)
    raw = read(folder / ".mvboard-files.json")
    receipt = decode(raw)
    if EXE_NAME not in receipt:
        raise Error("설치 확인 정보가 손상됐습니다")
    files = []
    for name, expected in receipt.items():
        path = Path(os.path.abspath(folder / name))
        if not path.is_relative_to(folder):
            raise Error("설치 파일 경로가 손상됐습니다")
        files.append((plain(path), sha(expected)))
    return raw, files


def current(home, verify=False):
    path = plain(Path(home) / "current.json")
    if not path.exists():
        return None
    value = decode(read(path))
    if value.get("schema") != 1:
        raise Error("설치 정보가 손상됐습니다")
    local_entry(home, value, verify)
    if value.get("previous") is not None:
        try:
            local_entry(home, value["previous"], verify)
        except (OSError, ValueError):
            value["previous"] = None
    return value


def current_version(home):
    try:
        value = decode(read(Path(home) / "current.json"))
        return version(value.get("version")) if value.get("schema") == 1 else None
    except (OSError, ValueError):
        return None


@contextmanager
def installation_progress(home):
    path = Path(home) / "install-progress.json"
    key = os.path.normcase(os.path.abspath(home))
    last = None
    stopped = threading.Event()
    write_lock = threading.Lock()
    def write():
        try:
            atomic(path, {"pid": os.getpid(), "at": time.time(), "stage": last[0], "percent": last[1]})
        except OSError:
            pass  # 표시용 파일의 공유 위반으로 설치를 실패시키지 않는다.
    def update(stage, percent=0):
        nonlocal last
        with write_lock:
            if (stage, percent) != last:
                last = (stage, percent)
                write()
    def heartbeat():
        while not stopped.wait(2):
            with write_lock:
                write()
    thread = threading.Thread(target=heartbeat, name="mvboard-progress", daemon=True)
    _active_installs.add(key)
    try:
        update("checking")
        try:
            thread.start()
        except RuntimeError:
            pass  # 표시용 스레드를 시작하지 못해도 설치는 계속한다.
        yield update
    finally:
        stopped.set()
        if thread.ident is not None:
            thread.join()
        _active_installs.discard(key)
        if not _try_unlink(path):
            try:
                # 열린 읽기 핸들이 교체·삭제를 막아도 기존 표시 파일에는 쓸 수 있다.
                with plain(path).open("r+b") as handle:
                    handle.write(json.dumps({"pid": os.getpid(), "at": time.time(), "stage": "done", "percent": 100}).encode("utf-8"))
                    handle.truncate()
            except OSError:
                pass


def _try_unlink(path):
    for attempt in range(10):
        try:
            path.unlink(missing_ok=True)
            return True
        except OSError:
            if attempt < 9:
                time.sleep(0.025)
    return False


def installation_active(home):
    return os.path.normcase(os.path.abspath(home)) in _active_installs


def replace_current(home, value):
    for attempt in range(10):
        try:
            atomic(Path(home) / "current.json", value)
            return
        except PermissionError:
            if attempt == 9:
                raise
            time.sleep(0.025)


def check_cancelled(cancelled):
    if cancelled and cancelled():
        raise Error("설치를 취소했습니다. 기존 설치를 유지합니다")


def recover_registration(home, integrate):
    """install.lock 안에서만 호출. 포인터 교체 뒤 중단된 경우 등록은 이미 유효하다."""
    pending = plain(home / ".registration-pending.json")
    if not pending.exists():
        return
    journal = decode(read(pending))
    if journal.get("schema") != 1 or not isinstance(journal.get("target"), dict):
        raise Error("보드 등록 복구 기록을 확인할 수 없습니다")
    try:
        committed = decode(read(home / "current.json")) == journal["target"]
    except (FileNotFoundError, ValueError):
        committed = False
    if committed:
        _try_unlink(pending)
        return
    integrate.restore(journal["before"])
    pending.unlink()


def activate(home, target, prior, integrate, cancelled=None):
    value = {"schema": 1, **target, "installed_at": datetime.now(timezone.utc).isoformat(),
             "previous": local_entry(home, prior) if prior else None}
    check_cancelled(cancelled)
    pending = plain(home / ".registration-pending.json")
    transactional = callable(getattr(integrate, "snapshot", None))
    if transactional:
        record = {"schema": 1, "target": value, "before": integrate.snapshot()}
        if len(_io._bytes(record)) > MAX_JSON:
            raise Error("보드 등록 백업이 너무 큽니다")
        atomic(pending, record)
    try:
        integrate(target)
        check_cancelled(cancelled)
        replace_current(home, value)
    except BaseException:
        if transactional:
            recover_registration(home, integrate)
        elif prior:
            integrate(local_entry(home, prior))
        raise
    if transactional:
        # 포인터 교체로 확정됐다. 잠긴 기록은 다음 recover_registration에서 다시 정리한다.
        _try_unlink(pending)
    return value


def install(base, home, expected_manifest, expect_current, integrate, cancelled=None):
    home, base = plain(home), plain(base)
    with exclusive_lock(home / "install.lock"), installation_progress(home) as progress:
        recover_registration(home, integrate)
        check_cancelled(cancelled)
        if current_version(home) != expect_current:
            raise Error("PC 설치 기준이 바뀌었습니다. 다시 확인하세요")
        try:
            prior = current(home, True)
        except (OSError, ValueError):
            prior = None
        target = published(base)
        if not target or target["manifest_sha256"] != sha(expected_manifest):
            raise Error("팀 공개판이 바뀌었습니다. 다시 확인하세요")
        value, raw = manifest(base, target["version"], expected_manifest)
        if prior and ref(prior) == target:
            return prior
        # 포인터의 신원은 로컬 manifest와 독립적으로 검증한다.
        try:
            pointer_value = decode(read(home / "current.json"))
            known = pointer_entry(home, pointer_value) if pointer_value.get("schema") == 1 else None
        except (OSError, ValueError):
            known = None
        same_version = known and known["version"] == target["version"]
        if same_version and ref(known) != target:
            raise Error("같은 버전의 다른 내용으로 덮을 수 없습니다")
        app = plain(home / "app")
        app.mkdir(parents=True, exist_ok=True)
        folder = plain(app / target["version"])
        if folder.exists():
            entry = {**target, "exe": str(folder / EXE_NAME), "icon": str(folder / EXE_NAME)}
            marker = folder / ".mvboard-manifest.json"
            if not same_version:
                try:
                    local_raw = read(marker)
                    _manifest_value(local_raw, target["version"])
                except (OSError, ValueError):
                    pass  # 신원을 모르면 아래 검증 실패 시 원본을 남기고 복구 폴더를 쓴다.
                else:
                    if digest(local_raw) != expected_manifest:
                        raise Error("같은 버전의 다른 내용으로 덮을 수 없습니다")
            try:
                local_entry(home, entry, True)
            except (OSError, ValueError):
                folder = plain(app / (target["version"] + "-repair-" + uuid.uuid4().hex))
        if not folder.exists():
            if shutil.disk_usage(home).free < value["size"] * 2:
                raise Error("설치할 디스크 공간이 부족합니다")
            with tempfile.TemporaryDirectory(prefix=".mvboard-", dir=app) as temporary:
                temp = Path(temporary)
                part = temp / "package.part"
                total = 0
                checksum = hashlib.sha256()
                progress("copying", 0)
                with plain(base / "versions" / value["version"] / value["file"]).open("rb") as source, part.open("xb") as dest:
                    for chunk in iter(lambda: source.read(1024 * 1024), b""):
                        check_cancelled(cancelled)
                        total += len(chunk)
                        if total > value["size"]:
                            raise Error("설치 파일 크기가 다릅니다")
                        dest.write(chunk)
                        checksum.update(chunk)
                        progress("copying", min(100, total * 100 // value["size"]))
                    dest.flush()
                    os.fsync(dest.fileno())
                if total != value["size"] or checksum.hexdigest() != value["sha256"]:
                    raise Error("설치 파일의 크기 또는 확인값이 다릅니다")
                progress("checking", 100)
                unpacked = temp / "unpacked"
                unpacked.mkdir()
                receipt = {}
                with zipfile.ZipFile(part) as archive:
                    entries = zip_entries(archive)
                    if shutil.disk_usage(home).free < sum(item.file_size for item, _ in entries) + value["size"]:
                        raise Error("설치할 디스크 공간이 부족합니다")
                    for item, name in entries:
                        check_cancelled(cancelled)
                        path = unpacked / name
                        if item.is_dir():
                            path.mkdir(parents=True, exist_ok=True)
                        else:
                            path.parent.mkdir(parents=True, exist_ok=True)
                            with archive.open(item) as source, path.open("xb") as dest:
                                shutil.copyfileobj(source, dest, 1024 * 1024)
                            receipt[name] = file_hash(path)
                (unpacked / ".mvboard-manifest.json").write_bytes(raw)
                check_receipt_size(receipt)
                atomic(unpacked / ".mvboard-files.json", receipt)
                os.rename(unpacked, folder)
            entry = {**target, "exe": str(folder / EXE_NAME), "icon": str(folder / EXE_NAME)}
        if published(base) != target:
            raise Error("팀 공개판이 바뀌었습니다. 다시 확인하세요")
        if prior and local_entry(home, prior) == entry:
            return prior
        local_entry(home, entry, True)
        return activate(home, entry, prior, integrate, cancelled)


def rollback(home, expect_current, integrate):
    home = plain(home)
    with exclusive_lock(home / "install.lock"):
        recover_registration(home, integrate)
        prior = current(home)
        if not prior or prior["version"] != expect_current or not prior.get("previous"):
            raise Error("되돌릴 PC 설치 기준이 바뀌었거나 이전 판이 없습니다")
        target = local_entry(home, prior["previous"], True)
        return activate(home, target, prior, integrate)
