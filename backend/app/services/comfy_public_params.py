"""Comfy metadata copies at public boundaries; never change the local record."""
from __future__ import annotations

from copy import deepcopy
import ipaddress
import json
import os
import re
from urllib.parse import urlsplit

from ..config import AUTH_ENABLED
from .comfy_workflow import IMAGE_CLASSES, VIDEO_FILE_CLASSES, VIDEO_PATH_CLASSES, VIDEO_FIELD_CANDIDATES

_LOCATIONS = {"file_path", "original_file_path", "source_file_path", "source_url", "name",
              "local_location_id", "target_project_id", "path", "server_location"}
_SECRETS = {"key", "apikey", "token", "accesstoken", "refreshtoken", "authtoken", "password",
            "secret", "clientsecret", "authorization", "cookie", "credential", "credentials"}


def shared_server_metadata():
    # shared_connection.is_shared_team_server와 같은 규칙 — 그쪽을 import하면 repo 순환.
    return AUTH_ENABLED and os.environ.get("CONTENT_HUB_NO_PROXY", "").lower() not in {"1", "true", "yes", "on"}


def public_marker(value):
    """Only a versioned, shaped marker can identify an already redacted copy."""
    return (isinstance(value, dict) and type(value.get("v")) is int and value["v"] == 1
            and value.get("redacted") is True and type(value.get("rerun_blocked")) is bool
            and isinstance(value.get("redacted_slots"), list)
            and all(isinstance(slot, dict) and isinstance(slot.get("node_id"), str)
                    and isinstance(slot.get("field"), str) and slot.get("kind") in {"input", "provenance"}
                    for slot in value["redacted_slots"]))


def is_comfy_metadata(params, *, is_comfy=False):
    return is_comfy or (isinstance(params, dict) and (
        "comfy_workflow" in params or "comfy_input_provenance" in params or public_marker(params.get("comfy_public"))))


def _public_url(value):
    if isinstance(value, str) and re.fullmatch(r"(?:asset-sync:|/api/asset-sync/files/)[0-9a-f]{32}", value):
        return True
    if not isinstance(value, str) or not value.startswith(("http://", "https://")):
        return False
    try:
        host = urlsplit(value).hostname
        if not host or host.lower() == "localhost":
            return False
        try:
            return ipaddress.ip_address(host).is_global
        except ValueError:
            return True
    except ValueError:
        return False


def public_comfy_copy(params, references=None, *, is_comfy=False):
    """Return (params, references), classifying file slots rather than arbitrary text."""
    result, refs = deepcopy(params), deepcopy(references)
    if not is_comfy_metadata(result, is_comfy=is_comfy):
        return result, refs
    if not isinstance(result, dict):
        result = {}
    previous = result.get("comfy_public")
    previous = previous if public_marker(previous) else {}
    slots = {(s["node_id"], s["field"], s["kind"]) for s in previous.get("redacted_slots", [])}
    changed = bool(previous)
    unparsed = previous.get("reason") == "unparsed"
    unparsed |= is_comfy and "comfy_workflow" not in result and "comfy_input_provenance" not in result and not previous
    workflow = result.get("comfy_workflow")
    string_workflow = isinstance(workflow, str)
    if string_workflow:
        try:
            workflow = json.loads(workflow)
        except (ValueError, TypeError):
            workflow = None
    original_workflow = deepcopy(workflow)
    if "comfy_workflow" in result:
        unparsed |= not (isinstance(workflow, dict) and bool(workflow) and all(
            isinstance(node, dict) and isinstance(node.get("class_type"), str)
            and isinstance(node.get("inputs"), dict) for node in workflow.values()))
    evidence = result.get("comfy_input_provenance", [])
    if not isinstance(evidence, list) or any(not isinstance(row, dict) for row in evidence):
        unparsed = True
        evidence = []
    media_slots = set()
    if isinstance(workflow, dict) and not unparsed:
        for node_id, node in workflow.items():
            cls, inputs = node["class_type"], node["inputs"]
            fields = (["image"] if cls in IMAGE_CLASSES else ["audio"] if cls == "LoadAudio"
                      else [f for f in VIDEO_FIELD_CANDIDATES if f in inputs]
                      if cls in VIDEO_FILE_CLASSES | VIDEO_PATH_CLASSES else [])
            media_slots.update((str(node_id), field) for field in fields)
    for key in ("comfy_input_slots", "comfy_unverified_input_slots"):
        raw = result.get(key, [])
        if isinstance(raw, dict):
            raw = [dict(slot, type=kind.removesuffix("_slots")) for kind, group in raw.items()
                   if kind in {"image_slots", "video_slots", "audio_slots"} and isinstance(group, list)
                   for slot in group if isinstance(slot, dict)]
        if isinstance(raw, list):
            media_slots.update((s["node_id"], s["field"]) for s in raw if isinstance(s, dict)
                               and str(s.get("type", "")).lower() in {"image", "video", "audio"}
                               and isinstance(s.get("node_id"), str) and isinstance(s.get("field"), str))
    for row in evidence:
        slot = row.get("slot")
        if isinstance(slot, dict) and isinstance(slot.get("node_id"), str) and isinstance(slot.get("field"), str):
            if str(row.get("type", "")).lower() in {"image", "video", "audio"}:
                media_slots.add((slot["node_id"], slot["field"]))
            if any(row.get(key) for key in _LOCATIONS):
                slots.add((slot["node_id"], slot["field"], "provenance"))
    if unparsed:
        result = {key: value for key, value in result.items() if not key.startswith("comfy_") and "|" not in key}
        changed = True
    else:
        for node_id, field in sorted(media_slots):
            inputs = workflow.get(node_id, {}).get("inputs", {}) if isinstance(workflow, dict) else {}
            for mapping, key in ((inputs, field), (result, f"{node_id}|{field}")):
                value = mapping.get(key)
                # Wires and structured values describe binding, not a file location.
                if value not in (None, "") and not isinstance(value, (list, dict)):
                    mapping[key] = ""
                    slots.add((node_id, field, "input"))
                    changed = True
        if "comfy_workflow" in result:
            result["comfy_workflow"] = workflow

    def clean(value, *, location=False):
        nonlocal changed
        if isinstance(value, dict):
            output = {}
            for key, item in value.items():
                if location and key in _LOCATIONS:
                    changed |= bool(item)
                    continue
                wire = (isinstance(item, list) and len(item) == 2 and isinstance(workflow, dict)
                        and isinstance(item[0], (str, int)) and str(item[0]) in workflow
                        and type(item[1]) is int and item[1] >= 0)
                if not wire and re.sub(r"[^a-z0-9]", "", str(key).split("|", 1)[-1].lower()) in _SECRETS:
                    changed |= item != "<redacted>"
                    output[key] = "<redacted>"
                elif key == "comfy_workflow" and isinstance(item, dict):
                    output[key] = {node_id: clean(node) for node_id, node in item.items()}
                else:
                    output[key] = clean(item, location=location or key == "comfy_input_provenance")
            return output
        if isinstance(value, list):
            return [clean(item, location=location) for item in value]
        return value

    result = clean(result)
    if string_workflow and not unparsed:
        result["comfy_workflow"] = (params["comfy_workflow"] if result["comfy_workflow"] == original_workflow
                                    else json.dumps(result["comfy_workflow"], ensure_ascii=False))
    for row in refs or []:
        if not isinstance(row, dict):
            continue
        for key in ("file_path", "source", "source_url", "thumbnail_path", "share_url", "local_location_id", "target_project_id"):
            if row.get(key) and (key not in {"file_path", "source_url", "thumbnail_path", "share_url"} or not _public_url(row[key])):
                row[key] = ""
                changed = True
    if changed:
        result["comfy_public"] = {
            "v": 1, "redacted": True,
            "rerun_blocked": unparsed or any(kind == "input" for _, _, kind in slots) or previous.get("rerun_blocked", False),
            "redacted_slots": [{"node_id": node, "field": field, "kind": kind} for node, field, kind in sorted(slots)],
            **({"reason": "unparsed"} if unparsed else {}),
        }
    return result, refs


def require_public_command(command, *, is_comfy=False):
    """A frozen command may be refused, never rewritten under its existing hash."""
    if command.get("command_kind") != "publish_bundle":
        return
    item = command.get("parameters", {}).get("item", {})
    generation = item.get("generation", {})
    params, refs = public_comfy_copy(generation.get("params"), item.get("references"),
                                    is_comfy=is_comfy or generation.get("generator") == "comfy")
    if params != generation.get("params") or refs != item.get("references"):
        from fastapi import HTTPException
        raise HTTPException(409, "comfy_public_republish_required")
