"""테스트 공통 설정.

CONTENT_HUB_DB_POOL=0: 테스트에서는 스레드별 커넥션 풀을 끈다.

이유(Windows 플레이크 근본 원인): 풀은 스레드-로컬이라 flush_pool() 이 호출 스레드
것만 닫는다. TestClient 의 sync 핸들러는 anyio 워커 스레드에서 돌며 임시 DB 로의
풀 커넥션을 쥐는데, 클라이언트 종료 시 워커 스레드는 비동기로 죽어 커넥션 해제가
GC 타이밍에 달려 있다. tearDown 의 TemporaryDirectory.cleanup() 이 그보다 먼저
돌면 Windows 파일 잠금(PermissionError)으로 매번 다른 테스트가 무작위 실패했다.
풀을 끄면 요청마다 커넥션을 열고 즉시 닫으므로 정리 시점에 잠금이 남지 않는다.
(운영 동작 무변경 — 풀은 CONTENT_HUB_DB_POOL 기본값 1 로 운영에서 계속 켜져 있다.)
"""

import atexit
import os
import pathlib
import re
import shutil
import sys
import tempfile
import time
import types
from collections import Counter
from unittest.mock import NonCallableMock

import pytest


@pytest.fixture(autouse=True)
def block_live_comfy_usage(monkeypatch):
    """No live usage HTTP, and no initial thread may outlive its test database."""
    from app.services import comfy_usage
    from app.usecases import comfy_usage as usage_flow
    from app.routers import comfy
    originals = {"object_info": comfy._usage_object_info, "schedule_initial": usage_flow.schedule_initial}
    blocked_attempts = []

    def blocked(*args, **kwargs):
        blocked_attempts.append(True)
        raise AssertionError("Live Comfy usage API is disabled in tests")

    monkeypatch.setattr(comfy_usage, "_open", blocked)
    monkeypatch.setattr(usage_flow, "schedule_initial", lambda *args, **kwargs: None)
    monkeypatch.setattr(comfy, "_usage_object_info", lambda target: {})
    yield originals
    assert not blocked_attempts, "A test attempted live Comfy usage HTTP (even if its worker caught the error)"


@pytest.fixture(autouse=True)
def block_live_slack(monkeypatch):
    """No test may accidentally send a real Slack request, including lifespan workers."""
    from app.services import slack_client
    original = slack_client._slack_api
    def blocked(*args, **kwargs):
        raise AssertionError('Live Slack API is disabled in tests')
    monkeypatch.setattr(slack_client, '_slack_api', blocked)
    return original

@pytest.fixture(autouse=True)
def resolve_children_isolated_in_tests(monkeypatch):
    """Resolve 자식 실행의 시험 격리.

    · 제품의 변경 문 이름(Local\\MVHub_Resolve_Mutation)을 시험이 쥐지 않는다 — 실행 중인 실제 앱과 서로 막지 않게 시험 프로세스마다의 이름으로 바꾼다.
    · resolve_status_runner 의 자식 실행은 subprocess.run 으로 보낸다 — 기존 시험이 subprocess.run 대역으로 자식을 흉내 낸다.
      호출마다의 Job(win_job.run_in_job)은 그것을 직접 부르는 시험(test_resolve_mutation_gate)이 본다.
    """
    import subprocess
    from app.services import resolve_status_runner, win_job
    monkeypatch.setattr(win_job, 'RESOLVE_MUTATION_MUTEX', f'Local\\MVHub_Test_Mutation_{os.getpid()}')

    def plain(args, *, input_text=None, timeout=None, kill_on_close=True, **popen):
        return subprocess.run(args, check=False, capture_output=True, input=input_text, timeout=timeout, **popen)

    monkeypatch.setattr(resolve_status_runner, 'run_in_job', plain)
    # 라이브러리 연결 자동화는 시험에서 자식 프로세스로 띄우지 않는다 — 진짜 자식은 실제 Resolve 창을 다루는 PowerShell 을 돌린다.
    # 기존 시험이 _run_automation 을 대역으로 바꿔 쓰므로, 그 함수를 같은 프로세스에서 부른다(부를 때의 값 — 대역이 적용된다).
    from app.services import resolve_library_dialog
    monkeypatch.setattr(resolve_library_dialog, '_run_automation_exclusively',
                        lambda path, name: resolve_library_dialog._run_automation(path, name))


# 격리 — 부모(셸·배포 게이트·도구)가 넘긴 CONTENT_HUB_* 는 **전부 버리고** 시험용 값만 다시 짠다.
# config·app.db 가 import 시점에 값을 굳히므로 어떤 테스트 모듈보다 먼저(conftest 로드 시점에) 한다.
#
# 2026-09-19 에는 "비어 있을 때만 기본값, 명시값은 존중"이었다. 그런데 경로·주소를 담는 변수가 DATA 말고도 많아
# (DB·MEDIA·ASSETS_DIR·BACKUP_DIR·MANAGE·SHARED_URL·WORKER_BACKUP_* …) 셸에 실제 값이 하나라도 남아 있으면
# 시험이 실제 데이터·운영 공유 서버에 닿을 수 있었다 — 실제 폴더 가드(test_pytest_isolation_defaults)는 일반
# 시험이라 수집·초기화보다 늦다(Codex P0, 2026-09-22). DATA 를 실제 backend/data 로 두면 DATA_DIR 파생 경로
# (active.json 계정 포인터·manage_hub.db·cost_cache_v2.json·device_identity.json)의 실제 토큰으로 proxying()
# 이 성립해 시험 요청이 운영 서버로 중계된다. 이름은 대소문자를 가리지 않는다(Windows env).
# 시험 안의 monkeypatch·patch.dict 는 이 뒤라 영향이 없다(프록시 모드를 시험하는 곳은 스스로 "0" 을 넣는다).
# ★보장 범위는 pytest 수집 경로뿐이다 — conftest 보다 먼저 app 을 import 하는 외부 플러그인(-p)과
#  직접 실행하는 도구(tools/*.py, tests/*_mutation_check.py)는 각자 env 를 고정한다.
# ponytail: 바깥 env 를 일부러 쓰는 탈출구는 없다 — 쓰는 시험이 생기면 그 시험 안에서 넣는다.
# pytest-xdist 는 쓰지 않는 전제다(워커들이 이 임시 DATA 하나를 물려받아 공유한다 — 종전의 실제 폴더 공유와 같다).
for _key in [k for k in os.environ if k.upper().startswith("CONTENT_HUB_")
             or k.upper() in {"MVHUB_OPEN_LINK", "MVHUB_REGISTER_LINK"}]:
    del os.environ[_key]

_data_root = tempfile.mkdtemp(prefix="mvhub-pytest-data-")
os.environ.update({
    "CONTENT_HUB_DB_POOL": "0",  # 맨 위 독스트링의 '스레드별 커넥션 풀' 설명
    "CONTENT_HUB_NO_PROXY": "1",
    "CONTENT_HUB_DATA": _data_root,
    "CONTENT_HUB_EXTERNAL_RECOVERY": "0",  # 기본 "1" 이면 앱 기동이 CLI 신원 캡처 등 바깥 동작을 시도한다
    "CONTENT_HUB_SCENE_WRITER": "0",  # 시험 격리는 명시적으로 끔 — 공책 시험만 스스로 켠다(로컬 허브 운영 기본은 켬)
})


def _remove_data_root():
    # 아래 TemporaryDirectory 정리와 같은 재시도 정책. 끝내 못 지우면 경고만 남기고
    # 시험 결과는 바꾸지 않는다(임시 폴더 잔존은 시험 실패가 아니다).
    for _attempt in range(10):
        try:
            shutil.rmtree(_data_root)
            return
        except FileNotFoundError:
            return
        except OSError:
            time.sleep(0.2)
    # ASCII 로만 쓴다 - 종료 시점의 stderr 인코딩을 믿지 않는다(cp949 콘솔·파일 리다이렉트).
    print(f"[conftest] could not remove temp data dir: {_data_root!r}", file=sys.stderr)


atexit.register(_remove_data_root)

# 실제 레이아웃처럼 db/ 를 미리 둔다 — 기본 DB 를 바로 여는 시험(test_generation_media_cache)이 폴더 부재로 깨지지 않게.
os.makedirs(os.path.join(os.environ["CONTENT_HUB_DATA"], "db"), exist_ok=True)
# media/ 도 미리 둔다 — 없으면 app.main 이 옛 backend/media(사용자 결과물)를 이 임시 폴더로 옮기고, 끝날 때 함께 지워진다(config.migrate_storage_layout).
os.makedirs(os.path.join(os.environ["CONTENT_HUB_DATA"], "media"), exist_ok=True)

# TemporaryDirectory 정리에 짧은 재시도를 더한다.
#
# 풀을 꺼도 남는 잔여 플레이크: 임시 폴더 삭제 순간에 백그라운드 스레드의 순간적
# 커넥션이나 Windows Defender/검색 인덱서가 방금 만든 DB 파일을 잠깐 열고 있으면
# rmtree 가 PermissionError / WinError 145(디렉터리가 비어 있지 않음)로 실패한다.
# 일시 잠금은 수백 ms 안에 풀리므로 재시도로 흡수한다. 총 2초를 넘겨도 안 풀리는
# 잠금은 진짜 누수(닫지 않은 핸들)이므로 그대로 실패시켜 은폐하지 않는다.
_orig_td_cleanup = tempfile.TemporaryDirectory.cleanup


def _cleanup_with_retry(self):
    last_exc = None
    for attempt in range(10):
        try:
            _orig_td_cleanup(self)
            return
        except OSError as exc:
            last_exc = exc
            time.sleep(0.2)
    raise last_exc


tempfile.TemporaryDirectory.cleanup = _cleanup_with_retry

# 뒷정리 검사 — 시험 파일 하나가 끝났을 때(모듈·클래스 fixture 까지 정리된 뒤) 공통 상태가 시작할 때와 같은지 본다.
#
# 앞 시험이 남긴 값은 뒤 시험을 엉뚱한 자리에서 깨뜨리거나, 거꾸로 우연히 통과하게 만든다. 나눠 돌리면(tools/run_backend_tests.py)
# 그런 영향이 보이지 않으므로 남긴 파일을 그 자리에서 실패시킨다. 파일 단위라 모듈·클래스 fixture 가 일부러 유지하는 값은 걸리지 않는다.
# 세션 범위 fixture 가 유지하는 값은 일부러 잡는다 — 다음 파일들이 정말로 그 값을 받는다(지금 그런 fixture 는 없다).
# app 모듈의 함수·클래스·상수를 다른 것으로 바꿔 끼운 채 끝난 것도 본다. 그 모듈이 스스로 `global` 로 바꾸는 이름은 정상 동작이라 뺀다.
# 못 보는 것: 캐시 같은 가변 값의 속, `global` 로 바뀌는 이름, 남은 스레드·핸들, sys.path 에 저장소 안 폴더가 더해진 것(도구를 처음 불러올 때
# 스스로 더한다) — 이것들은 가끔 돌리는 한 줄 전체가 본다.
#
# app.main 을 미리 불러온다(+1.3초): 시험이 설정을 잠깐 바꾼 채 처음 불러오면 그 값이 모듈에 굳는다. 전체를 한 줄로 돌릴 때는 수집이 먼저
# 불러와 드러나지 않지만, 파일 몇 개만 돌리면 test_mcp_reference_import(로그인 켬) 뒤의 test_ws_ghost_collection 이 실패했다(2026-12-27).
# 위의 환경 격리보다 먼저 부르면 실제 자료 폴더를 쓴다 — 자리를 옮기지 않는다.
import app.main  # noqa: E402,F401

_REPO = os.path.normcase(os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))))
_MISSING = object()
_watch = {"file": None, "start": None, "seen": {}, "imports": {}}
_GLOBAL = re.compile(r"^[ \t]+global[ \t]+([^#\n]+)", re.M)
_rebinds = {}  # 모듈 파일 → 스스로 바꾸는 이름


def _own_names(module):
    file = getattr(module, "__file__", None) or ""
    if file not in _rebinds:
        source = ""
        if file.endswith(".py"):
            with open(file, encoding="utf-8") as code:
                source = code.read()
        _rebinds[file] = {name.strip() for line in _GLOBAL.findall(source) for name in line.split(",")}
    return _rebinds[file]


def _shared_state():
    now = {f"환경 변수 {k}": v for k, v in os.environ.items() if k != "PYTEST_CURRENT_TEST"}
    now["현재 폴더"] = os.getcwd()
    for name, module in list(sys.modules.items()):
        if name == "app" or name.startswith("app."):
            real = getattr(getattr(module, "__spec__", None), "name", None) == name  # 손으로 심은 것은 없거나 이름이 다르다
            now[f"{'모듈' if real else '가짜 모듈'} {name}"] = module
            values = list(getattr(module, "__dict__", {}).items())
            now.update((f"남은 대역 {name}.{k}", v) for k, v in values if isinstance(v, NonCallableMock))
            if real:
                own = _own_names(module)
                now.update((f"값 {name}.{k}", v) for k, v in values if k not in own and not k.startswith("__"))
    return now, list(sys.path)


def _same(old, new):
    """같은 물건이거나 같은 기본값 — 남의 비교 함수는 부르지 않는다."""
    if old is new:
        return True
    if type(old) is not type(new):
        return False
    if type(old) is tuple:
        return len(old) == len(new) and all(map(_same, old, new))
    return (type(old) in (str, bytes, int, float) or isinstance(old, pathlib.PurePath)) and old == new


def _leftovers(start, end):
    """달라진 것의 이름만 — 환경 변수의 값은 적지 않는다."""
    (before, path), (after, path_now) = start, end
    left = []
    for key in before.keys() | after.keys():
        old, new = before.get(key, _MISSING), after.get(key, _MISSING)
        if key.startswith("값 "):
            fresh = "모듈 " + key[2:].rpartition(".")[0] not in before  # 처음 불러온 모듈의 값은 누수가 아니다. 하위 모듈이 부모에 붙는 것도
            if not (_same(old, new) or old is _MISSING and (fresh or isinstance(new, types.ModuleType))):
                left.append(key)
        elif old is not new and (old != new) and (old is not _MISSING or not key.startswith("모듈 ")):  # 처음 불러온 모듈은 누수가 아니다
            left.append(key)
    rest, added = iter(path_now), Counter(path_now) - Counter(path)
    outside = [p for p in added if not (os.path.normcase(os.path.abspath(p)) + os.sep).startswith(_REPO + os.sep)]
    if outside or not all(p in rest for p in path):
        left.append(f"sys.path {outside or '(있던 것이 빠지거나 순서가 바뀜)'}")
    return sorted(left)


@pytest.hookimpl(wrapper=True)
def pytest_make_collect_report(collector):
    """시험 파일을 불러오는 순간 맨 위 줄이 바꾼 것 — pytest 는 모든 파일을 먼저 불러오므로 시험이 시작될 때는 이미 섞여 있다."""
    if not isinstance(collector, pytest.Module):
        return (yield)
    start = _shared_state()
    report = yield
    _watch["imports"][collector.path] = _leftovers(start, _shared_state())
    return report


@pytest.hookimpl(wrapper=True, tryfirst=True)
def pytest_runtest_setup(item):
    if _watch["file"] != item.path:
        _watch.update(file=item.path, start=_shared_state(), seen={})
    return (yield)


@pytest.hookimpl(wrapper=True, tryfirst=True)
def pytest_runtest_teardown(item, nextitem):
    result = yield
    left = _leftovers(_watch["start"], _shared_state())
    _watch["seen"] = {key: _watch["seen"].get(key, item.name) for key in left}
    if nextitem is None or nextitem.path != item.path:
        lines = [f"{key} — {first} 뒤부터" for key, first in _watch["seen"].items()]
        lines += [f"{key} — 파일을 불러올 때" for key in _watch["imports"].pop(item.path, ())]
        if lines:
            pytest.fail("이 시험 파일이 공통 상태를 되돌리지 않고 끝났다(뒤 시험에 영향을 준다):\n  " + "\n  ".join(lines), pytrace=False)
    return result


def pytest_sessionfinish(session):
    """시험이 하나도 돌지 않은 파일이 불러올 때 바꾼 것 — 위에서 말할 자리가 없었던 것만 남아 있다."""
    for path, left in _watch["imports"].items():
        if left:
            print(f"\n{path.name}: 시험 파일을 불러올 때 공통 상태를 바꿨다 — {', '.join(left)}", file=sys.stderr)
            session.exitstatus = pytest.ExitCode.TESTS_FAILED
