"""Share command acceptance: authority, CAS, mutation and receipt on one connection."""
import json
import copy
from ..db import get_connection
from ..repo import resolve_usage, share_commands as commands
from ..repo.share import FinalGenerationUnpublishError, GenerationHoldStateError, ShareProjectRequired


class ShareCommandError(ValueError):
    def __init__(self, reason):
        self.reason = reason
        super().__init__(reason)


def inspect_state(load_actor, target):
    with get_connection() as conn:
        conn.execute("BEGIN")
        actor = load_actor(conn)
        gen = commands.state(conn, target)
        if not gen:
            raise ShareCommandError("generation_missing")
        actor.authorize(gen)
        return {**commands.public_state(gen), "db_generation": commands.database_generation(conn)}


def execute(load_actor, command, publication=None, *, changes=None):
    digest = commands.request_hash(command)
    with get_connection() as conn:
        conn.execute("BEGIN IMMEDIATE")
        actor = load_actor(conn)
        gen = commands.state(conn, command["target_id"])
        previous = commands.receipt(conn, actor.actor_id, command["operation_id"])
        if previous:
            previous_gen = commands.state(conn, previous["target_id"])
            if previous_gen is None:
                raise ShareCommandError("generation_missing")
            actor.authorize(previous_gen)
            if previous["request_hash"] != digest:
                raise ShareCommandError("operation_id_request_mismatch")
            return {"protocol": "share-command-v1", "receipt": json.loads(previous["result_json"]),
                    "current": commands.public_state(previous_gen), "replayed": True}
        if not gen and publication is None:
            raise ShareCommandError("generation_missing")
        expected_target = gen["id"] if gen else None
        if gen is None:
            gen = {**command["parameters"]["item"]["generation"], "id": command["target_id"], "share_revision": 0}
        if (gen.get("workspace_scope") or "unknown") != command["workspace_scope"] or gen.get("workspace_id") != command["workspace_id"]:
            raise ShareCommandError("workspace_changed")
        if publication is None:
            actor.authorize(gen, command["command_kind"])
        if command.get("db_generation") is not None and command["db_generation"] != commands.database_generation(conn):
            raise ShareCommandError("share_database_generation_changed")
        if gen["share_revision"] != command["expected_revision"]:
            raise ShareCommandError("share_revision_conflict")
        if gen.get("deleted_at") or gen["status"] != "done":
            raise ShareCommandError("generation_not_ready")
        if command["command_kind"] in {"edit_finalize", "edit_release"}:
            params = command["parameters"]
            folder = (gen.get("folder_path") or "").strip().strip("/")
            if gen.get("project_id") != params["project_id"] or folder != params["folder_path"]:
                raise ShareCommandError("edit_scope_changed")
            if not gen["shared"] or gen["is_held"]:
                raise ShareCommandError("edit_not_eligible")
            if command["command_kind"] == "edit_release":
                other = commands.state(conn, params["replacement_id"])
                pid = params["project_id"]
                if (not gen["is_final"] or gen["id"] != params["generation_id"] or not folder
                        or not other or other["id"] != params["replacement_id"] or other["id"] == gen["id"]
                        or other["project_id"] != pid or (other["folder_path"] or "").strip().strip("/") != folder
                        or not other["shared"] or not other["is_final"] or other["is_held"]
                        or other["deleted_at"] or other["status"] != "done"
                        or resolve_usage.edit_usage_uncertain(conn, pid)
                        or resolve_usage.used_in_team(conn, pid, gen["id"])):
                    raise ShareCommandError("edit_replacement_changed")
                actor.authorize(other)
        skipped_deleted: list[str] = []
        accepted = set()
        try:
            import_result = None
            if publication is None:
                commands.apply(conn, gen, command, actor.shared_by, actor.finalizer)
            else:
                from ..repo import share as share_repo
                worker_id, shared_by, _, author_uids = publication
                if actor.author_uids is not None and actor.author_uids != author_uids:
                    raise ShareCommandError("publication_actor_changed")
                def validate_target(actual_target):
                    if actual_target != expected_target:
                        raise ShareCommandError("generation_identity_changed")
                with share_repo.collect_skipped_deleted() as skipped_deleted:
                    import_result = share_repo._import_bundle_item(
                        conn, copy.deepcopy(command["parameters"]["item"]), worker_id, shared_by,
                        actor.final_actor, author_uids, validate_target=validate_target, changes=accepted)
                if import_result in {"blocked", "skipped"}:
                    raise ShareCommandError("publish_blocked")
                if "final_project" in command["parameters"]:
                    # 최종 지정의 앞 단계 — 서버에 더 새로운 위치가 있으면 거기 남는다. 그 자리에서 최종이 거절될 사람이면 공유까지 되돌린다.
                    merged = commands.state(conn, gen["id"])
                    if merged is None or (merged["project_id"] or "") != command["parameters"]["final_project"]:
                        raise ShareCommandError("publish_blocked")
                    actor.authorize(merged, "finalize")
        except (FinalGenerationUnpublishError, GenerationHoldStateError, ShareProjectRequired) as exc:
            raise ShareCommandError(str(exc)) from exc
        result = commands.public_state(commands.state(conn, gen["id"]))
        if publication is None and (gen["shared"] or result["shared"]) and any(
            gen[key] != result[key] for key in ("shared", "is_final", "is_held", "final_by")
        ):
            accepted.add("team_changed")
        if command["command_kind"] == "edit_finalize":
            result["changed"] = not bool(gen["is_final"])
        if import_result is not None:
            result["import_result"] = import_result
        if skipped_deleted:  # 영수증에 '삭제로 건너뜀'(C2) — 재전송도 같은 영수증을 돌려받는다
            result["skipped_deleted"] = skipped_deleted
        result.update(operation_id=command["operation_id"], request_hash=digest, result_code="ok", state="completed")
        commands.complete(conn, actor.actor_id, command, digest, result)
        response = {"protocol": "share-command-v1", "receipt": result, "current": commands.public_state(commands.state(conn, gen["id"])), "replayed": False}
    if changes is not None:
        changes.update(accepted)
    return response
