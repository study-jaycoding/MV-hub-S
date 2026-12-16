"""관리 창의 MV Board 후보 검사·공개. 실제 호출은 UI 작업 스레드에서 한다."""
from functools import lru_cache
import importlib.util
import os
from pathlib import Path

from . import release


@lru_cache(maxsize=4)
def updater(root):
    path = Path(root) / "tools/mvboard_update.py"
    spec = importlib.util.spec_from_file_location("console_mvboard_update", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def destination(inst):
    override = os.environ.get("MVHUB_MVBOARD_SOURCE")
    value = override or release.release_source(inst)
    problem = release.source_problem(value)
    if problem:
        raise ValueError(problem)
    return Path(value) if override else Path(value) / "mvboard"


def view(inst):
    result = {"source": "", "rows": [], "token": None, "previous": None, "error": ""}
    try:
        target = destination(inst)
        result["source"] = str(target)
        result.update(updater(inst.root).publication_view(target))
    except (OSError, ValueError) as exc:
        result["error"] = str(exc)
    return result


def publish(inst, selected, snapshot, by, rollback=False, before_commit=None):
    target = destination(inst)
    if str(target) != snapshot.get("source"):
        raise ValueError("게시 위치가 바뀌었습니다. 목록을 다시 확인하세요")
    if snapshot.get("error"):
        raise ValueError("공개 기준을 먼저 확인하세요")
    def check():
        if str(destination(inst)) != snapshot.get("source"):
            raise ValueError("게시 위치가 바뀌었습니다. 목록을 다시 확인하세요")
        if before_commit:
            before_commit()
    return updater(inst.root).publish(target, selected, snapshot.get("token"), by, rollback, check)
