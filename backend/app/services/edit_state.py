"""부분 수정 v1 — 실제로 제출하는 작업 좌표를 반올림하거나 덜어내지 않는다."""
import json
import math
import re

from . import shared_connection


class EditStateError(ValueError):
    """응답에는 고정 코드만 보낸다."""


def _require(ok):
    if not ok:
        raise EditStateError("invalid_edit_state")


def _number(value):
    return type(value) in (int, float) and math.isfinite(value)


def _positive_int(value):
    return type(value) is int and 0 < value < 2**53


def _point(p):
    _require(isinstance(p, dict) and p.keys() == {"x", "y"} and _number(p["x"]) and _number(p["y"]))


def _color(value):
    _require(isinstance(value, str) and re.fullmatch("#[0-9a-fA-F]{6}", value))


def _region(item, numbers, ids):
    _require(item.keys() == {"kind", "x", "y", "w", "h", "n", "ops"})
    _require(all(_number(item[k]) for k in ("x", "y", "w", "h")) and item["w"] > 0 and item["h"] > 0)
    _require(_positive_int(item["n"]) and item["n"] not in numbers)
    numbers.add(item["n"])
    _require(isinstance(item["ops"], list))
    for op in item["ops"]:
        _require(isinstance(op, dict) and _positive_int(op.get("id")) and op["id"] not in ids)
        ids.add(op["id"])
        if op.get("kind") == "edit":
            _require(op.keys() == {"id", "kind", "text"} and isinstance(op["text"], str) and op["text"].strip())
        elif op.get("kind") == "color":
            _require(op.keys() == {"id", "kind", "color"})
            _color(op["color"])
        else:
            _require(op.keys() == {"id", "kind"} and op["kind"] in ("delete", "bg_remove"))


def _mark(item):
    """영역 외 항목 하나를 검사하고 펜 점 수를 돌려준다."""
    common = {"kind", "size", "color"}
    _color(item.get("color"))
    _require(_number(item.get("size")) and item["size"] > 0)
    if item.get("kind") == "pen":
        _require(item.keys() == common | {"points", "erase"} and type(item["erase"]) is bool)
        points = item["points"]
        _require(isinstance(points, list) and 1 <= len(points) <= 5000)
        for point in points:
            _point(point)
        return len(points)
    if item.get("kind") == "shape":
        _require(item.keys() == common | {"shape", "from", "to"})
        _require(item["shape"] in ("rect", "ellipse", "line", "arrow"))
        _point(item["from"])
        _point(item["to"])
    else:
        _require(item.get("kind") == "text" and item.keys() - {"rot"} == common | {"text", "at"})
        _require(isinstance(item["text"], str) and item["text"].strip() and _number(item.get("rot", 0)))
        _point(item["at"])
    return 0


def _validate(state, source, refs):
    base = {"v", "kind", "w", "h", "prompt"}
    _require(base <= state.keys() and type(state["v"]) is int and state["v"] == 1)
    _require(_positive_int(state["w"]) and _positive_int(state["h"]) and isinstance(state["prompt"], str))
    _require(source and source.strip() and refs and all(r["file_path"].strip() for r in refs))
    image = state["kind"] == "image"
    if image:
        _require(state.keys() <= base | {"items", "extractRegionN"})
        _require(len(refs) == 1 and refs[0]["type"] == "image" and refs[0]["role"] == "@Image1"
                 and refs[0]["source_gen_id"] == source)
        items = state.get("items", [])
    else:
        _require(state["kind"] == "video" and state.keys() == base | {"frameTime", "sheets"})
        _require(_number(state["frameTime"]) and state["frameTime"] >= 0)
        sheets = state["sheets"]
        _require(isinstance(sheets, list))
        frames = max(1, len(sheets))
        _require(len(refs) >= frames + 1 and refs[0]["type"] == refs[0]["role"] == "video"
                 and refs[0]["source_gen_id"] == source)
        for index, ref in enumerate(refs[1:]):
            _require(ref["type"] == "image" and ref["role"] == "image_references")
            _require(ref["source_gen_id"] == (source if index < frames else None))
        items = []
        # 화면의 24fps 칸 하나에는 한 장만 들어가며, 참조 역시 시각 순이다.
        last = -1
        for sheet in sheets:
            _require(isinstance(sheet, dict) and sheet.keys() == {"timeSec", "items"})
            time = sheet["timeSec"]
            _require(_number(time) and time >= 0 and math.floor(time * 24 + 0.5) > last)
            last = math.floor(time * 24 + 0.5)
            _require(isinstance(sheet["items"], list) and sheet["items"])
            items.extend(sheet["items"])
    _require(isinstance(items, list) and len(items) <= 500)
    numbers, ids = set(), set()
    points = 0
    for item in items:
        _require(isinstance(item, dict))
        if item.get("kind") == "region":
            _require(image)
            _region(item, numbers, ids)
        else:
            points += _mark(item)
            _require(points <= 20000)
    if "extractRegionN" in state:
        _require(_positive_int(state["extractRegionN"]) and state["extractRegionN"] in numbers)


def encode(state, data: dict) -> str:
    """서버의 모델·옵션까지 포함한 저장 문자열을 예약 해시에도 그대로 쓴다."""
    if shared_connection.is_shared_team_server():
        raise EditStateError("edit_state_local_only")
    _require(isinstance(state, dict))
    if state.get("kind") == "image" and "items" not in state:
        state = {**state, "items": []}
    try:
        encoded = json.dumps({**state, "model": data["model"], "params": data["params"]},
                             ensure_ascii=False, allow_nan=False, separators=(",", ":"), sort_keys=True)
        if len(encoded.encode("utf-8")) > 256 * 1024:
            raise EditStateError("edit_state_too_large")
        _validate(state, data.get("edit_source_gen_id"), data["references"])
        return encoded
    except EditStateError:
        raise
    except (ValueError, TypeError, OverflowError, RecursionError):
        raise EditStateError("invalid_edit_state") from None
