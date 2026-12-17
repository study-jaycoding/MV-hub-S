"""실제 공급자·소켓 없이 가짜 CLI, 메모리 요청, 합성 rollout으로 검사한다."""
import io
import json
from copy import deepcopy
from types import SimpleNamespace

import pytest

from agent_chat_fake_cli import fake_records
from app.services import agent_chat as chat
from app.services import agent_chat_codex as codex
from app.services import agent_chat_codex_probe as probe
from app.services import agent_chat_process as process
from test_agent_chat_codex_unlock import FakeJob, MODEL, VERSION, isolated, saved

OTHER = "gpt-6-astra"
REAL_CAPTURE = probe.capture


def request_body():
    tool = {"type": "custom", "name": "exec",
            "description": "### `apply_patch`\ndeclare const tools: { apply_patch(input: string): Promise<unknown>; };"}
    group = {"type": "namespace", "name": "functions", "tools": [tool, {"name": "wait", "type": "function"}]}
    return {"model": MODEL, "input": [{"type": "additional_tools", "tools": [group]}]}


def records():
    return list(fake_records("thread", MODEL, "nonce", probe.PROBE_CODE))


def validate(items):
    probe.validate_rollout(items, "thread", MODEL, "nonce", VERSION)


def test_missing_catalog_reconnects_only_after_recovery(isolated, monkeypatch):
    path = probe.install.codex_home() / "models_cache.json"
    data = path.read_bytes()
    path.unlink()
    with pytest.raises(codex.CodexError, match="models_cache.json"):
        codex.enable(MODEL)
    path.write_bytes(b"{")
    with pytest.raises(probe.IsolationFailure):
        codex.enable(MODEL)
    assert not FakeJob.instances and not codex.marker()
    path.write_bytes(data)
    with monkeypatch.context() as patch:
        def missing_destination(*args):
            raise FileNotFoundError()
        patch.setattr(probe.os, "replace", missing_destination)
        with pytest.raises(probe.ProbeError, match="저장하지 못했어요"):
            probe.catalog()
    codex.enable(MODEL)
    assert len(FakeJob.instances) == 1


def test_probe_cache_is_model_and_policy_scoped(isolated, monkeypatch):
    codex.enable(MODEL)
    codex.enable(MODEL, automatic=True)
    codex.enable(OTHER, automatic=True)
    assert len(FakeJob.instances) == 2
    monkeypatch.setattr(codex, "CODEX_POLICY", "new")
    codex.enable(MODEL, automatic=True)
    assert len(FakeJob.instances) == 3
    target = isolated / "fake.exe"
    target.write_bytes(b"a")
    first = probe.fingerprint([str(target)], VERSION, "new")
    target.write_bytes(b"ab")
    assert probe.fingerprint([str(target)], VERSION, "new") != first


@pytest.mark.parametrize("location", ["tools", "additional_tools", "typed"])
@pytest.mark.parametrize("change", ["namespace", "override", "kind", "name", "declared", "inline", "heading"])
def test_probe_checks_all_tool_declarations(location, change):
    body = request_body()
    probe.validate_request(body, MODEL)
    groups = deepcopy(body["input"][0]["tools"])
    if location == "typed":
        body["input"].append({"type": "additional_tools", "tools": groups})
    elif location == "additional_tools":
        body["input"].append({"additional_tools": groups})
    else:
        body["tools"] = groups
    tool = groups[0]["tools"][0]
    if change == "namespace":
        groups[0]["name"] = "apps"
    elif change == "override":
        tool["namespace"] = "apps"
    elif change == "inline":
        tool["description"] = tool["description"].replace("; };", "; browser(): Promise<unknown>; };")
    elif change == "kind":
        tool["type"] = "function"
    elif change == "name":
        tool["name"] = "exec_command"
    elif change == "declared":
        tool["description"] += "\ndeclare const tools: { web_search(args: {}): Promise<unknown>; };"
    else:
        tool["description"] += "\n### `browser`"
    with pytest.raises(probe.ProbeError):
        probe.validate_request(body, MODEL)


@pytest.mark.parametrize("index,field,value", [
    (0, "id", "other"), (0, "model_provider", "mvcap"), (0, "cli_version", "0.1.0"), (2, "turn_id", "other"),
    (2, "model", OTHER), (2, "sandbox_policy", {"type": "workspace-write"}), (2, "permission_profile", {"network": "enabled"}),
    (3, "input", probe.PROBE_CODE.rstrip()), (3, "name", "wait"), (4, "call_id", "other"), (5, "turn_id", "other"),
])
def test_probe_rejects_mismatched_rollout(index, field, value):
    rows = records()
    validate(rows)
    rows[index]["payload"][field] = value
    with pytest.raises(probe.ProbeError):
        validate(rows)


def test_probe_fails_closed_on_incomplete_evidence():
    rows = records()
    for index in range(len(rows)):
        with pytest.raises(probe.ProbeError):
            validate(rows[:index] + rows[index + 1:])
        with pytest.raises(probe.ProbeError):
            validate(rows[:index] + [rows[index]] + rows[index:])
    for extra in ({"type": "function_call"}, {"type": "custom_tool_call", "input": "text('fake')"}):
        with pytest.raises(probe.ProbeError):
            validate(rows[:3] + [{"type": "response_item", "payload": extra}] + rows[3:])
    for value in ("{", "{}", '{"keys":[],"all":[],"nonce":"nonce"}', '{"nonce":"nonce","all":["apps"],"keys":["apps"]}',
                  json.dumps({"nonce": "nonce", "all": [probe.CHECK], "keys": []})):
        rows[4]["payload"]["output"][1]["text"] = value
        with pytest.raises(probe.ProbeError):
            validate(rows)
    for body in ({}, {"model": MODEL}, {"model": MODEL, "tools": [None]}):
        with pytest.raises(probe.ProbeError):
            probe.validate_request(body, MODEL)


def test_capture_is_loopback_only_and_ephemeral(monkeypatch, tmp_path):
    seen = []

    class Server:
        def __init__(self, address, handler):
            assert address == ("127.0.0.1", 0)
            self.server_address = ("127.0.0.1", 12345)
            probe_handlers.append(handler)

        def __enter__(self):
            return self

        def __exit__(self, *args):
            seen.append("closed")

        def serve_forever(self, *args):
            pass

        def shutdown(self):
            seen.append("shutdown")

    monkeypatch.chdir(tmp_path)
    monkeypatch.setenv("HTTPS_PROXY", "untrusted")
    monkeypatch.setenv("OPENAI_API_KEY", "secret")
    headers = {}

    def run(command, env):
        assert env["NO_PROXY"] == "127.0.0.1,localhost"
        assert "HTTPS_PROXY" not in env and "OPENAI_API_KEY" not in env
        assert 'model_providers.mvcap.base_url="http://127.0.0.1:12345/v1"' in command
        assert not any("env_key" in arg or "headers" in arg or "secret" in arg for arg in command)
        raw = json.dumps(request_body()).encode()
        handler = SimpleNamespace(headers={"Content-Length": str(len(raw)), **headers}, path="/v1/responses",
                                  rfile=io.BytesIO(raw), send_response=lambda code: None, end_headers=lambda: None)
        probe_handlers[-1].do_POST(handler)

    probe_handlers = []

    monkeypatch.setattr(probe, "HTTPServer", Server)
    REAL_CAPTURE(["fake", "exec"], MODEL, run)
    headers["authorization"] = "secret"
    with pytest.raises(probe.IsolationFailure) as caught:
        REAL_CAPTURE(["fake", "exec"], MODEL, run)
    assert "secret" not in str(caught.value) and not list(tmp_path.iterdir())
    assert seen == ["shutdown", "closed"] * 2


@pytest.mark.parametrize("header", ["Authorization", "chatgpt-account-id", "X-User-Id", "OpenAI-Organization", "Cookie"])
def test_capture_request_has_no_auth_headers(header):
    probe.validate_headers({"Content-Length": "123"})
    with pytest.raises(probe.ProbeError):
        probe.validate_headers({header: "secret"})


def test_capture_rejects_unexpected_tool_execution(isolated, monkeypatch):
    monkeypatch.setattr(FakeJob, "feed", lambda self, data: None)
    monkeypatch.setattr(FakeJob, "lines", lambda self: iter([
        json.dumps({"type": "item.started", "item": {"type": "command_execution"}})
    ]))
    with pytest.raises(codex.CodexError, match="허용하지 않은 동작"):
        codex._run_job(["fake"], isolated, {}, "hello", capture=True)
    assert FakeJob.instances[0].closed


def test_probe_rejects_provider_catalog_mismatch(isolated, monkeypatch):
    with pytest.raises(probe.ProbeError):
        probe.validate_request(request_body(), OTHER)

    def replace(command, model, run):
        probe.catalog().path.write_bytes(b"{}")

    monkeypatch.setattr(probe, "capture", replace)
    with pytest.raises(probe.ProbeError):
        codex.enable(MODEL)
    assert not FakeJob.instances and not codex.marker()


def test_probe_uses_same_effective_model_catalog(isolated, monkeypatch):
    commands = []
    monkeypatch.setattr(probe, "capture", lambda command, model, run: commands.append(command.copy()))
    prefix, snapshot, flags, *_ = codex.enable(MODEL)
    commands.append(FakeJob.instances[0].command)
    for resume in (None, "previous"):
        commands.append(process.build_command("codex", prefix, model=MODEL, effort="low", resume=resume,
                                             mcp_entry={"command": "fake", "args": []}, mcp_file=isolated / "mcp",
                                             work=isolated, catalog=snapshot.path, flags=flags))
    for command in commands:
        assert [arg for arg in command if arg.startswith("model_catalog_json=")] == [f"model_catalog_json='{snapshot.path}'"]
        assert command[command.index("-m") + 1] == MODEL
        assert list(flags) == command[command.index("--disable"):command.index("--disable") + len(flags)]


def test_probe_rechecks_after_catalog_tool_fields_change(isolated):
    codex.enable(MODEL)
    codex.enable(OTHER, automatic=True)
    path = probe.install.codex_home() / "models_cache.json"
    data = json.loads(path.read_bytes())
    data["models"][0]["experimental_supported_tools"].append("new_tool")
    path.write_text(json.dumps(data))
    codex.enable(OTHER, automatic=True)
    assert len(FakeJob.instances) == 2
    codex.enable(MODEL, automatic=True)
    assert len(FakeJob.instances) == 3


def test_probe_failure_is_scoped_to_model_combination(isolated, monkeypatch):
    codex._write("codex_enabled.json", saved())
    monkeypatch.setenv("FAKE_AGENT_SCENARIO", "codex_probe_wrong_nonce")
    for _ in range(2):
        with pytest.raises(probe.ProbeError, match="응답"):
            codex.enable(MODEL, automatic=True)
    assert len(FakeJob.instances) == 1
    monkeypatch.setenv("FAKE_AGENT_SCENARIO", "codex_probe_ok")
    codex.enable(OTHER, automatic=True)
    assert len(FakeJob.instances) == 2 and codex.marker()


@pytest.mark.parametrize("scenario", ["failed", "timeout", "missing_rollout", "reap"])
def test_transient_probe_failure_retries_next_turn(isolated, monkeypatch, scenario):
    codex.enable(MODEL)
    previous = codex.marker()["checks"]
    with monkeypatch.context() as patch:
        if scenario == "missing_rollout":
            patch.setattr(probe.Path, "rglob", lambda *args: iter(()))
        elif scenario == "reap":
            attempts = iter([False, True])
            patch.setattr(FakeJob, "reap", lambda self: next(attempts))
        else:
            patch.setenv("FAKE_AGENT_SCENARIO", "codex_probe_" + scenario)
            if scenario == "timeout":
                patch.setattr(codex, "PROBE_TIMEOUT", 0.03)
        with pytest.raises(codex.CodexError) as error:
            codex.enable(OTHER, automatic=True)
        assert "다시 연결" not in str(error.value)
    assert codex.marker()["checks"] == previous
    codex.enable(OTHER, automatic=True)
    assert len(FakeJob.instances) == 3
    assert list(codex.marker()["checks"].values()) == [True, True]


@pytest.mark.parametrize("reconnect", [None, OTHER])
def test_reconnect_clears_confirmed_failure_for_nondefault_model(isolated, monkeypatch, reconnect):
    codex.enable(MODEL)
    monkeypatch.setenv("FAKE_AGENT_SCENARIO", "codex_probe_wrong_nonce")
    for _ in range(2):
        with pytest.raises(codex.CodexError, match="응답.*다시 연결"):
            codex.enable(OTHER, automatic=True)
    assert len(FakeJob.instances) == 2
    assert any(value is not True for value in codex.marker()["checks"].values())
    monkeypatch.setenv("FAKE_AGENT_SCENARIO", "codex_probe_ok")
    codex.enable(reconnect)
    assert all(value is True for value in codex.marker()["checks"].values())
    assert len(FakeJob.instances) == 3
    codex.enable(OTHER, automatic=True)
    assert len(FakeJob.instances) == (4 if reconnect is None else 3)


@pytest.mark.parametrize("where", ["root", "input", "nested"])
def test_probe_rejects_unknown_tool_fields(where):
    body = request_body()
    body.update(tool_choice="auto", parallel_tool_calls=False)
    probe.validate_request(body, MODEL)
    target = {"root": body, "input": body["input"][0], "nested": body["input"][0]["tools"][0]}[where]
    target["extraTools"] = [{"name": "browser"}]
    with pytest.raises(probe.ProbeError):
        probe.validate_request(body, MODEL)


def test_transient_reconnect_drops_stale_success_and_preserves_other_models(isolated, monkeypatch):
    codex.enable(MODEL)
    codex.enable(OTHER, automatic=True)
    monkeypatch.setenv("FAKE_AGENT_SCENARIO", "codex_probe_failed")
    with pytest.raises(codex.CodexError):
        codex.enable(None)
    monkeypatch.setenv("FAKE_AGENT_SCENARIO", "codex_probe_ok")
    codex.enable(OTHER, automatic=True)
    assert len(FakeJob.instances) == 3
    codex.enable(MODEL, automatic=True)
    assert len(FakeJob.instances) == 4


def test_features_disable_all_names_regardless_of_user_config(isolated):
    prefix = tuple(process.engine_prefix("codex"))
    flags = probe.feature_flags(prefix, "identity")
    assert dict(zip(flags[1::2], flags[::2])) == {
        "apps": "--disable", "hooks": "--disable", "code_mode_host": "--enable", "unified_exec": "--disable"}


@pytest.mark.parametrize("after", [b"", b"bad", b"code_mode_host stable false\nhooks stable false",
                                   b"code_mode_host stable true\nhooks stable true", b"code_mode_host stable true"])
def test_features_invalid_or_ineffective_locks(monkeypatch, after):
    outputs = iter([b"code_mode_host stable true\nhooks stable false", after])
    monkeypatch.setattr(process.subprocess, "run", lambda *args, **kw: SimpleNamespace(returncode=0, stdout=next(outputs)))
    with pytest.raises(probe.ProbeError):
        probe.feature_flags(("fake",), "invalid")


def test_features_cmdline_over_limit_locks(monkeypatch):
    monkeypatch.setattr(process.subprocess, "run", lambda *args, **kw: pytest.fail("too long"))
    with pytest.raises(probe.ProbeError, match="너무 길어"):
        probe.feature_flags(("fake", "a" * 32767), "long")


def test_bind_over_limit_is_isolation_failure(tmp_path):
    # 연결 점검·차례가 같은 IsolationFailure 길(점검 실패 저장·409·engine_locked)로 가야 한다 — ValueError 면 500(순환 고침 리뷰)
    command = process.CodexCommand("m", [], ["-"])
    with pytest.raises(probe.IsolationFailure, match="너무 길어"):
        command.bind(["codex"], tmp_path / "catalog.json", ("--disable", "a" * 32767))


def test_snapshot_strips_async_user_tools(isolated):
    path = probe.install.codex_home() / "models_cache.json"
    data = json.loads(path.read_bytes())
    for row in data["models"]:
        row["experimental_supported_tools"] = [*probe.ASYNC_TOOLS, "clock"]
    data["models"][1]["visibility"] = "hide"
    path.write_text(json.dumps(data))
    pinned = probe.catalog()
    assert pinned.menu == [{"id": MODEL, "label": MODEL.title()}]
    assert all(row["experimental_supported_tools"] == ["clock"] for row in json.loads(pinned.path.read_bytes())["models"])


def test_async_question_is_not_execution_consent():
    assert "확인이 필요하면 질문하고 차례를 끝낸다" in chat.GUIDE
    for name in probe.ASYNC_TOOLS:
        body = request_body()
        body["input"][0]["tools"][0]["tools"].append({"type": "function", "name": name})
        with pytest.raises(probe.ProbeError, match=name):
            probe.validate_request(body, MODEL)
