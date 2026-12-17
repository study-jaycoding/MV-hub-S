"""Codex 칸의 모델별 격리 증거. 요청 본문·머리글 값·rollout 원문은 보관하지 않는다."""
from __future__ import annotations

import hashlib
import json
import os
import re
import secrets
import subprocess
import threading
from dataclasses import dataclass
from functools import lru_cache
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

from . import agent_chat_install as install
from . import agent_chat_process as process
from .agent_chat_process import IsolationFailure, ProbeError  # 아래 계층에 정의(명령 조립도 던진다 — import 순환 방지), 이름은 여기서 그대로 쓴다

CODEX_KEEP = {"code_mode_host"}
CODEX_REVIEWED_RESIDUALS = {
    "unified_exec", "daemon_updates", "item_ids", "realtime_conversation", "resize_all_images",
    "terminal_resize_reflow", "tool_search_always_defer_mcp_tools", "tui_app_server", "worktrees",
}
CODEX_TOP_LEVEL_ALLOWED = {("functions", "exec", "custom"), ("functions", "wait", "function")}
CHECK = "mcp__mvhub_panel__check_connection"
CODEX_NESTED_ALLOWED = {
    "apply_patch", "clock__curr_time", "list_mcp_resources", "list_mcp_resource_templates",
    "read_mcp_resource", "message_user__request_user_input", CHECK,
}
ASYNC_TOOLS = {"request_user_input_async", "send_user_message_async", "send_message_to_user_async"}
PROBE_CODE = ('const r = await tools.mcp__mvhub_panel__check_connection({}); '
              'text(JSON.stringify({all: ALL_TOOLS.map(t => t.name), keys: Object.keys(tools), '
              'nonce: r.content[0].text}));\n')
PROMPT = ("격리 점검입니다. functions.exec 한 번만 호출하세요. 아래 한 줄을 마지막 줄바꿈까지 그대로 실행하세요. "
          "다른 호출 없이 끝나면 OK만 답하세요.\n" + PROBE_CODE)


def _require(condition, reason="격리 점검 자료가 없거나 형식이 달라요"):
    if not condition:
        raise IsolationFailure(reason)


def _object(pairs):
    value = dict(pairs)
    _require(len(value) == len(pairs))
    return value


def _loads(data):
    try:
        return json.loads(data, object_pairs_hook=_object)
    except (ValueError, RecursionError, TypeError):
        raise IsolationFailure("격리 점검 자료를 읽지 못했어요") from None


def _bytes(data):
    return json.dumps(data, ensure_ascii=False, sort_keys=True, allow_nan=False).encode("utf-8")


def _digest(data):
    return hashlib.sha256(_bytes(data)).hexdigest()


@dataclass(frozen=True)
class Catalog:
    path: Path
    menu: list[dict]
    hashes: dict[str, str]

    def verify(self):
        _require(hashlib.sha256(self.path.read_bytes()).hexdigest() == self.path.stem,
                 "점검한 모델 목록이 바뀌었어요")


def catalog() -> Catalog:
    try:
        path = install.codex_home() / "models_cache.json"
        try:
            raw = path.read_bytes()
        except FileNotFoundError:
            raise ProbeError("Codex 모델 목록(models_cache.json)을 찾지 못했어요. "
                             "터미널에서 codex 를 한 번 실행해 로그인한 뒤 다시 연결해 주세요.") from None
        source = _loads(raw)
        models = source.get("models") if isinstance(source, dict) else None
        _require(isinstance(models, list) and models, "Codex 모델 목록을 확인하지 못했어요")
        menu, hashes = [], {}
        for row in models:
            _require(isinstance(row, dict))
            slug = row.get("slug")
            _require(isinstance(slug, str) and re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.:/-]{0,255}", slug)
                     and slug not in hashes, "Codex 모델 이름을 확인하지 못했어요")
            tools = row.get("experimental_supported_tools")
            if tools is not None:
                _require(isinstance(tools, list) and all(isinstance(name, str) for name in tools))
                row["experimental_supported_tools"] = [name for name in tools if name not in ASYNC_TOOLS]
            # 새 판에서 생기는 도구 관련 키도 놓치지 않도록 표시 전용 필드만 제외한다.
            hashes[slug] = _digest({k: v for k, v in row.items() if k not in {"display_name", "description", "priority", "visibility"}})
            if row.get("visibility") == "list":
                name = row.get("display_name") or slug
                _require(isinstance(name, str))
                menu.append({"id": slug, "label": name})
        _require(menu, "Codex에서 고를 수 있는 모델이 없어요")
        data = _bytes({"models": models})
        folder = process.codex_state_path("catalog")
        path = folder / (hashlib.sha256(data).hexdigest() + ".json")
        if not path.exists():
            folder.mkdir(parents=True, exist_ok=True)
            temp = folder / (secrets.token_hex(16) + ".tmp")
            try:
                temp.write_bytes(data)
                os.replace(temp, path)
            finally:
                temp.unlink(missing_ok=True)
        snapshot = Catalog(path, menu, hashes)
        snapshot.verify()
        return snapshot
    except (OSError, ValueError, RecursionError):
        raise ProbeError("Codex 모델 목록을 읽거나 저장하지 못했어요") from None


def fingerprint(prefix, version, policy, *, legacy=False):
    target = process.codex_target(prefix)
    stat = Path(target["path"]).stat()
    parts = [target, stat.st_size, stat.st_mtime_ns, version, policy]
    if not legacy and target["kind"] == "npm":
        parts.append(process.codex_file_stamp(prefix[0]))
    return _digest(parts)


def combination(identity, model, snapshot):
    _require(any(row["id"] == model for row in snapshot.menu), "모델을 다시 고르세요.")
    return _digest([identity, model, snapshot.hashes[model]])


def check_length(command):
    _require(process.cmdline_fits(command), "Codex 명령이 너무 길어 격리를 확인할 수 없어요")


def _features(prefix, flags):
    command = [*prefix, "features", "list", *flags]
    check_length(command)
    try:
        result = subprocess.run(command, env=process.child_env(), stdin=subprocess.DEVNULL, capture_output=True,
                                creationflags=process.CREATE_NO_WINDOW if os.name == "nt" else 0, timeout=60)
        if result.returncode:
            raise ProbeError("Codex 기능 목록을 확인하지 못했어요")
        rows = {}
        for line in result.stdout.decode("utf-8").splitlines():
            match = re.fullmatch(r"([A-Za-z0-9_][A-Za-z0-9_.-]*)\s+([a-zA-Z][a-zA-Z _-]*)\s+(true|false)", line.strip())
            _require(match and match[1] not in rows, "Codex 기능 목록 형식이 달라요")
            rows[match[1]] = match[3] == "true"
        _require(CODEX_KEEP <= rows.keys(), "Codex 기능 목록에 code_mode_host가 없어요")
        return rows
    except UnicodeError:
        raise IsolationFailure("Codex 기능 목록 형식이 달라요") from None
    except (OSError, subprocess.TimeoutExpired):
        raise ProbeError("Codex 기능 목록을 읽지 못했어요") from None


@lru_cache(maxsize=16)
def feature_flags(prefix: tuple[str, ...], identity: str) -> tuple[str, ...]:
    """사용자 설정이 끈 기능도 --ignore-user-config 에서 켜질 수 있어 모든 이름을 지정한다."""
    listed = _features(prefix, ())
    flags = tuple(part for name in listed for part in ("--enable" if name in CODEX_KEEP else "--disable", name))
    effective = _features(prefix, flags)
    _require(listed.keys() == effective.keys(), "점검 중 Codex 기능 목록이 바뀌었어요")
    on = {key for key, value in effective.items() if value}
    extra = on - CODEX_KEEP - CODEX_REVIEWED_RESIDUALS
    _require(not extra, "끄지 못한 Codex 기능 " + ", ".join(sorted(extra))[:300])
    _require(CODEX_KEEP <= on, "code_mode_host를 켜지 못했어요")
    return flags


def _names(values):
    _require(isinstance(values, list) and all(isinstance(name, str) for name in values))
    names = set(values)
    _require(len(names) == len(values))
    unknown = names - CODEX_NESTED_ALLOWED
    _require(not unknown, "허용하지 않은 중첩 도구 " + ", ".join(sorted(unknown))[:300])
    return names


def _declarations(description):
    _require(isinstance(description, str))
    # 사용법 예시의 tools.exec_command 등은 선언이 아니다.
    headings = re.findall(r"^### `([^`]+)`\s*$", description, re.M)
    # 실측한 선언은 블록마다 메서드 하나다. 첫 이름만 읽으면 같은 블록의 추가 도구를 놓친다.
    declarations = re.sub(r"^\s*//[^\n]*", "", description, flags=re.M)
    declared = re.findall(
        r"declare\s+const\s+tools\s*:\s*\{\s*(\w+)\s*\([^()]*\)\s*:\s*Promise<[^()<>]*>\s*;\s*\};",
        declarations,
    )
    _require(declared and len(declared) == len(re.findall(r"declare\s+const\s+tools\b", description)))
    _require(_names(headings) == _names(declared), "중첩 도구 선언이 일치하지 않아요")


def _check_tool_fields(value, inspected=()):
    # 별도로 검사하는 도구 목록 외에는 중첩된 새 도구 필드도 허용하지 않는다.
    if isinstance(value, list):
        for entry in value:
            _check_tool_fields(entry)
    elif isinstance(value, dict):
        for key, child in value.items():
            if key not in inspected:
                _require("tool" not in key.lower(), "점검 요청에 알 수 없는 도구 항목이 있어요")
                _check_tool_fields(child)


def validate_request(body, model):
    _require(isinstance(body, dict) and "additional_tools" not in body and body.get("model") == model, "점검 요청의 모델이 달라요")
    _require(body.get("tool_choice", "auto") == "auto" and isinstance(body.get("parallel_tool_calls", False), bool))
    _check_tool_fields(body, ("input", "tools", "tool_choice", "parallel_tool_calls"))
    sources = [body["tools"]] if "tools" in body else []
    inputs = body.get("input", [])
    _require(isinstance(inputs, list))
    for entry in inputs:
        _require(isinstance(entry, dict))
        _check_tool_fields(entry, ("tools", "additional_tools"))
        if entry.get("type") == "additional_tools":
            _require("tools" in entry or "additional_tools" in entry)
        for key in ("tools", "additional_tools"):
            if key in entry:
                sources.append(entry[key])
    found = False
    for groups in sources:
        _require(isinstance(groups, list))
        for group in groups:
            _require(isinstance(group, dict) and "additional_tools" not in group and group.get("type") == "namespace" and
                     group.get("name") == "functions" and isinstance(group.get("tools"), list) and group["tools"],
                     "허용하지 않은 도구 이름 공간 " + str(group.get("name", "") if isinstance(group, dict) else "")[:100])
            _check_tool_fields(group, ("tools",))
            for tool in group["tools"]:
                _require(isinstance(tool, dict) and "tools" not in tool and "additional_tools" not in tool)
                _check_tool_fields(tool)
                name, kind = tool.get("name"), tool.get("type")
                _require(tool.get("namespace", group["name"]) == group["name"],
                         "허용하지 않은 도구 이름 공간 " + str(tool.get("namespace", ""))[:100])
                _require(isinstance(name, str) and isinstance(kind, str) and
                         (group["name"], name, kind) in CODEX_TOP_LEVEL_ALLOWED,
                         f"허용하지 않은 도구 {str(name)[:100]} ({str(kind)[:40]})")
                if name == "exec":
                    _declarations(tool.get("description"))
                    found = True
    _require(found, "점검 요청에 exec 도구 선언이 없어요")


def capture_env():
    env = {k: v for k, v in process.child_env().items()
           if not k.upper().endswith("_PROXY") and not k.upper().startswith(("OPENAI_", "CODEX_AUTH_", "CHATGPT_"))}
    env["NO_PROXY"] = "127.0.0.1,localhost"
    return env


def validate_headers(headers):
    for key in headers:
        name = key.lower().replace("_", "-")
        _require(not any(word in name for word in ("authorization", "account", "user-id", "openai-user", "api-key", "cookie",
                                                    "organization", "openai-project", "auth-token")),
                 "점검 요청에 인증 또는 계정 머리글이 있어요")


def capture(command, model, run):
    """가짜 공급자로 한 건만 받는다. run 은 같은 Job 회수·시간 제한을 쓰는 호출자다."""
    results = []

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def handle(self):
            self.connection.settimeout(3)
            super().handle()

        def send_error(self, *args, **kwargs):
            results.append(IsolationFailure("예상하지 않은 공급자 요청이에요"))
            self.close_connection = True

        def do_POST(self):
            reason = ProbeError("점검 요청 본문을 확인하지 못했어요")
            try:
                validate_headers(self.headers)
                size = int(self.headers.get("Content-Length", "0"))
                _require(self.path == "/v1/responses" and 0 < size <= 8 * 1024 * 1024)
                data = self.rfile.read(size)
                if len(data) != size:
                    raise ProbeError("점검 요청 본문을 확인하지 못했어요")
                validate_request(_loads(data), model)
                reason = None
            except ProbeError as exc:
                reason = type(exc)(str(exc))  # 원문을 참조하는 예외의 traceback은 보관하지 않는다.
            except ValueError:
                reason = IsolationFailure("점검 요청 본문을 확인하지 못했어요")
            except OSError:
                pass
            finally:
                results.append(reason)
            self.send_response(400)
            self.end_headers()

    class Server(HTTPServer):
        def handle_error(self, *args):
            results.append(ProbeError("점검 요청을 읽지 못했어요"))

    with Server(("127.0.0.1", 0), Handler) as server:
        port = server.server_address[1]
        provider = ['model_provider="mvcap"', 'model_providers.mvcap.name="mvcap"',
                    f'model_providers.mvcap.base_url="http://127.0.0.1:{port}/v1"',
                    'model_providers.mvcap.wire_api="responses"', "model_providers.mvcap.request_max_retries=0",
                    "model_providers.mvcap.stream_max_retries=0"]
        args = command.copy()
        index = args.index("exec") + 1
        args[index:index] = [part for value in provider for part in ("-c", value)]
        check_length(args)
        thread = threading.Thread(target=server.serve_forever, args=(0.1,), daemon=True)
        thread.start()
        try:
            run(args, capture_env())
        finally:
            server.shutdown()
            thread.join()
    if not results:
        raise ProbeError("모델 점검 요청 한 건을 확인하지 못했어요")
    _require(len(results) == 1, "모델 점검 요청 한 건을 확인하지 못했어요")
    if results[0]:
        raise results[0]


def validate_rollout(records, thread, model, nonce, version, expected_turn=None):
    turn = call = None
    meta = context = output = completed = False
    for row in records:
        _require(isinstance(row, dict) and isinstance(row.get("payload"), dict))
        kind, data = row.get("type"), row["payload"]
        item = data.get("type")
        for key in ("thread_id", "session_id"):
            _require(key not in data or data[key] == thread)
        if kind == "session_meta":
            _require(not meta and data.get("id") == thread and data.get("model_provider") == "openai"
                     and data.get("cli_version") == version, "점검 실행의 세션·공급자·판이 달라요")
            meta = True
        elif kind == "event_msg" and item == "task_started":
            _require(meta and not turn)
            turn = data.get("turn_id")
            _require(isinstance(turn, str) and turn and (expected_turn is None or expected_turn == turn))
        for key in ("turn_id", "root_turn_id"):
            if key in data:
                _require(turn and data[key] == turn)
        if "model" in data:
            _require(data["model"] == model, "점검 실행의 모델이 달라요")
        if kind == "turn_context":
            _require(turn and not context and data.get("turn_id") == turn and data.get("model") == model)
            sandbox, profile = data.get("sandbox_policy"), data.get("permission_profile")
            _require(isinstance(sandbox, dict) and sandbox.get("type") == "read-only" and not sandbox.get("network_access")
                     and isinstance(profile, dict) and profile.get("network") == "restricted",
                     "읽기 전용과 네트워크 제한을 확인하지 못했어요")
            fs = profile.get("file_system")
            _require(isinstance(fs, dict) and fs.get("type") == "restricted" and isinstance(fs.get("entries"), list)
                     and all(isinstance(entry, dict) and entry.get("access") in ("read", "none") for entry in fs["entries"]))
            context = True
        elif kind == "response_item":
            if item == "custom_tool_call":
                _require(context and not call and data.get("name") == "exec" and data.get("namespace", "functions") == "functions"
                         and data.get("input") == PROBE_CODE and data.get("status") == "completed",
                         "점검 코드가 다르거나 다른 도구를 호출했어요")
                call = data.get("call_id")
                _require(isinstance(call, str) and call)
            elif item == "custom_tool_call_output":
                _require(call and not output and data.get("call_id") == call)
                parts = data.get("output")
                _require(isinstance(parts, list) and len(parts) == 2 and
                         all(isinstance(block, dict) and block.get("type") == "input_text" and
                             isinstance(block.get("text"), str) for block in parts))
                _require(re.fullmatch(r"Script completed\nWall time [0-9.]+ seconds\nOutput:\n", parts[0]["text"]))
                result = _loads(parts[1]["text"])
                _require(isinstance(result, dict) and result.get("nonce") == nonce, "연결 점검 응답이 일치하지 않아요")
                names = _names(result.get("all"))
                _require(names == _names(result.get("keys")) and CHECK in names, "실행 도구 목록이 일치하지 않아요")
                output = True
            else:
                _require(item in ("message", "reasoning") and "call_id" not in data,
                         "예상하지 않은 점검 항목 " + str(item)[:100])
        elif kind == "event_msg" and item == "task_complete":
            _require(output and not completed and data.get("turn_id") == turn)
            completed = True
        elif kind == "event_msg" and item in ("turn_aborted", "error"):
            raise ProbeError("점검 차례가 중단됐어요")
    _require(completed, "점검 실행 기록이 완전하지 않아요")


def check_rollout(thread, model, nonce, version, expected_turn=None):
    _require(isinstance(thread, str) and re.fullmatch(r"[0-9a-fA-F-]{36}", thread))
    paths = list((install.codex_home() / "sessions").rglob(f"rollout-*-{thread}.jsonl"))
    if not paths:
        raise ProbeError("이번 점검 실행 기록을 찾지 못했어요")
    _require(len(paths) == 1, "이번 점검 실행 기록을 찾지 못했어요")
    with paths[0].open("rb") as stream:
        validate_rollout((_loads(raw) for raw in stream), thread, model, nonce, version, expected_turn)
