"""계정별 프로젝트 이름 반영과 수동 Assets 이름 보호."""

from .. import active_account, config, repo
from ..config import DEFAULT_WORKER_ID
from ..db import get_connection
from ..services import asset_mounts
from .asset_graph_owner import owner_for as graph_notes_owner


def manual_names(owner: str) -> tuple[str, ...]:
    mounts = asset_mounts.load(asset_mounts.mounts_file())
    if not mounts:
        return ()
    with get_connection() as conn:
        restored = asset_mounts.restore_state(conn) is not None
    return tuple(m["name"] for m in mounts
                 if restored or m.get("owner", "") in (owner, "", DEFAULT_WORKER_ID))


def cache_projects(projects: list[dict], owner: str) -> dict[str, str]:
    with active_account.pinned_account_scope() as key:
        # 그래프 노트는 로컬 전용이고 계정 신원으로 저장된다 — 요청자(로컬 'me')가 아니라 노트 주인 것을 옮긴다
        notes_owner = None if config.AUTH_ENABLED else graph_notes_owner(key)
        return repo.cache_projects(projects, owner_uid=owner, notes_owner_uid=notes_owner,
                                   manual_names=manual_names(owner))


def preserve_name(name: str, owner: str) -> bool:
    return name not in {"imports", "captures", "imp/cap"} and name in manual_names(owner)


def asset_name(name: str, owner: str, *, local: bool = True) -> str:
    preserve = local and preserve_name(name, owner)
    with get_connection() as conn:
        return repo.asset_project_name(conn, name, preserve_name=preserve)


def allowed_mount(state: dict | None, mount: dict, owner: str) -> bool:
    """현재 복원 세대에서 같은 ID·같은 물리 경로의 옛 확인만 이어받는다."""
    if asset_mounts.allowed(state, mount["name"], mount["path"]):
        return True
    if not state or state.get("invalid") or not mount.get("project_id"):
        return False
    manual = manual_names(owner)
    if mount["name"] in manual:
        return False
    with get_connection() as conn:
        for pair in state["confirmed"]:
            if pair["name"] in manual:
                continue
            project = repo.resolve_project_name(conn, pair["name"])
            if (project and project["id"] == mount["project_id"]
                    and asset_mounts.normalized_path(pair["path"]) == asset_mounts.normalized_path(mount["path"])):
                return True
    return False
