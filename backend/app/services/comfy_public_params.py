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
        parsed = urlsplit(value)
        host = parsed.hostname
        if not host or parsed.username is not None or parsed.password is not None:
            return False
        try:
            return ipaddress.ip_address(host).is_global
        except ValueError:
            return False
    except ValueError:
        return False


def public_comfy_copy(params, references=None, *, is_comfy=False):
    """Return (params, references), classifying file slots rather than arbitrary text."""
    if not is_comfy_metadata(params, is_comfy=is_comfy):
        return params, references
    result, refs = deepcopy(params), deepcopy(references)
    if not isinstance(result, dict):
        result = {}
    previous = result.get("comfy_public")
    previous = previous if public_marker(previous) else {}
    slots = {(s["node_id"], s["field"], s["kind"]) for s in previous.get("redacted_slots", [])}
    for key, value in list(result.items()):
        if "|" in key and isinstance(value, str) and value and (*key.split("|", 1), "input") in slots:
            result[key] = ""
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
    secret = lambda field: re.sub(r"[^a-z0-9]", "", field.lower()) in _SECRETS

    def path_name(field):
        name = re.sub(r"[^a-z0-9]", "", field.lower())
        return name in {"path", "filepath", "filename", "directory"} or name.endswith(("path", "dir"))

    def absolute_path(value):
        return isinstance(value, str) and re.match(r"^(?:[A-Za-z]:[\\/]|\\\\|/)", value)

    def sensitive(field, value):
        name = re.sub(r"[^a-z0-9]", "", field.lower())
        return (secret(field) or (re.search(r"apikey|token|secret|password|passwd|credential|authorization|cookie|privatekey|accesskey|bearer", name)
                and type(value) not in (int, float, bool))
                or (path_name(field) and absolute_path(value)))

    def wire(value):
        return (isinstance(value, list) and len(value) == 2 and isinstance(workflow, dict)
                and type(value[0]) in (str, int) and str(value[0]) in workflow
                and type(value[1]) is int and value[1] >= 0)

    secret_slots = set()
    if isinstance(workflow, dict) and not unparsed:
        for node_id, node in workflow.items():
            cls, inputs = node["class_type"], node["inputs"]
            fields = (["image"] if cls in IMAGE_CLASSES else ["audio"] if cls == "LoadAudio"
                      else [f for f in VIDEO_FIELD_CANDIDATES if f in inputs]
                      if cls in VIDEO_FILE_CLASSES | VIDEO_PATH_CLASSES else [])
            media_slots.update((str(node_id), field) for field in fields)
            secret_slots.update((str(node_id), field) for field in inputs if secret(field))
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
    description_media_slots = set()
    descriptions = result.get("params")
    for row in descriptions if isinstance(descriptions, list) else []:
        if (isinstance(row, dict) and isinstance(row.get("key"), str) and "|" in row["key"]
                and str(row.get("inputType", "")).upper() in {"IMAGE", "VIDEO", "AUDIO"}):
            description_media_slots.add(tuple(row["key"].split("|", 1)))
    for row in evidence:
        slot = row.get("slot")
        if isinstance(slot, dict) and isinstance(slot.get("node_id"), str) and isinstance(slot.get("field"), str):
            if str(row.get("type", "")).lower() in {"image", "video", "audio"}:
                media_slots.add((slot["node_id"], slot["field"]))
            if any(row.get(key) for key in _LOCATIONS):
                slots.add((slot["node_id"], slot["field"], "provenance"))
    secret_slots.update(tuple(key.split("|", 1)) for key in result if "|" in key and secret(key.split("|", 1)[1]))
    classified_slots = media_slots | secret_slots
    redaction_media_slots = media_slots | description_media_slots
    values = [(str(node_id), field, value) for node_id, node in (workflow.items() if isinstance(workflow, dict) and not unparsed else [])
              for field, value in node["inputs"].items()]
    values += [(key.split("|", 1)[0], key.split("|", 1)[1], value) for key, value in result.items() if "|" in key]
    # 점 경로는 동적 입력이다. 분류 증거가 없는 값은 파일이 아니라고 추측하지 않는다.
    unparsed |= any("." in field and value != "" and type(value) not in (int, float, bool)
                    and not sensitive(field, value)
                    and not (isinstance(value, list) and len(value) == 2 and isinstance(workflow, dict)
                             and isinstance(value[0], (str, int)) and str(value[0]) in workflow
                             and type(value[1]) is int and value[1] >= 0)
                    and (node_id, field) not in classified_slots for node_id, field, value in values)

    def scrub(value, on_redact, in_path=False):
        if wire(value):
            return value
        if in_path and absolute_path(value):
            on_redact()
            return "<redacted>"
        if isinstance(value, list):
            return [scrub(item, on_redact, in_path) for item in value]
        if isinstance(value, dict):
            output = {}
            for key, item in value.items():
                if item is not None and item != "" and not wire(item) and sensitive(str(key), item):
                    output[key] = "<redacted>"
                    on_redact()
                else:
                    output[key] = scrub(item, on_redact, in_path or path_name(str(key)))
            return output
        return value

    if unparsed:
        result = {key: value for key, value in result.items() if not key.startswith("comfy_") and "|" not in key}
        if isinstance(result.get("params"), list):
            result["params"] = []
        changed = True
    else:
        def redact(node_id, field, value):
            def mark():
                nonlocal changed
                slots.add((node_id, field, "input"))
                changed = True
            if value is None or value == "" or wire(value):
                return value
            if sensitive(field, value) or ((node_id, field) in redaction_media_slots and not isinstance(value, (list, dict))):
                mark()
                return ""
            return scrub(value, mark, path_name(field))

        if isinstance(workflow, dict):
            for node_id, node in workflow.items():
                for key in list(node):
                    if key not in {"class_type", "inputs", "_meta"}:
                        del node[key]
                title = node.get("_meta", {}).get("title") if isinstance(node.get("_meta"), dict) else None
                if isinstance(title, str):
                    node["_meta"] = {"title": title}
                else:
                    node.pop("_meta", None)
                node["inputs"] = {field: redact(str(node_id), field, value) for field, value in node["inputs"].items()}
        for key, value in list(result.items()):
            if "|" in key:
                node_id, field = key.split("|", 1)
                result[key] = "" if isinstance(value, str) and value and (node_id, field, "input") in slots else redact(node_id, field, value)
        if "comfy_workflow" in result:
            result["comfy_workflow"] = workflow

    def clean(value, *, location=False, root=False):
        nonlocal changed
        if isinstance(value, dict):
            output = {}
            for key, item in value.items():
                if location and key in _LOCATIONS:
                    changed |= bool(item)
                    continue
                if root and (key == "comfy_workflow" or "|" in str(key)):
                    output[key] = item  # Inputs were scrubbed with their top-level slot above.
                elif item is not None and item != "" and not wire(item) and sensitive(str(key), item):
                    changed |= item != "<redacted>"
                    output[key] = "<redacted>"
                elif path_name(str(key)) and isinstance(item, (list, dict)):
                    scrubbed = scrub(item, lambda: None, True)
                    changed |= scrubbed != item
                    output[key] = clean(scrubbed, location=location)
                elif key == "params" and isinstance(item, list):
                    output[key] = []
                    for row in item:
                        if isinstance(row, dict) and isinstance(row.get("key"), str) and "|" in row["key"]:
                            field = row["key"].split("|", 1)[-1]
                            # choices that are not a list (number/bool/object — corrupt or forged) drop the
                            # description row instead of crashing public reads/receives; same rule as the front.
                            if row.get("choices") is not None and not isinstance(row.get("choices"), list):
                                continue
                            if (secret(field) or tuple(row["key"].split("|", 1)) in redaction_media_slots
                                    or (*row["key"].split("|", 1), "input") in slots
                                    or any(sensitive(field, choice) for choice in row.get("choices") or [])):
                                continue
                            nested_redaction = False

                            def mark_description():
                                nonlocal nested_redaction
                                nested_redaction = True

                            scrub(row.get("choices"), mark_description, path_name(field))
                            if nested_redaction:
                                continue
                            output[key].append({name: val if name == "key" else clean({name: val})[name]
                                                for name, val in row.items()})
                        else:
                            output[key].append(clean(row))
                else:
                    output[key] = clean(item, location=location or key == "comfy_input_provenance")
            return output
        if isinstance(value, list):
            return [clean(item, location=location) for item in value]
        return value

    result = clean(result, root=True)
    if string_workflow and not unparsed:
        result["comfy_workflow"] = (params["comfy_workflow"] if result["comfy_workflow"] == original_workflow
                                    else json.dumps(result["comfy_workflow"], ensure_ascii=False))
    for row in refs or []:
        if not isinstance(row, dict):
            continue
        for key in ("file_path", "source", "source_url", "thumbnail_path", "share_url", "local_location_id"):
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
    from ..repo._common import require_saved_media
    require_saved_media(command)
    item = command.get("parameters", {}).get("item", {})
    generation = item.get("generation", {})
    params, refs = public_comfy_copy(generation.get("params"), item.get("references"),
                                    is_comfy=is_comfy or generation.get("generator") == "comfy")
    if params != generation.get("params") or refs != item.get("references"):
        from fastapi import HTTPException
        raise HTTPException(409, "comfy_public_republish_required")
