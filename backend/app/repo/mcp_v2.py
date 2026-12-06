"""Persistent local MCP grants, immutable plans and explicit canvas attachments."""
from __future__ import annotations

import json
import threading
from uuid import uuid4

from ..db import get_connection


registration_lock = threading.RLock()


def link_key(owner, email, name):
    return f"mcp_agent_link:{owner}:{email}:{name}"


def link_state(owner, email, name):
    with get_connection() as conn:
        row = conn.execute("SELECT value FROM app_setting WHERE key=?", (link_key(owner, email, name),)).fetchone()
    if not row:
        return None
    try:
        value = json.loads(row[0])
        if value["state"] in ("linked", "off", "retry") and isinstance(value["id"], str):
            return value
    except (ValueError, TypeError, KeyError):
        pass
    return {"state": "off", "id": ""}  # Unknown state must never enable automatic issuance.


def set_link_state(owner, email, name, state, client_id):
    with get_connection() as conn:
        conn.execute("INSERT INTO app_setting(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                     (link_key(owner, email, name), encode({"state": state, "id": client_id})))


def valid_client(row, owner, email, password_stamp, hub_id):
    return (not row["revoked_at"] and row["owner_uid"] == owner and row["account_email"] == email
            and row["password_stamp"] == password_stamp and row["hub_id"] == hub_id)


def revoke_explicit(client_id, owner, email, password_stamp, hub_id):
    with registration_lock, get_connection() as conn:
        conn.execute("BEGIN IMMEDIATE")
        try:
            row = conn.execute("SELECT * FROM mcp_client WHERE id=? AND owner_uid=? AND account_email=?",
                               (client_id, owner, email)).fetchone()
            if row and not row["revoked_at"]:
                conn.execute("UPDATE mcp_client SET revoked_at=datetime('now') WHERE id=?", (client_id,))
                remaining = conn.execute("SELECT * FROM mcp_client WHERE owner_uid=? AND account_email=? AND name=?",
                                         (owner, email, row["name"])).fetchall()
                if row["name"] in ("claude", "codex") and not any(valid_client(r, owner, email, password_stamp, hub_id) for r in remaining):
                    conn.execute("INSERT INTO app_setting(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                                 (link_key(owner, email, row["name"]), encode({"state": "off", "id": client_id})))
            conn.execute("COMMIT")
        except Exception:
            conn.execute("ROLLBACK")
            raise
    return row is not None


def encode(value):
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=False)


def create_client(secret_hash, hub_id, owner, account, password_stamp, workspace, name, can_execute):
    client_id = str(uuid4())
    # Ask Agent 칸 연결은 실행권을 가질 수 없다 — 부르는 쪽이 실수로 켜도 여기서 끈다(실행은 사람의 [실행] 단추만).
    can_execute = bool(can_execute) and name != "agent_panel"
    with get_connection() as conn:
        conn.execute(
            "INSERT INTO mcp_client(id,secret_hash,hub_id,owner_uid,account_email,password_stamp,workspace,name,can_execute) "
            "VALUES(?,?,?,?,?,?,?,?,?)",
            (client_id, secret_hash, hub_id, owner, account, password_stamp, encode(workspace), name, int(can_execute)),
        )
    return client_id


def client_for_secret(secret_hash):
    with get_connection() as conn:
        row = conn.execute("SELECT * FROM mcp_client WHERE secret_hash=?", (secret_hash,)).fetchone()
    return dict(row) if row else None


def client_by_id(client_id):
    with get_connection() as conn:
        row = conn.execute("SELECT * FROM mcp_client WHERE id=?", (client_id,)).fetchone()
    return dict(row) if row else None


def touch_client(client_id):
    with get_connection() as conn:
        conn.execute("UPDATE mcp_client SET last_seen_at=datetime('now') WHERE id=?", (client_id,))


def list_clients(owner, email):
    with get_connection() as conn:
        rows = conn.execute(
            "SELECT id,name,workspace,can_execute,last_seen_at,revoked_at FROM mcp_client "
            "WHERE owner_uid=? AND account_email=? ORDER BY created_at DESC", (owner, email),
        ).fetchall()
    return [{**dict(row), "workspace": json.loads(row["workspace"]), "can_execute": bool(row["can_execute"])} for row in rows]


def revoke(client_id, owner, email):
    with get_connection() as conn:
        return bool(conn.execute(
            "UPDATE mcp_client SET revoked_at=COALESCE(revoked_at,datetime('now')) "
            "WHERE id=? AND owner_uid=? AND account_email=?", (client_id, owner, email),
        ).rowcount)


def revoke_account(email):
    with get_connection() as conn:
        conn.execute("UPDATE mcp_client SET revoked_at=COALESCE(revoked_at,datetime('now')) WHERE account_email=?", (email,))


def revoke_replaced_clients(client_id, owner, email, name):
    """같은 이름의 앞 연결을 회수하고 **실제로 회수한 id** 를 돌려준다 — 그 연결의 프로필 파일만 지우게(Codex 리뷰 P2 ⑤)."""
    where = "id<>? AND owner_uid=? AND account_email=? AND name=? AND revoked_at IS NULL"
    params = (client_id, owner, email, name)
    with get_connection() as conn:
        conn.execute("BEGIN IMMEDIATE")
        try:
            ids = [row["id"] for row in conn.execute(f"SELECT id FROM mcp_client WHERE {where}", params).fetchall()]
            conn.execute(f"UPDATE mcp_client SET revoked_at=datetime('now') WHERE {where}", params)
            conn.execute("COMMIT")
        except Exception:
            conn.execute("ROLLBACK")
            raise
    return ids


def save_reference(client, source, version, reference):
    """같은 연결·자료·판의 핸들은 그대로 돌려준다 — 같은 조회마다 새 줄이 쌓였다(Codex 리뷰 P2 ⑤). 계획이 쓰는 핸들은 지우지 않는다."""
    values = (client["id"], encode(source), version, encode(reference))
    with get_connection() as conn:
        conn.execute("BEGIN IMMEDIATE")
        try:
            row = conn.execute("SELECT id FROM mcp_reference WHERE client_id=? AND source=? AND version=? AND reference=?",
                               values).fetchone()
            reference_id = row["id"] if row else str(uuid4())
            if not row:
                conn.execute("INSERT INTO mcp_reference(id,client_id,source,version,reference) VALUES(?,?,?,?,?)",
                             (reference_id, *values))
            conn.execute("COMMIT")
        except Exception:
            conn.execute("ROLLBACK")
            raise
    return reference_id


def get_reference(client, reference_id):
    with get_connection() as conn:
        row = conn.execute("SELECT * FROM mcp_reference WHERE id=? AND client_id=?", (reference_id, client["id"])).fetchone()
    if not row:
        return None
    return {**dict(row), "source": json.loads(row["source"]), "reference": json.loads(row["reference"])}


def _grant_allows(client, workspace):
    grant = json.loads(client["workspace"])
    return workspace.get("scope") in ("personal", "team") and (
        grant.get("scope") == "account" or (grant.get("scope"), grant.get("id")) == (workspace.get("scope"), workspace.get("id")))


def create_plan(client, title, items, workspace=None):
    workspace = workspace if workspace is not None else json.loads(client["workspace"])
    if not _grant_allows(client, workspace):
        raise ValueError("A plan requires an authorized concrete workspace")
    plan_id = str(uuid4())
    for item in items:
        item.update(idempotency_key=str(uuid4()), state="pending", generation_id=None)
    with get_connection() as conn:
        conn.execute(
            "INSERT INTO mcp_generation_plan(id,client_id,owner_uid,account_email,workspace,title,items) VALUES(?,?,?,?,?,?,?)",
            (plan_id, client["id"], client["owner_uid"], client["account_email"], encode(workspace), title, encode(items)),
        )
    return get_plan(client, plan_id)


def restored_reference(account_email, client_id, plan_id):
    """폐기된 연결을 되살리지 않는 로컬 확인. 같은 계정·바인딩 연결·계획만 읽는다."""
    result = {"plan_id": plan_id, "status": "missing", "generations": []}
    with get_connection() as conn:
        row = conn.execute("SELECT workspace,items FROM mcp_generation_plan WHERE id=? AND client_id=? AND account_email=?",
                           (plan_id, client_id, account_email)).fetchone()
        if row is None:
            return result
        result["status"] = "available"
        workspace, items = json.loads(row["workspace"]), json.loads(row["items"])
        for index, item in enumerate(items):
            generation_id = item.get("generation_id")
            if not generation_id:
                continue
            state = "unchecked"
            if index < 100 and workspace.get("scope") == "personal":
                found = conn.execute("SELECT 1 FROM generation WHERE id=? AND workspace_scope='personal'", (generation_id,)).fetchone()
                state = "available" if found else "missing"
            result["generations"].append({"id": generation_id, "status": state})
    return result


def get_plan(client, plan_id):
    with get_connection() as conn:
        row = conn.execute(
            "SELECT * FROM mcp_generation_plan WHERE id=? AND client_id=? AND owner_uid=? AND account_email=?",
            (plan_id, client["id"], client["owner_uid"], client["account_email"]),
        ).fetchone()
        if not row:
            return None
        result = dict(row)
        result["workspace"] = json.loads(row["workspace"])
        if not _grant_allows(client, result["workspace"]):
            return None
        result["items"] = json.loads(row["items"])
        # A crash after local enqueue cannot cause automatic paid re-submission.
        for item in result["items"]:
            queued = conn.execute(
                "SELECT r.gen_id,r.status,g.status AS generation_status FROM gen_request r "
                "LEFT JOIN generation g ON g.id=r.gen_id WHERE r.account_email=? AND r.idempotency_key=?",
                (client["account_email"], item["idempotency_key"]),
            ).fetchone()
            if queued:
                item["generation_id"] = queued["gen_id"]
                item["queue_status"] = queued["status"]
                item["generation_status"] = queued["generation_status"]
                item["state"] = "uncertain" if queued["status"] == "preparing" else "submitted"
        # 큐가 모든 항목의 접수를 확인했으면 '주의'로 남은 계획도 '제출됨'으로 보인다(표시만 — 저장값·planned 로 되돌리기 없음, Codex 리뷰 ④)
        if result["status"] == "attention" and result["items"] and all(item.get("state") == "submitted" for item in result["items"]):
            result["status"] = "submitted"
    return result


_recovered_dbs: set[str] = set()
_recover_lock = threading.Lock()


def recover_interrupted_plans(db_key: str) -> None:
    """이 허브 프로세스가 이 계정 DB 를 처음 볼 때 한 번 — 앞 프로세스가 실행하다 죽어 'executing' 으로 남은 계획을 '주의'로,
    보내던('submitting') 항목은 '불명확'으로 바꾼다(접수됐을 수 있다 — 자동 재제출 없음). 남겨 두면 영원히 실행 중으로 보였다(Codex 리뷰 P2 ④).
    매 init_db 가 아니라 프로세스당 한 번이다 — 이 프로세스의 실행은 반드시 이 뒤에 시작하므로 살아 있는 실행을 건드리지 않는다.
    같은 DB 를 쓰는 허브가 하나라는 현행 운영 조건에 기댄다."""
    with _recover_lock:
        if db_key in _recovered_dbs:
            return
        with get_connection() as conn:
            for row in conn.execute("SELECT id, items FROM mcp_generation_plan WHERE status='executing'").fetchall():
                items = json.loads(row["items"])
                for item in items:
                    if item.get("state") == "submitting":
                        item.update(state="uncertain", error="허브가 실행 중에 멈췄습니다. 접수 여부를 get_plan으로 확인하세요.")
                conn.execute("UPDATE mcp_generation_plan SET items=?, status='attention' WHERE id=? AND status='executing'",
                             (encode(items), row["id"]))
        _recovered_dbs.add(db_key)


def claim_plan(client, plan_id, workspace=None):
    workspace = workspace if workspace is not None else json.loads(client["workspace"])
    if not _grant_allows(client, workspace):
        return False
    with get_connection() as conn:
        return bool(conn.execute(
            "UPDATE mcp_generation_plan SET status='executing' WHERE id=? AND client_id=? "
            "AND owner_uid=? AND account_email=? AND workspace=? AND status='planned'",
            (plan_id, client["id"], client["owner_uid"], client["account_email"], encode(workspace)),
        ).rowcount)


def update_plan(plan_id, items, status):
    with get_connection() as conn:
        conn.execute("UPDATE mcp_generation_plan SET items=?,status=? WHERE id=?", (encode(items), status, plan_id))


# JavaScript String.prototype.trim 이 자르는 글자(공백 + 줄바꿈 + BOM) — Python str.strip() 과 집합이 달라(BOM·\x1c-\x1f·\x85) 앱과 판정이 갈렸다(독립 리뷰 P2)
_JS_TRIM = "\t\n\v\f\r                  　﻿"


def scene_workspace_id(value):
    """씬에 지정된 팀 공간 id — 앱 normalizeSceneWorkspace 와 같은 규칙(dict 이고 id 가 JS trim 뒤 빈칸 아닌 글자). 아니면 지정 없음(None)."""
    if isinstance(value, dict) and isinstance(value.get("id"), str) and value["id"].strip(_JS_TRIM):
        return value["id"].strip(_JS_TRIM)
    return None


def scene_fits_workspace(data, workspace):
    """이 공간의 계획 결과를 놓을 수 있는 씬인가 — 지정 없음은 어느 공간이나(앱 탭 줄과 같게), 지정은 그 팀만(MVAgent_화면읽기 3-2)."""
    try:
        scene = json.loads(data)
    except (ValueError, TypeError):
        return False
    if not isinstance(scene, dict):
        return False
    assigned = scene_workspace_id(scene.get("workspace"))
    return assigned is None or (workspace.get("scope") == "team" and assigned == workspace.get("id"))


def page_parent_id(scene):
    if any(isinstance(scene.get(key), (dict, list)) or bool(scene.get(key)) for key in ("recoveredFrom", "backupForkOf", "localNotebookCopy")):
        return None
    relation = scene.get("pageOf")
    parent = relation.get("parentId") if isinstance(relation, dict) else None
    # Match readStoredScene's isSafeId: exclude Object.prototype property names.
    unsafe = {"__proto__", "constructor", "__defineGetter__", "__defineSetter__", "hasOwnProperty",
              "__lookupGetter__", "__lookupSetter__", "isPrototypeOf", "propertyIsEnumerable",
              "toString", "toLocaleString", "valueOf"}
    return parent if isinstance(parent, str) and parent and parent not in unsafe else None


def scene_is_trashed(scenes, scene_id):
    seen = set()
    current = scenes.get(scene_id)
    while isinstance(current, dict) and scene_id not in seen:
        if any(key in current for key in ("trashedAt", "trashBatch", "trashRoot")):
            return True
        seen.add(scene_id)
        scene_id = page_parent_id(current)
        current = scenes.get(scene_id)
    return False


def page_relation(scenes, scene_id):
    """Return effective parent and problem; callers supply one owner/project bucket."""
    scene = scenes.get(scene_id)
    if not isinstance(scene, dict):
        return None, None
    parent_id = page_parent_id(scene)
    assigned = scene_workspace_id(scene.get("workspace"))
    seen, mismatch = {scene_id}, False
    current = scene
    while page_parent_id(current):
        parent = page_parent_id(current)
        if parent in seen:
            return None, "cycle"
        seen.add(parent)
        current = scenes.get(parent)
        if not isinstance(current, dict):
            return None, "missing"
        mismatch |= assigned != scene_workspace_id(current.get("workspace"))
    return parent_id, "workspace" if mismatch else None


def page_scene_bucket(rows):
    result = {}
    for row in rows:
        try:
            value = json.loads(row["data"])
            if isinstance(value, dict):
                result[row["scene_id"]] = value
        except (ValueError, TypeError):
            continue
    return result


def add_canvas_task(client, plan_id, scene_id, generation_ids, workspace=None):
    workspace = workspace if workspace is not None else json.loads(client["workspace"])
    if not _grant_allows(client, workspace):
        raise ValueError("A canvas task requires the plan workspace")
    task_id = str(uuid4())
    with get_connection() as conn:
        # 씬이 아직 있는지·그 공간에 놓을 수 있는지를 같은 쓰기 잠금 안에서 다시 본다 — 라우터의 목록 확인 직후 씬이 지워지거나
        #  다른 팀으로 지정되면 거둘 수 없는(또는 엉뚱한 공간의) 작업이 남았다(Codex 리뷰 P2 ⑥ · 화면 읽기 설계 리뷰 P1)
        conn.execute("BEGIN IMMEDIATE")
        try:
            scene = conn.execute("SELECT data FROM scene_backup WHERE owner_uid=? AND project_id='' AND scene_id=? AND deleted_at IS NULL",
                                 (client["owner_uid"], scene_id)).fetchone()
            if scene is None or not scene_fits_workspace(scene["data"], workspace):
                raise LookupError("scene is gone or not in this workspace")
            bucket = page_scene_bucket([{"scene_id": scene_id, "data": scene["data"]}])
            current_id = scene_id
            while current_id in bucket:
                parent_id = page_parent_id(bucket[current_id])
                if not parent_id or parent_id in bucket:
                    break
                parent = conn.execute(
                    "SELECT scene_id,data FROM scene_backup WHERE owner_uid=? AND project_id='' AND scene_id=? AND deleted_at IS NULL",
                    (client["owner_uid"], parent_id)).fetchone()
                if parent is None:
                    break
                bucket.update(page_scene_bucket([parent]))
                current_id = parent_id
            if scene_is_trashed(bucket, scene_id):
                raise LookupError("scene is gone or not in this workspace")
            if page_relation(bucket, scene_id)[1]:
                raise LookupError("page relation is invalid")
            conn.execute(
                "INSERT INTO mcp_canvas_task(id,plan_id,owner_uid,account_email,workspace,scene_id,generation_ids) VALUES(?,?,?,?,?,?,?) "
                "ON CONFLICT(plan_id,scene_id) DO UPDATE SET id=excluded.id,status='pending',cancel_reason=NULL,generation_ids=excluded.generation_ids "
                "WHERE mcp_canvas_task.status='cancelled'",
                (task_id, plan_id, client["owner_uid"], client["account_email"], encode(workspace), scene_id, encode(generation_ids)),
            )
            row = conn.execute("SELECT * FROM mcp_canvas_task WHERE plan_id=? AND scene_id=?", (plan_id, scene_id)).fetchone()
            conn.execute("COMMIT")
        except Exception:
            conn.execute("ROLLBACK")
            raise
    return _task(row)


def _task(row):
    return {key: json.loads(row[key]) if key in ("workspace", "generation_ids") else row[key]
            for key in ("id", "scene_id", "workspace", "generation_ids", "status")}


def canvas_tasks(owner, email, workspace):
    with get_connection() as conn:
        rows = conn.execute(
            "SELECT * FROM mcp_canvas_task WHERE owner_uid=? AND account_email=? "
            "AND json_extract(workspace,'$.scope')=? AND COALESCE(json_extract(workspace,'$.id'),'')=? "
            "AND status='pending' ORDER BY created_at",
            (owner, email, workspace["scope"], workspace.get("id") or ""),
        ).fetchall()
    return [_task(row) for row in rows]


def has_canvas_tasks(owner, email, workspace):
    with get_connection() as conn:
        return conn.execute(
            "SELECT 1 FROM mcp_canvas_task WHERE owner_uid=? AND account_email=? "
            "AND json_extract(workspace,'$.scope')=? AND COALESCE(json_extract(workspace,'$.id'),'')=? "
            "AND status='pending' LIMIT 1",
            (owner, email, workspace["scope"], workspace.get("id") or ""),
        ).fetchone() is not None


def complete_canvas_task(task_id, owner, email, workspace):
    with get_connection() as conn:
        from .. import config
        from ..services.scene_writer import enabled, WriterConflict
        from .scene_notebook import started
        conn.execute('BEGIN IMMEDIATE')
        if not config.AUTH_ENABLED and (enabled() or started(conn, owner)):
            raise WriterConflict('scene_upload_required')
        return bool(conn.execute(
            "UPDATE mcp_canvas_task SET status='done' WHERE id=? AND owner_uid=? AND account_email=? "
            "AND json_extract(workspace,'$.scope')=? AND COALESCE(json_extract(workspace,'$.id'),'')=? "
            "AND status IN ('pending','done')",
            (task_id, owner, email, workspace["scope"], workspace.get("id") or ""),
        ).rowcount)


def cancel_canvas_task(task_id, owner, email, workspace):
    with get_connection() as conn:
        return bool(conn.execute(
            "UPDATE mcp_canvas_task SET status='cancelled' WHERE id=? AND owner_uid=? AND account_email=? "
            "AND json_extract(workspace,'$.scope')=? AND COALESCE(json_extract(workspace,'$.id'),'')=? "
            "AND status IN ('pending','cancelled')",
            (task_id, owner, email, workspace["scope"], workspace.get("id") or ""),
        ).rowcount)
