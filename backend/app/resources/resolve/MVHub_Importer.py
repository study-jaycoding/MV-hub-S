#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""MV Hub prepared-media importer for DaVinci Resolve.

외부 Resolve API 연결을 사용할 수 없는 환경에서도 Workspace > Scripts 메뉴에서
직접 실행할 수 있다. 로컬 MV Hub가 준비한 manifest를 받아 현재 프로젝트의
Media Pool에 ``MV Hub / 프로젝트 / 에피소드 / 시퀀스`` 구조로 가져온다.
"""

from __future__ import print_function

import json
import hashlib
import os
import re
import unicodedata

try:
    from urllib.error import HTTPError, URLError
    from urllib.request import Request, urlopen
except ImportError:  # pragma: no cover - Resolve의 구형 Python 2 폴백
    from urllib2 import HTTPError, Request, URLError, urlopen


PLUGIN_VERSION = "0.3.3"
WINDOW_ID = "com.millionvolt.mvhub.importer-result"
MVHUB_METADATA_KEY = "MV Hub"
# 허브 push 워커가 가져오기 전에 잡는 것과 **같은** 락 파일. 이 스크립트가 참여하지 않으면
# 워커와 메뉴 실행이 동시에 같은 Resolve 프로젝트를 변형한다(v3 를 건너뛰는 것만으로는
# 부족하다 — 남아 있는 v2 전송도 결국 같은 Media Pool 을 만진다).
PROJECT_LOCK_RELATIVE = (".mvhub", "locks", "project-import.lock")
BUSY_MESSAGE = (
    "MV Hub 자동 가져오기가 지금 Resolve를 사용하고 있습니다. "
    "끝난 뒤 다시 실행하세요."
)
# 허브에 "나는 v3 규약을 안다"고 알린다. 허브는 이 헤더가 없는 구버전 Importer 에는
# v2 만 돌려준다. v3 전송은 claim 을 받은 소유자만 실행할 수 있다(claim API 는 다음 단계).
CAPABILITIES_HEADER = "X-MVHub-Resolve-Capabilities"
CAPABILITIES = "manifest-v3,claim-v1,journal-v1"
# 이 스크립트가 claim 없이 처리해도 되는 형식(v2). v3 는 절대 건드리지 않는다.
LEGACY_MANIFEST_FORMAT = "mvhub.resolve-transfer"
HUB_URLS = tuple(
    value.strip().rstrip("/")
    for value in os.environ.get(
        "MVHUB_LOCAL_URLS", "http://127.0.0.1:8010,http://127.0.0.1:8012"
    ).split(",")
    if value.strip()
)
_NUMBER_CHUNKS = re.compile(r"(\d+)")
_UNSAFE_FOLDER_CHARS = re.compile(r"[\\/\x00-\x1f]")


class ImporterError(RuntimeError):
    def __init__(self, message, code="resolve_error"):
        super(ImporterError, self).__init__(message)
        self.code = code


# ── 허브와 공유하는 배타 락 (설계 명세 §2.1~2.2) ──────────────────────────────
# app/services/resolve_lock.py 의 FileLock 과 같은 파일·같은 잠금 방식이다. Resolve 내장
# 파이썬에서 돌아야 하므로 표준 라이브러리(ctypes/msvcrt, fcntl)만 쓴다.
if os.name == "nt":
    import ctypes
    import msvcrt
    from ctypes import wintypes

    _LOCKFILE_FAIL_IMMEDIATELY = 0x00000001
    _LOCKFILE_EXCLUSIVE_LOCK = 0x00000002

    class _Overlapped(ctypes.Structure):
        _fields_ = [
            ("Internal", ctypes.c_void_p),
            ("InternalHigh", ctypes.c_void_p),
            ("Offset", wintypes.DWORD),
            ("OffsetHigh", wintypes.DWORD),
            ("hEvent", wintypes.HANDLE),
        ]

    _kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    _kernel32.LockFileEx.argtypes = (
        wintypes.HANDLE,
        wintypes.DWORD,
        wintypes.DWORD,
        wintypes.DWORD,
        wintypes.DWORD,
        ctypes.POINTER(_Overlapped),
    )
    _kernel32.LockFileEx.restype = wintypes.BOOL
    _kernel32.UnlockFileEx.argtypes = (
        wintypes.HANDLE,
        wintypes.DWORD,
        wintypes.DWORD,
        wintypes.DWORD,
        ctypes.POINTER(_Overlapped),
    )
    _kernel32.UnlockFileEx.restype = wintypes.BOOL

    def _lock_first_byte(handle):
        overlapped = _Overlapped()
        return bool(
            _kernel32.LockFileEx(
                msvcrt.get_osfhandle(handle.fileno()),
                _LOCKFILE_EXCLUSIVE_LOCK | _LOCKFILE_FAIL_IMMEDIATELY,
                0,
                1,
                0,
                ctypes.byref(overlapped),
            )
        )

    def _unlock_first_byte(handle):
        overlapped = _Overlapped()
        _kernel32.UnlockFileEx(
            msvcrt.get_osfhandle(handle.fileno()), 0, 1, 0, ctypes.byref(overlapped)
        )

else:  # pragma: no cover - 운영 Resolve 연동은 Windows 전용
    import fcntl

    def _lock_first_byte(handle):
        try:
            fcntl.lockf(handle.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB, 1, 0, os.SEEK_SET)
        except (OSError, IOError):
            return False
        return True

    def _unlock_first_byte(handle):
        try:
            fcntl.lockf(handle.fileno(), fcntl.LOCK_UN, 1, 0, os.SEEK_SET)
        except (OSError, IOError):
            pass


class FileLock(object):
    """안정된 lock 파일 첫 1바이트에 대한 배타 잠금. 파일은 만들기만 하고 지우지 않는다."""

    def __init__(self, path):
        self.path = str(path or "")
        self._handle = None

    def try_acquire(self):
        if not self.path:
            return False
        directory = os.path.dirname(self.path)
        if directory and not os.path.isdir(directory):
            try:
                os.makedirs(directory)
            except OSError:
                pass
        try:
            handle = open(self.path, "a+b")  # 절대 truncate 하지 않는다
        except (OSError, IOError):
            return False
        try:
            locked = _lock_first_byte(handle)
        except Exception:
            locked = False
        if not locked:
            try:
                handle.close()
            except Exception:
                pass
            return False
        self._handle = handle
        return True

    def release(self):
        handle, self._handle = self._handle, None
        if handle is None:
            return
        try:
            _unlock_first_byte(handle)
        finally:
            try:
                handle.close()
            except Exception:
                pass


def _project_lock_path(manifest):
    root = str(manifest.get("manifest_root") or "")
    if not root:
        return ""
    return os.path.join(root, *PROJECT_LOCK_RELATIVE)


def _resolve_context():
    resolve_obj = globals().get("resolve")
    fusion_obj = globals().get("fusion")
    bmd_obj = globals().get("bmd")
    app_obj = globals().get("app")
    if resolve_obj is None and app_obj is not None:
        getter = getattr(app_obj, "GetResolve", None)
        if callable(getter):
            resolve_obj = getter()
    if resolve_obj is None:
        try:
            import DaVinciResolveScript as dvr_script
        except ImportError:
            raise ImporterError("Resolve 내부 스크립팅 환경을 찾을 수 없습니다")
        resolve_obj = dvr_script.scriptapp("Resolve")
        bmd_obj = bmd_obj or dvr_script
    if resolve_obj is None:
        raise ImporterError("현재 실행 중인 Resolve에 연결할 수 없습니다")
    fusion_obj = fusion_obj or resolve_obj.Fusion()
    return resolve_obj, fusion_obj, bmd_obj


def _http_json(method, path, payload=None, bases=None):
    body = None
    headers = {"Accept": "application/json", CAPABILITIES_HEADER: CAPABILITIES}
    if payload is not None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        headers["Content-Type"] = "application/json; charset=utf-8"
    errors = []
    for base in bases or HUB_URLS:
        try:
            request = Request(base + path, data=body, headers=headers)
            if hasattr(request, "method"):
                request.method = method
            else:  # Python 2
                request.get_method = lambda: method
            response = urlopen(request, timeout=5)
            raw = response.read()
            return json.loads(raw.decode("utf-8")) if raw else {}, base
        except HTTPError as exc:
            try:
                detail = exc.read().decode("utf-8", "replace")
            except Exception:
                detail = str(exc)
            errors.append("{0}: HTTP {1} {2}".format(base, exc.code, detail[:200]))
        except (URLError, OSError, ValueError) as exc:
            errors.append("{0}: {1}".format(base, exc))
    raise ImporterError(
        "로컬 MV Hub에 연결할 수 없습니다. MV Hub를 먼저 실행하세요.\n"
        + "\n".join(errors)
    )


def _folder_name(value, fallback):
    cleaned = _UNSAFE_FOLDER_CHARS.sub("_", str(value or "").strip()).strip(" .")
    return cleaned or fallback


def _folder_parts(value):
    parts = []
    for raw in str(value or "").replace("\\", "/").split("/"):
        raw = raw.strip()
        if not raw or raw in (".", ".."):
            continue
        parts.append(_folder_name(raw, "미분류"))
    return parts


def _natural_key(value):
    chunks = []
    for chunk in _NUMBER_CHUNKS.split(str(value or "")):
        if not chunk:
            continue
        chunks.append((1, int(chunk)) if chunk.isdigit() else (0, chunk.lower()))
    return tuple(chunks)


def _identity(value):
    text = unicodedata.normalize("NFC", str(value or ""))
    return text.casefold() if hasattr(text, "casefold") else text.lower()


def _project_labels(manifest):
    current = _folder_name(manifest.get("project_name"), str(manifest.get("project_id") or "프로젝트"))
    labels, seen = [current], {_identity(current)}
    for name in manifest.get("project_former_names") or []:
        label = _folder_name(name, "")
        if label and _identity(label) not in seen:
            labels.append(label)
            seen.add(_identity(label))
    return labels


def _select_project_bin(root, manifest):
    labels = _project_labels(manifest)

    def children(parent):
        values = parent.GetSubFolderList()
        if values is None:
            raise ImporterError("Resolve Bin 목록을 읽지 못했습니다")
        rows = []
        for child in values:
            name = str(child.GetName() or "")
            if not name:
                raise ImporterError("Resolve Bin 이름을 읽지 못했습니다")
            rows.append((child, name, _identity(name)))
        return rows

    def ambiguous(names):
        raise ImporterError("프로젝트 빈이 여러 개라 대상 빈을 정할 수 없습니다: " + ", ".join(names)
                            + ". 이번 전송의 Resolve 빈과 클립은 변경하지 않았습니다.", "project_bin_ambiguous")

    hubs = [row for row in children(root) if row[2] == _identity("MV Hub")]
    if len(hubs) > 1:
        ambiguous([row[1] for row in hubs])
    if not hubs:
        return None, labels[0], []
    identities = {_identity(label) for label in labels}
    found = {}
    for folder, name, identity in children(hubs[0][0]):
        if identity in identities:
            if identity in found:
                ambiguous([found[identity][1], name])
            found[identity] = (folder, name)
    current = found.get(_identity(labels[0]))
    if current:
        old = [name for identity, (_folder, name) in found.items() if identity != _identity(labels[0])]
        warnings = (["현재 이름 빈 MV Hub/{0}를 사용했습니다. 이전 이름 빈 {1}도 남아 있습니다. 기존 빈은 자동으로 합치지 않았습니다.".format(
            current[1], ", ".join("MV Hub/" + name for name in old))] if old else [])
        return current[0], current[1], warnings
    if len(found) > 1:
        ambiguous([name for _folder, name in found.values()])
    if found:
        folder, name = next(iter(found.values()))
        return folder, name, []
    return None, labels[0], []


def _recovery_record_path(folder, project_id, label):
    identity = "/".join((_identity("MV Hub"), _identity(label)))
    key = hashlib.sha256((project_id + "\0" + identity).encode("utf-8")).hexdigest()
    return os.path.join(folder, key + ".json")


def _check_recovery(manifest, project_id):
    raw = str(manifest.get("manifest_root") or "")
    if not raw:
        raise ImporterError("정렬 복구 기록 경로를 확인하지 못했습니다", "rebuild_recovery_pending")
    folder = os.path.join(raw, ".mvhub", "resolve-recovery")
    try:
        names = set(os.listdir(folder))
    except OSError as exc:
        if exc.errno == 2:
            return
        raise ImporterError("Resolve 정렬 복구 기록을 읽지 못했습니다: {0}".format(exc), "rebuild_recovery_pending")
    if any(name.endswith(".json") for name in names) and (not project_id or any(
            os.path.basename(_recovery_record_path(folder, project_id, label)) in names for label in _project_labels(manifest))):
        raise ImporterError("Resolve Bin 정렬 복구 기록이 남아 있습니다. 허브에서 복구를 확인한 뒤 다시 보내세요.", "rebuild_recovery_pending")


def _project_identity(project):
    name = str(project.GetName() or "")
    getter = getattr(project, "GetUniqueId", None)
    try:
        unique_id = str(getter() or "") if callable(getter) else ""
    except Exception:
        unique_id = ""
    return unique_id, name


def _matches_expected_project(manifest, project):
    target = manifest.get("resolve_target") or {}
    expected_id = str(target.get("project_id") or "")
    expected_name = str(target.get("project_name") or "")
    if not expected_id and not expected_name:
        return True, ""
    current_id, current_name = _project_identity(project)
    id_mismatch = bool(expected_id and current_id and expected_id != current_id)
    name_mismatch = bool(
        expected_name
        and (not expected_id or not current_id)
        and expected_name != current_name
    )
    if not id_mismatch and not name_mismatch:
        return True, ""
    return False, "예정 {0} / 현재 {1}".format(
        expected_name or expected_id,
        current_name or current_id or "확인 불가",
    )


def _find_subfolder(parent, name):
    wanted = _identity(name)
    for folder in parent.GetSubFolderList() or []:
        if _identity(folder.GetName()) == wanted:
            return folder
    return None


def _subfolder(media_pool, parent, name):
    existing = _find_subfolder(parent, name)
    if existing is not None:
        return existing
    created = media_pool.AddSubFolder(parent, name)
    if not created:
        raise ImporterError("Media Pool 폴더를 만들 수 없습니다: {0}".format(name))
    return created


# 매핑 드라이브("z:") → UNC 루트 캐시 — resolve_bridge._normal_path 와 같은 규칙.
_DRIVE_UNC_CACHE = {}


def _drive_unc(drive):
    if os.name != "nt" or len(drive) != 2 or drive[1] != ":":
        return None
    key = drive.lower()
    if key in _DRIVE_UNC_CACHE:
        return _DRIVE_UNC_CACHE[key]
    unc = None
    try:
        import ctypes

        buf = ctypes.create_unicode_buffer(1024)
        length = ctypes.c_ulong(len(buf))
        if ctypes.windll.mpr.WNetGetConnectionW(drive, buf, ctypes.byref(length)) == 0:
            unc = buf.value or None
    except Exception:
        unc = None
    _DRIVE_UNC_CACHE[key] = unc
    return unc


def _normal_path(value):
    # Z:↔UNC 표기 통일 — Resolve 클립의 File Path 는 등록 표기를 그대로 돌려주므로,
    # 한쪽만 UNC 면 dedupe 가 어긋나 중복 import·거짓 실패가 난다(resolve_bridge 와 동일 규칙).
    normalized = os.path.normcase(os.path.normpath(os.path.abspath(str(value or ""))))
    drive, rest = os.path.splitdrive(normalized)
    if drive and not drive.startswith("\\\\"):
        unc = _drive_unc(drive)
        if unc:
            normalized = os.path.normcase(os.path.normpath(unc + rest))
    return normalized


def _clip_path(clip):
    try:
        props = clip.GetClipProperty()
        if isinstance(props, dict):
            return str(props.get("File Path") or "")
    except Exception:
        pass
    try:
        return str(clip.GetClipProperty("File Path") or "")
    except Exception:
        return ""


def _clips_by_path(folder):
    result = {}
    for clip in folder.GetClipList() or []:
        path = _clip_path(clip)
        if not path:
            continue
        normalized = _normal_path(path)
        if normalized not in result:
            result[normalized] = clip
    return result


def _existing_paths(folder):
    return set(_clips_by_path(folder))


def _stamp_mvhub_metadata(clip, item, project_id):
    setter = getattr(clip, "SetThirdPartyMetadata", None)
    generation_id = str(item.get("generation_id") or "")
    if not callable(setter) or not generation_id or not project_id:
        return False
    getter = getattr(clip, "GetThirdPartyMetadata", None)
    try:
        raw = getter(MVHUB_METADATA_KEY) if callable(getter) else None
        try:
            old = json.loads(raw) if raw else {}
        except (TypeError, ValueError):
            old = {}
        mark = {"version": 1, "generation_id": generation_id, "project_id": str(project_id)}
        if isinstance(old, dict) and all(old.get(key) == value for key, value in mark.items()):
            mark.update({key: old[key] for key in ("job_id", "staged_by", "item_id") if key in old})
        if item.get("job_id"):
            mark["job_id"] = item["job_id"]
        if old == mark:
            return False
        return bool(setter(MVHUB_METADATA_KEY, json.dumps(mark, separators=(",", ":"))))
    except Exception:
        return False


def _requires_claim(manifest):
    """claim 규약이 필요한 v3 전송인가.

    format 이 비었거나 v2 면 종전대로 처리한다. v3(또는 그 이상)는 허브의 push 워커가
    .lock 으로 소유권을 잡고 실행하므로, 여기서 손대면 이중 드레인이 된다.
    """
    fmt = str(manifest.get("format") or "")
    try:
        version = int(manifest.get("version") or 0)
    except (TypeError, ValueError):
        version = 0
    if fmt and fmt != LEGACY_MANIFEST_FORMAT:
        return True
    return version >= 3


def _ready_items(manifest):
    result = []
    missing = 0
    for item in manifest.get("items") or []:
        if not isinstance(item, dict):
            continue
        if item.get("status") not in ("downloaded", "skipped"):
            continue
        path = str(item.get("local_path") or "")
        if path and os.path.isfile(path):
            result.append(item)
        else:
            missing += 1
    return result, missing


def _post_result(base, manifest, result):
    payload = {
        "project_id": str(manifest.get("project_id") or ""),
        "transfer_id": str(manifest.get("transfer_id") or ""),
        "status": result["status"],
        "total": result["total"],
        "imported": result["imported"],
        "skipped": result["skipped"],
        "error_count": result["error_count"],
        "error": result.get("error"),
        "error_code": result.get("error_code"),
        "warnings": result.get("warnings") or [],
        "target_root": result.get("target_root") or "MV Hub",
    }
    _http_json("POST", "/api/resolve/transfers/manual-result", payload, bases=(base,))


# Resolve 가 이미지 시퀀스로 묶을 수 있는 스틸 확장자.
_STILL_IMAGE_SUFFIXES = (
    ".png", ".jpg", ".jpeg", ".tif", ".tiff", ".exr", ".dpx", ".tga", ".bmp", ".webp",
)


def _is_still_image(path):
    return str(path).lower().endswith(_STILL_IMAGE_SUFFIXES)


def _import_groups(sources):
    """스틸은 한 건씩, 잇달아 있는 영상·오디오는 한 묶음으로 나눈다(원래 순서 유지)."""
    groups = []
    for path in sources:
        if not _is_still_image(path) and groups and not _is_still_image(groups[-1][0]):
            groups[-1].append(path)
        else:
            groups.append([path])
    return groups


def _import_media_items(media_pool, sources):
    """원본을 Media Pool 로 가져온다. 한 묶음이 실패해도 나머지는 계속 넣는다.

    스틸을 한 호출에 같이 넣으면 Resolve 가 번호만 다른 이미지를 이미지 시퀀스로
    합쳐 클립 하나([00-01])로 만든다. clipInfo dict 형식은 실기에서 아무것도
    가져오지 못해(2026-09-02 실측) 쓰지 않는다.
    """
    imported = []
    last_error = None
    for group in _import_groups(sources):
        try:
            clips = media_pool.ImportMedia(list(group))
        except Exception as exc:
            last_error = exc
            continue
        if clips:
            imported.extend(clips)
    if not imported and last_error is not None:
        raise last_error
    return imported


def _import_manifest_items(media_pool, project_folder, manifest, ready, missing_count):
    """전송 하나를 현재 Media Pool 에 가져온다(호출자가 프로젝트 락을 보유한 상태)."""
    result = {
        "status": "failed",
        "total": len(ready) + missing_count,
        "imported": 0,
        "skipped": 0,
        "error_count": missing_count,
        "error": None,
        "metadata_updated": 0,
    }
    grouped = {}
    for item in ready:
        parts = tuple(_folder_parts(item.get("folder_path")))
        grouped.setdefault(parts, []).append(item)

    for parts in sorted(grouped, key=lambda value: tuple(_natural_key(p) for p in value)):
        target = project_folder
        for part in parts:
            target = _subfolder(media_pool, target, part)
        existing = _clips_by_path(target)
        missing = []
        for item in grouped[parts]:
            normalized = _normal_path(item.get("local_path"))
            if normalized in existing:
                result["skipped"] += 1
                if _stamp_mvhub_metadata(existing[normalized], item, manifest.get("project_id")):
                    result["metadata_updated"] += 1
            else:
                missing.append(item)
        if not missing:
            continue
        try:
            if not media_pool.SetCurrentFolder(target):
                raise ImporterError("대상 Media Pool 폴더를 선택할 수 없습니다")
            imported = _import_media_items(
                media_pool, [str(item["local_path"]) for item in missing]
            )
            refresh = getattr(media_pool, "RefreshFolders", None)
            if callable(refresh):
                refresh()
            returned = {}
            if isinstance(imported, (list, tuple)):
                for clip in imported:
                    path = _clip_path(clip)
                    if path:
                        returned[_normal_path(path)] = clip
            current = _clips_by_path(target)
            current.update(returned)
            trust_return_count = (
                isinstance(imported, (list, tuple))
                and len(imported) == len(missing)
                and not returned
            )
            for item in missing:
                normalized = _normal_path(item.get("local_path"))
                if normalized in current or trust_return_count:
                    result["imported"] += 1
                    clip = current.get(normalized)
                    if clip is not None:
                        if _stamp_mvhub_metadata(clip, item, manifest.get("project_id")):
                            result["metadata_updated"] += 1
                else:
                    result["error_count"] += 1
        except Exception as exc:
            result["error_count"] += len(missing)
            result["error"] = str(exc)

    if missing_count:
        missing_error = "원본 파일 없음 {0}개".format(missing_count)
        if result["error"]:
            missing_error += ", " + result["error"]
        result["error"] = missing_error[:1000]
    ok_count = result["imported"] + result["skipped"]
    result["status"] = (
        "complete"
        if result["error_count"] == 0
        else ("partial" if ok_count else "failed")
    )
    return result


def import_pending(resolve_obj):
    response, hub_base = _http_json("GET", "/api/resolve/transfers/pending")
    manifests = response.get("items") or []
    if not manifests:
        return "가져올 준비 완료 원본이 없습니다. 먼저 MV Hub에서 다빈치 보내기를 누르세요."

    # PC 공용 락 → 프로젝트 락 순서로 잡는다(허브 워커와 동일). PC 공용 락은 허브의 데이터
    # 폴더 안이라 여기서 알 수 없어 경로를 물어본다. 구버전 허브(404)면 프로젝트 락만 쓴다.
    machine_lock = FileLock(_machine_lock_path(hub_base))
    if machine_lock.path and not machine_lock.try_acquire():
        return BUSY_MESSAGE
    try:
        return _import_locked(resolve_obj, manifests, hub_base)
    finally:
        machine_lock.release()


def _machine_lock_path(hub_base):
    try:
        locks, _base = _http_json("GET", "/api/resolve/locks", bases=(hub_base,))
    except ImporterError:
        return ""  # 구버전 허브 — 프로젝트 락만으로 진행한다(종전 동작보다 나쁘지 않다)
    return str(locks.get("machine_lock_path") or "")


def _save_import(manager, started, result):
    """저장 실패를 결과에 남기고, 이전 폴더를 복원해도 되는 같은 프로젝트인지 반환한다."""
    same = False
    try:
        current = manager.GetCurrentProject()
        current_id, current_name = _project_identity(current) if current else ("", "")
        started_id, started_name = started
        same = bool(current) and (
            current_id == started_id if current_id and started_id else current_name == started_name
        )
        if same and manager.SaveProject():
            return True
        error = "Resolve 프로젝트 저장 확인 실패" if same else "Resolve 프로젝트가 바뀌어 저장하지 않았습니다"
    except Exception as exc:
        error = "Resolve 프로젝트 저장 확인 실패: {0}".format(exc)
    result.update(status="failed", imported=0, skipped=0, error_count=result["total"],
                  error_code="save_failed", error=error[:1000])
    return same


def _import_locked(resolve_obj, manifests, hub_base):
    manager = resolve_obj.GetProjectManager()
    project = manager.GetCurrentProject() if manager else None
    if project is None:
        raise ImporterError("Resolve에서 가져올 프로젝트를 먼저 여세요")
    started = _project_identity(project)
    media_pool = project.GetMediaPool()
    root = media_pool.GetRootFolder() if media_pool else None
    if root is None:
        raise ImporterError("Resolve Media Pool을 열 수 없습니다")
    previous_folder = media_pool.GetCurrentFolder()
    mutation_started = False

    total_imported = 0
    total_skipped = 0
    total_errors = 0
    same_project = True
    stopped = False
    warnings = []
    for manifest in reversed(manifests):
        if _requires_claim(manifest):
            warnings.append(
                "MV Hub 자동 가져오기가 담당하는 전송은 건너뛰었습니다: {0}".format(
                    manifest.get("transfer_id") or "확인 불가"
                )
            )
            continue
        matches, mismatch = _matches_expected_project(manifest, project)
        if not matches:
            warnings.append("다른 프로젝트 전송은 보류했습니다: {0}".format(mismatch))
            continue
        ready, missing_count = _ready_items(manifest)
        if not ready:
            warnings.append(
                "준비된 원본 파일을 찾지 못해 전송을 보류했습니다: {0}".format(
                    manifest.get("transfer_id") or "확인 불가"
                )
            )
            continue
        # ★Resolve 를 만지기 전에 프로젝트 락을 잡는다. 이 전송이 v2 라도 허브 워커가
        # 같은 Resolve 프로젝트를 동시에 변형할 수 있으므로 배타성은 락으로만 보장된다.
        project_lock = FileLock(_project_lock_path(manifest))
        if project_lock.path and not project_lock.try_acquire():
            warnings.append(
                "MV Hub 자동 가져오기가 사용 중이라 건너뛰었습니다: {0}".format(
                    manifest.get("transfer_id") or "확인 불가"
                )
            )
            continue
        try:
            try:
                project_folder, label, selected_warnings = _select_project_bin(root, manifest)
                _check_recovery(manifest, started[0])
            except Exception as exc:
                total = len(ready) + missing_count
                result = {"status": "failed", "total": total, "imported": 0, "skipped": 0,
                          "error_count": total, "metadata_updated": 0, "error": str(exc),
                          "error_code": getattr(exc, "code", "resolve_error"), "warnings": []}
                warnings.append(str(exc))
            else:
                mutation_started = True
                if project_folder is None:
                    hub = _subfolder(media_pool, root, "MV Hub")
                    project_folder = _subfolder(media_pool, hub, label)
                result = _import_manifest_items(media_pool, project_folder, manifest, ready, missing_count)
                result.update(warnings=selected_warnings, target_root="MV Hub/" + label)
                warnings.extend(selected_warnings)
                # 다른 전송에서 저장하지 못한 클립도 기존 클립으로 보인다.
                if result["imported"] or result["skipped"] or result["metadata_updated"]:
                    same_project = _save_import(manager, started, result)
                    if result.get("error_code") == "save_failed":
                        stopped = True
                        warnings.append(result["error"])
            total_imported += result["imported"]
            total_skipped += result["skipped"]
            total_errors += result["error_count"]
            try:
                _post_result(hub_base, manifest, result)
            except Exception as exc:
                warnings.append("완료 기록 실패: {0}".format(exc))
        finally:
            project_lock.release()
        if stopped:
            break

    if same_project and mutation_started and previous_folder is not None:
        try:
            media_pool.SetCurrentFolder(previous_folder)
        except Exception:
            pass
    message = "가져오기 {0}: 새 원본 {1}개, 기존 {2}개".format(
        "중단" if stopped else "완료", total_imported, total_skipped
    )
    if total_errors:
        message += ", 실패 {0}개".format(total_errors)
    if warnings:
        message += "\n" + "\n".join(warnings)
    return message


def _show_message(fusion_obj, bmd_obj, text):
    print("MV Hub Importer: {0}".format(text))
    if fusion_obj is None or bmd_obj is None:
        return
    try:
        ui = fusion_obj.UIManager
        dispatcher = bmd_obj.UIDispatcher(ui)
        window = dispatcher.AddWindow(
            {
                "ID": WINDOW_ID,
                "Geometry": [320, 220, 620, 180],
                "WindowTitle": "MV Hub Importer {0}".format(PLUGIN_VERSION),
            },
            ui.VGroup(
                {"Spacing": 10},
                [
                    ui.Label({"Text": str(text), "WordWrap": True}),
                    ui.Button({"ID": "Close", "Text": "확인"}),
                ],
            ),
        )

        def close(_event):
            dispatcher.ExitLoop()

        window.On[WINDOW_ID].Close = close
        window.On["Close"].Clicked = close
        window.Show()
        dispatcher.RunLoop()
        window.Hide()
    except Exception as exc:
        print("MV Hub Importer dialog unavailable: {0}".format(exc))


def main():
    resolve_obj = fusion_obj = bmd_obj = None
    try:
        resolve_obj, fusion_obj, bmd_obj = _resolve_context()
        message = import_pending(resolve_obj)
    except Exception as exc:
        message = "가져오기 실패: {0}".format(exc)
    _show_message(fusion_obj, bmd_obj, message)


if __name__ == "__main__" or "resolve" in globals() or "app" in globals():
    main()
