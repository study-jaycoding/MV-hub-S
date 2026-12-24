"""캔버스의 Comfy·KT가 같은 SET 경로, 태그와 프로젝트 쓰기 권한을 확인한다."""
import re

from fastapi import HTTPException

from .. import rbac, repo
from ..workspace_context import require_matching_project_workspace


def set_destination(project_id, folder_path, tags) -> dict:
    # clean_folder_path는 잘못된 경로도 바꾸므로, 목적지가 바뀌기 전에 원문을 검사한다.
    if folder_path is not None:
        if (not isinstance(folder_path, str) or len(folder_path) > 255
                or any(ord(char) < 32 or ord(char) == 127 for char in folder_path)):
            raise HTTPException(400, "folder_path 형식이 아닙니다")
        folder_path = folder_path.strip()
        if (folder_path.startswith(("/", "\\")) or re.match(r"^[A-Za-z]:", folder_path)
                or any(part.strip() in (".", "..") for part in folder_path.replace("\\", "/").split("/"))):
            raise HTTPException(400, "folder_path는 상대 폴더여야 합니다")
        from ..repo._common import clean_folder_path
        normalized = re.sub(r"/+", "/", folder_path.replace("\\", "/")).rstrip("/") or None
        if clean_folder_path(folder_path) != normalized:
            raise HTTPException(400, "folder_path 정규화로 목적지가 바뀝니다")
        folder_path = normalized
    if not isinstance(tags, list) or len(tags) > 100 or any(
            not isinstance(tag, str) or len(tag) > 100
            or any(ord(char) < 32 or ord(char) == 127 for char in tag) for tag in tags):
        raise HTTPException(400, "tags는 100개 이하의 문자열 목록이어야 합니다(각 100자 이하)")
    unique, seen = [], set()
    for tag in tags:
        tag = tag.strip()
        if tag and tag.lower() not in seen:
            seen.add(tag.lower())
            unique.append(tag)
    return {"project_id": project_id, "folder_path": folder_path, "tags": unique}


def require_set_destination(destination: dict, workspace, auth_enabled, request, require_project_role) -> None:
    pid = destination.get("project_id")
    if not pid:
        return
    if not repo.get_project(pid):
        raise HTTPException(404, "프로젝트를 찾을 수 없습니다")
    if auth_enabled:
        if request is None:
            raise HTTPException(403, "프로젝트 저장 권한을 확인할 수 없습니다")
        require_project_role(request, pid, rbac.CREATOR, rbac.SUPERVISOR, rbac.PROJECT_MANAGER)
    if destination.get("project_from_set") is not False:
        require_matching_project_workspace(pid, workspace, get_project=repo.get_project, allow_unknown=True)
