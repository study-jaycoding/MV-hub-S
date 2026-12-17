"""이 PC의 CLI 계정으로 MCP에서 현재 선택한 공간의 참가자만 읽는다."""
from __future__ import annotations

import asyncio
import re

from ..emailnorm import norm_email
from ..repo.hf_roster_sync import valid_member_email
from . import cli_bridge, higgsfield_history

# 실제 소유자 줄은 'Owner · No group', 대기가 없으면 머리는 '21 members' 뿐이다(12-18 실측).
_META = re.compile(r'(Owner|Admin|Member)(?:\s*·\s*(?:(?:“([^”]+)”|"([^"]+)")\s+user group|No group))?')
_COUNT = re.compile(r"(\d{1,4}) (members?)(?:\s*·\s*(\d{1,4}) pending)?")
_INVALID = "힉스필드 명단 형식을 확인할 수 없습니다."


class MembersError(Exception):
    def __init__(self, message: str = _INVALID, code: str = "invalid"):
        super().__init__(message)
        self.code = code


async def _call(token: str, name: str, request_id: int) -> dict:
    payload = {"jsonrpc": "2.0", "id": request_id, "method": "tools/call",
               "params": {"name": name, "arguments": {}}}
    try:
        data = await asyncio.to_thread(higgsfield_history._post, token, payload, 30.0)
    except Exception:
        raise MembersError("힉스필드에 연결하지 못했습니다. CLI 로그인을 확인해 주세요.", "unavailable") from None
    result = data.get("result") if isinstance(data, dict) and "error" not in data else None
    structured = result.get("structuredContent") if isinstance(result, dict) and not result.get("isError") else None
    if not isinstance(structured, dict) or structured.get("error"):
        raise MembersError("힉스필드에서 정보를 읽지 못했습니다.", "rpc")
    return structured


def _selected(data: dict) -> dict:
    rows = data.get("workspaces", data.get("items"))
    if not isinstance(rows, list) or not all(isinstance(row, dict) for row in rows):
        raise MembersError()
    selected = [row for row in rows if row.get("is_selected") is True]
    if len(selected) != 1 or not all(isinstance(selected[0].get(k), str) and selected[0][k].strip()
                                     for k in ("id", "name")):
        raise MembersError("힉스필드 MCP에서 선택한 워크스페이스를 확인해 주세요.", "selection")
    return {key: selected[0][key].strip() for key in ("id", "name")}


def _label(tag):
    return tag.get("label") if isinstance(tag, dict) else tag


def parse_card(card: dict) -> dict:
    blocks = card.get("blocks") if isinstance(card, dict) else None
    if not isinstance(blocks, list) or not all(isinstance(b, dict) for b in blocks):
        raise MembersError()
    lists = [b.get("people") for b in blocks if b.get("type") == "people"]
    if len(lists) != 1 or not isinstance(lists[0], list) or not 1 <= len(lists[0]) <= 500:
        raise MembersError()
    members, seen = [], set()
    caller = None
    for row in lists[0]:
        if not isinstance(row, dict) or not isinstance(row.get("email"), str) or not isinstance(row.get("meta"), str):
            raise MembersError()
        email = norm_email(row["email"])
        if not valid_member_email(email) or email in seen:
            raise MembersError()
        seen.add(email)
        match = _META.fullmatch(row["meta"].strip())
        if not match:
            raise MembersError()
        role, curly, straight = match.groups()
        group = (curly or straight or "").strip()
        if (curly or straight) and (not group or len(group) > 64 or not group.isprintable()):
            raise MembersError()
        you = row.get("you", False)
        if not isinstance(you, bool) or (you and caller):
            raise MembersError()
        if you:
            caller = role
        label = _label(row.get("tag"))
        if label not in ("Active", "Pending", None):
            raise MembersError()
        members.append({"email": email, "hf_role": role, "hf_status": label.lower() if label else None,
                        "group_name": group or None, "you": you})

    caller_ok = caller in ("Owner", "Admin")
    # 일반 멤버에게는 상태가 보이지 않는다. 관리자 응답에서 상태가 빠지면 추정하지 않는다.
    if caller_ok and any(m["hf_status"] is None for m in members):
        raise MembersError()
    tag = _label(card.get("tag"))
    counts = _COUNT.fullmatch(tag.strip()) if isinstance(tag, str) else None
    complete = False
    if counts and (counts.group(2) == "member") == (counts.group(1) == "1"):  # 단수는 1명일 때만
        active, pending = int(counts.group(1)), int(counts.group(3) or 0)
        if caller_ok:  # 관리자 응답은 머리 수가 줄마다의 상태 수와 맞아야 전체 명단이다
            complete = (active == sum(m["hf_status"] == "active" for m in members)
                        and pending == sum(m["hf_status"] == "pending" for m in members))
        else:
            complete = active + pending == len(members)
    return {"members": members, "caller_role": caller, "caller_ok": caller_ok, "complete": complete}


async def read_members() -> dict:
    try:
        token = await cli_bridge.get_auth_token()
    except Exception:
        raise MembersError("힉스필드 CLI 로그인을 확인해 주세요.", "login") from None
    before = _selected(await _call(token, "list_workspaces", 1))
    data = await _call(token, "workspace_members", 2)
    after = _selected(await _call(token, "list_workspaces", 3))
    if before["id"] != after["id"]:
        raise MembersError("조회 중 힉스필드 선택 공간이 바뀌었습니다. 다시 맞춰 주세요.", "changed")
    return {"workspace_id": before["id"], "selected_workspace": after, **parse_card(data.get("workspace_card"))}
