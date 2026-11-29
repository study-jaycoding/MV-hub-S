"""워크스페이스 컨텍스트의 저장·전송 규격.

Higgsfield 생성 결과에는 workspace id가 포함되지 않으므로, 생성 요청/동기화가 알고 있는
컨텍스트를 별도 메타데이터로 보존한다. 레거시 데이터는 추측하지 않고 unknown으로 둔다.
"""

from __future__ import annotations

from typing import Any, Mapping


WORKSPACE_SCOPES = frozenset({"team", "personal", "unknown"})
UNKNOWN_WORKSPACE = {"scope": "unknown", "id": None, "name": None}


def normalize_workspace_context(value: Any = None) -> dict[str, str | None]:
    """dict/Pydantic/DB 형태를 정규화한 ``{scope,id,name}``으로 반환한다.

    team은 비어 있지 않은 id가 반드시 필요하다. 불완전하거나 알 수 없는 입력은 기존 결과를
    잘못된 워크스페이스로 분류하지 않도록 unknown으로 축소한다.
    """
    if value is None:
        return dict(UNKNOWN_WORKSPACE)
    if hasattr(value, "model_dump"):
        value = value.model_dump()
    if not isinstance(value, Mapping):
        return dict(UNKNOWN_WORKSPACE)

    # 키 출처로 형식을 판별한다: API 형식({scope,id,name}) vs DB 평면 형식(workspace_*).
    # 프로젝트 행·공유 번들 generation 처럼 자기 자신의 id/name 을 가진 엔티티 dict 가
    # 평면 형식으로 들어올 때, 엔티티 id 를 워크스페이스 id 로 오인하지 않기 위한 분기다
    # (섞어 읽으면 프로젝트 UUID·job_id 가 workspace_id 로 저장되는 오염이 생긴다).
    # fail closed: "scope" 키가 있으면 그 형식으로만 읽고, 비어 있어도 평면 형식으로 폴백하지 않는다.
    if "scope" in value:
        scope = str(value.get("scope") or "unknown").strip().lower()
        workspace_id = value.get("id")
        workspace_name = value.get("name")
    elif "workspace_scope" in value:
        scope = str(value.get("workspace_scope") or "unknown").strip().lower()
        workspace_id = value.get("workspace_id")
        workspace_name = value.get("workspace_name")
    else:
        return dict(UNKNOWN_WORKSPACE)
    workspace_id = str(workspace_id).strip() if workspace_id is not None else None
    workspace_name = str(workspace_name).strip() if workspace_name is not None else None
    workspace_id = workspace_id or None
    workspace_name = workspace_name or None

    if scope not in WORKSPACE_SCOPES:
        return dict(UNKNOWN_WORKSPACE)
    if scope == "team":
        if not workspace_id:
            return dict(UNKNOWN_WORKSPACE)
        return {"scope": "team", "id": workspace_id, "name": workspace_name}
    if scope == "personal":
        return {"scope": "personal", "id": None, "name": workspace_name}
    return dict(UNKNOWN_WORKSPACE)


def workspace_columns(value: Any = None) -> tuple[str, str | None, str | None]:
    """DB의 ``workspace_scope, workspace_id, workspace_name`` 순서로 반환한다."""
    context = normalize_workspace_context(value)
    return context["scope"], context["id"], context["name"]


def require_matching_project_workspace(pid: str, workspace, *, get_project, allow_unknown=False) -> None:
    """공용 프로젝트–실행 공간 검사. 옛 Comfy 요청의 unknown은 불일치로 추정하지 않는다."""
    from fastapi import HTTPException

    project = get_project(pid)
    if not project:
        raise HTTPException(400, "없는 프로젝트에는 생성할 수 없습니다")
    context = normalize_workspace_context(workspace)
    if project.get("workspace_scope") != "team" or (allow_unknown and context["scope"] == "unknown"):
        return
    if context["scope"] != "team" or context["id"] != project.get("workspace_id"):
        raise HTTPException(409, "현재 워크스페이스와 프로젝트 워크스페이스가 다릅니다",
                            headers={"X-MVHub-Submission": "not-started"})


def validated_team_workspace(workspace, account_email: str, *, auth_enabled: bool,
                             list_workspace_registry, get_registry_workspace):
    """Higgsfield와 Comfy가 공유하는 팀 등록부 검사. unknown 정책은 호출자가 정한다."""
    from fastapi import HTTPException

    if workspace.scope != "team":
        return workspace
    registered = (next((item for item in list_workspace_registry(account_email, available_only=True)
                        if item.get("id") == workspace.id), None) if auth_enabled
                  else get_registry_workspace(workspace.id))
    official_name = str((registered or {}).get("name") or "").strip()
    if official_name:
        return workspace.model_copy(update={"name": official_name})
    if not auth_enabled and workspace.name:
        return workspace
    raise HTTPException(409, "현재 계정에서 워크스페이스 이름을 확인할 수 없습니다 — 에이전트 동기화 후 다시 시도하세요",
                        headers={"X-MVHub-Submission": "not-started"})
