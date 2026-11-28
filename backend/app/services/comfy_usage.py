"""Strict, read-only Comfy usage protocol; remote text never becomes an error message."""
from __future__ import annotations

import http.client
import json
import math
import re
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone

from .comfy_client import _NO_REDIRECT_OPENER

USAGE_LOOKUP_LIVE = False
_open = _NO_REDIRECT_OPENER.open


class UsageError(RuntimeError):
    pass


def public_model(value, origin: dict) -> str:
    if not isinstance(value, str) or value.lower().startswith(("comfyui-", "sk-")):
        return "모름"
    if re.search(r"[A-Za-z0-9]{20,}", value) or any(
        str(origin[key]).lower() in value.lower() for key in
        ("account_key", "account_uid", "hub_id", "device_id", "database_id") if origin.get(key)
    ):
        return "모름"
    return value if re.fullmatch(r"[A-Za-z0-9._ -]{1,80}", value) else "모름"


def finite_amount(value) -> bool:
    return type(value) in (int, float) and value >= 0 and math.isfinite(value)


def _remaining(deadline: float) -> float:
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        raise UsageError("timeout")
    return remaining


def _event_node(origin: dict, model) -> str | None:
    nodes = origin.get("api_nodes") or {}
    if not nodes or any(type(item.get("api_node")) is not bool for item in nodes.values()):
        return None
    api_nodes = {node_id: item for node_id, item in nodes.items() if item["api_node"]}
    if len(api_nodes) == 1:
        return next(iter(api_nodes))
    matches = [node_id for node_id, item in api_nodes.items() if isinstance(model, str) and model in item.get("models", [])]
    return matches[0] if len(matches) == 1 else None


def lookup(key: str, prompt_id: str, start: float, origin: dict) -> dict:
    deadline = time.monotonic() + 5
    start_date = datetime.fromtimestamp(start, timezone.utc).isoformat().replace("+00:00", "Z")
    page, pagination = 1, None
    seen, totals, node_ids = {}, {}, {}
    received = 0
    try:
        while True:
            query = urllib.parse.urlencode(dict(filter="api_usage_completed", limit=100, start_date=start_date, page=page))
            req = urllib.request.Request("https://api.comfy.org/customers/events?" + query, headers={"X-API-Key": key})
            with _open(req, timeout=_remaining(deadline)) as response:
                chunks, size = [], 0
                read = getattr(response, "read1", None) or response.read
                while True:
                    remaining = _remaining(deadline)
                    # urllib's socket timeout is per read; tighten it to the whole-query budget.
                    sock = getattr(getattr(getattr(response, "fp", None), "raw", None), "_sock", None)
                    if sock is not None:
                        sock.settimeout(remaining)
                    chunk = read(65536)
                    _remaining(deadline)
                    if not chunk:
                        break
                    size += len(chunk)
                    if size > 8 * 1024 * 1024:
                        raise UsageError("malformed")
                    chunks.append(chunk)
            data = json.loads(b"".join(chunks))
            if not isinstance(data, dict) or not isinstance(data.get("events"), list):
                raise UsageError("malformed")
            for field in ("page", "limit", "total", "totalPages"):
                if type(data.get(field)) is not int or data[field] < (1 if field in ("page", "limit") else 0):
                    raise UsageError("malformed")
            current = (data["totalPages"], data["total"], data["limit"])
            if (data["page"] != page or data["limit"] != 100 or
                    (data["totalPages"] == 0 and (data["total"] != 0 or data["events"])) or
                    len(data["events"]) > 100):
                raise UsageError("malformed")
            if pagination is not None and pagination[:2] != current[:2]:
                raise UsageError("changed")
            if data["totalPages"] > 20:
                raise UsageError("too_many_pages")
            pagination = current
            received += len(data["events"])
            for item in data["events"]:
                if not isinstance(item, dict) or item.get("event_type") != "api_usage_completed":
                    continue
                params = item.get("params")
                if not isinstance(params, dict) or not isinstance(params.get("job_id"), str) or params["job_id"] != prompt_id:
                    continue
                eid, amount = item.get("event_id"), params.get("credits_used")
                if not isinstance(eid, str) or not eid.strip() or not finite_amount(amount):
                    raise UsageError("malformed")
                if eid in seen:
                    if seen[eid] != item:
                        raise UsageError("changed")
                    continue
                seen[eid] = item
                model = public_model(params.get("model"), origin)
                node_ids.setdefault(model, set()).add(_event_node(origin, params.get("model")))
                totals[model] = totals.get(model, 0) + amount
                if not finite_amount(totals[model]):
                    raise UsageError("malformed")
            if page >= data["totalPages"]:
                break
            page += 1
        amount = sum(totals.values()) if seen else None
        if amount is not None and not finite_amount(amount):
            raise UsageError("malformed")
        if received != pagination[1]:
            raise UsageError("changed")
        _remaining(deadline)
        return {"amount": amount, "by_model": [{"model": model, "credits": value,
            **({"node_id": next(iter(node_ids[model]))} if len(node_ids[model]) == 1 and None not in node_ids[model] else {})}
            for model, value in sorted(totals.items())]}
    except urllib.error.HTTPError as error:
        reason = "auth_rejected" if error.code in (401, 402, 403) else "redirect_blocked" if 300 <= error.code < 400 else "http_error"
        raise UsageError(reason) from None
    except TimeoutError:
        raise UsageError("timeout") from None
    except (urllib.error.URLError, OSError, http.client.HTTPException):
        raise UsageError("connection_error") from None
    except (ValueError, TypeError, OverflowError):
        raise UsageError("malformed") from None
