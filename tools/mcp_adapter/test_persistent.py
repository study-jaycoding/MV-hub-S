"""Real stdio SDK, DPAPI and two clients against a non-generating local HTTP fixture."""
import json
import base64
import contextlib
import hashlib
import os
import re
import shutil
import subprocess
from pathlib import Path
import sys
import tempfile
import threading
import unittest
from types import SimpleNamespace
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from unittest.mock import patch
from uuid import uuid4

import anyio
from mcp import Client, StdioServerParameters
from mcp.client import advertise
from mcp.server.mcpserver.exceptions import ToolError

from local_setup import configure_client
from server import Broker, HUB_FEATURES, ADAPTER_VERSION, MAX_RESPONSE, MAX_RESULT_RESPONSE, MAX_GALLERY_RESPONSE, MAX_REFERENCE, RESULT_UI_URI, result_ui, write_result_display, validate_display_directory, present_result, attachment_file, _attachment_chunks
import server as adapter

# conversation(Codex) 연결의 지침·도구 목록 지문 — 2026-10-30 힉스필드 표시 기본 때는 바뀌지 않게 고정(옛 값 978d500d…, 2026.10.28.1),
# 2026-11-12 MV Agent 대화 기록 읽기(read_context kind 두 개·conversation_id·chat_cursor·지침 3문장)는 Codex 연결에도 들어가는 것이 맞아 새 값으로
CONVERSATION_SURFACE_SHA256 = "66f2652b6808570bfdc6c3498483820cbaf32fc2c0e80a76c56185465c2485d8"  # 11-20 외부 화면 도구·화면 표 안내 추가; 칸 표면은 별도 지문


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def reply(self, code, body, error_code=None):
        raw = json.dumps(body).encode()
        self.send_response(code)
        self.send_header("Content-Length", str(len(raw)))
        self.send_header("Content-Type", "application/json")
        if error_code is not None:
            self.send_header("X-MVHub-MCP-Error", error_code)
        self.end_headers()
        self.wfile.write(raw)

    def do_GET(self):
        self.server.probes.append(self.headers.get("X-MVHub-MCP-Secret"))
        self.reply(200, {"mcp_bridge": {"protocol": 1, "transport": "stdio-local", "persistent_protocol": 2, "hub_id": self.server.hub_id,
                    "features": getattr(self.server, "features", sorted(HUB_FEATURES))}})

    def do_POST(self):
        if self.path.startswith("/api/mcp/v2/client/references/import?"):
            left = int(self.headers["Content-Length"])
            chunks = []
            while left:
                data = self.rfile.read(min(left, 65536))
                if not data:
                    break
                chunks.append(data)
                left -= len(data)
            self.server.calls.append((self.path, b"".join(chunks)))
            if self.headers.get("X-MVHub-MCP-Secret") not in self.server.clients:
                return self.reply(403, {})
            return self.reply(200, {"reference": {"id": "reference-fixture"}, "stored": "copy"})
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        self.server.calls.append((self.path, body))
        client = self.server.clients.get(self.headers.get("X-MVHub-MCP-Secret"))
        if not client:
            return self.reply(403, {"private": "not returned"})
        if self.path == "/api/mcp/v2/client/connect":
            return self.reply(200, {"client_id": client, "can_execute": True, "workspace": {"scope": "personal"},
                                    **getattr(self.server, "connect_extra", {})})
        if self.path == "/api/mcp/v2/client/action":
            failure = getattr(self.server, "failure", None)
            if failure:
                return self.reply(failure[0], {"detail": "private upstream error"}, failure[1])
            if body["method"] == "read_context" and hasattr(self.server, "context_values"):
                return self.reply(200, self.server.context_values[body["args"]["kind"]])
            if body["method"] == "read_context" and body["args"].get("kind") == "models":
                return self.reply(200, {"models": [{"job_set_type": "nano_banana_flash", "display_name": "Nano Banana 2"}]})
            if body["method"] in {"prepare_generation_plan", "execute_generation_plan", "get_plan"} and hasattr(self.server, "plan_value"):
                return self.reply(200, self.server.plan_value)
            if body["method"] in {"get_result", "get_generation", "show_results", "wait_results"}:
                callback = getattr(self.server, "before_result", None)
                if callback:
                    self.server.before_result = None
                    callback()
                return self.reply(200, self.server.result_value)
            return self.reply(200, {"method": body["method"], "args": body["args"]})
        self.reply(404, {})


@unittest.skipUnless(os.name == "nt", "Windows protected profile")
class PersistentTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        self.http = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.http.hub_id = "b" * 64
        self.http.clients, self.http.calls, self.http.probes = {}, [], []
        self.http.result_value = {"generation_status": "running", "media": None}
        self.url = f"http://127.0.0.1:{self.http.server_port}"
        self.thread = threading.Thread(target=self.http.serve_forever, daemon=True)
        self.thread.start()

    def tearDown(self):
        self.http.shutdown()
        self.http.server_close()
        self.thread.join(3)
        self.temp.cleanup()

    def profile(self, display_mode="native"):
        credential = {"secret": uuid4().hex + uuid4().hex, "hub_id": self.http.hub_id, "url": self.url, "client_id": str(uuid4())}
        result = configure_client("other", {"python": sys.executable, "adapter": str(Path(__file__).with_name("server.py")), "url": self.url, "release": True}, credential, home=self.root, local_appdata=self.root)
        self.http.clients[credential["secret"]] = credential["client_id"]
        config = json.loads(result["config"])["mcpServers"]["mvhub"]
        if display_mode != "native":
            config["args"] += ["--display-mode", display_mode]
        return config, credential

    def attachment(self):
        session = str(uuid4())
        folder = self.root / "claude" / "project" / session / "images"
        folder.mkdir(parents=True)
        path = folder / "attached.png"
        path.write_bytes(b"\x89PNG\r\n\x1a\n" + b"x" * 128)
        return path, {"TEMP": str(self.root), "CLAUDE_CODE_SESSION_ID": session}

    def test_reference_stream_and_feature_gating(self):
        credential = {"secret": uuid4().hex + uuid4().hex, "url": self.url,
                      "hub_id": self.http.hub_id, "client_id": str(uuid4())}
        self.http.clients[credential["secret"]] = credential["client_id"]
        with patch("server.profile_settings", return_value=credential):
            broker = Broker(self.url, "isolated-profile")
        path, env = self.attachment()
        with patch.dict(os.environ, env):
            result = broker.import_reference(str(path), workspace_scope="personal", label="test")
            self.assertEqual(result["reference"]["id"], "reference-fixture")
            route, payload = self.http.calls[-1]
            self.assertIn("workspace_scope=personal", route)
            self.assertEqual(payload, path.read_bytes())
            self.http.features = []
            before = len(self.http.calls)
            for invoke in (lambda: broker.import_reference(str(path)),
                           lambda: broker.action("read_context", {"kind": "references", "asset_project": "x", "offset": 0})):
                with self.assertRaises(ToolError) as error:
                    invoke()
                self.assertIn("hub_outdated", str(error.exception))
            self.assertEqual(len(self.http.calls), before)
            broker.action("read_context", {"kind": "references", "asset_project": "x"})
            self.assertNotIn("offset", self.http.calls[-1][1]["args"])

    def test_registered_reference_tools_without_profile_installation(self):
        path, env = self.attachment()
        credential = {"secret": uuid4().hex + uuid4().hex, "url": self.url,
                      "hub_id": self.http.hub_id, "client_id": str(uuid4())}
        self.http.clients[credential["secret"]] = credential["client_id"]
        async def exercise():
            with patch.dict(os.environ, env), patch("server.profile_settings", return_value=credential):
                for mode, count in (("native", 16), ("conversation", 15)):
                    server = adapter.create_server(self.url, "isolated-profile", mode)
                    listing = await server.list_tools()
                    self.assertEqual(len(listing), count)
                    self.assertIn("import_reference", [tool.name for tool in listing])
                    description = next(tool.description for tool in listing if tool.name == "import_reference")
                    self.assertIn("stored가 original(linked)이면 붙인 그림 대신 그 원본 파일을 씁니다.", description)
                    self.assertIn("사용자가 일부러 고친 그림이면 asset_project 없이 부르세요.", description)
                    imported = await server.call_tool("import_reference", {
                        "file_path": str(path), "workspace_scope": "personal"})
                    self.assertFalse(imported.is_error, imported.content)
                    self.assertEqual(imported.structured_content["reference"]["id"], "reference-fixture")
                    await server.call_tool("read_context", {"kind": "references", "asset_project": "x"})
                    self.assertNotIn("offset", self.http.calls[-1][1]["args"])
                    await server.call_tool("read_context", {"kind": "references", "asset_project": "x", "offset": 0})
                    self.assertEqual(self.http.calls[-1][1]["args"]["offset"], 0)
                legacy = adapter.create_server(self.url)
                self.assertEqual(len(await legacy.list_tools()), 7)
        anyio.run(exercise)

    def test_panel_has_no_resources_or_templates_compared_with_native(self):
        credential = {"secret": uuid4().hex + uuid4().hex, "url": self.url,
                      "hub_id": self.http.hub_id, "client_id": str(uuid4())}

        async def exercise():
            with patch("server.profile_settings", return_value=credential):
                native = adapter.create_server(self.url, "isolated-profile", "native")
                panel = adapter.create_server(self.url, "isolated-profile", "native", panel=True)
                self.assertTrue(await native.list_resources())
                self.assertEqual(await panel.list_resources(), [])
                self.assertEqual(await panel.list_resource_templates(), [])
        anyio.run(exercise)

    def test_panel_plan_description_keeps_card_text_out_of_the_answer(self):
        # 칸 모드(docs/status/MVAgent_작은것3_2026-11-12.md) — 계획 카드 글을 답에 '>' 로 되풀이하지 않게. 일반 연결 설명은 그대로
        credential = {"secret": uuid4().hex + uuid4().hex, "url": self.url, "hub_id": self.http.hub_id, "client_id": str(uuid4())}
        async def exercise():
            with patch("server.profile_settings", return_value=credential):
                def pick(listing):
                    return next(tool.description for tool in listing if tool.name == "prepare_generation_plan")
                panel = pick(await adapter.create_server(self.url, "isolated-profile", "native", panel=True).list_tools())
                plain = pick(await adapter.create_server(self.url, "isolated-profile", "native").list_tools())
                return panel, plain
        panel, plain = anyio.run(exercise)
        self.assertIn("card_text 를 답에 옮겨 쓰거나 인용하지 말고", panel)
        self.assertNotIn("별도 텍스트로 안내", panel)
        self.assertIn("card_text를 사용자에게 별도 텍스트로 안내", plain)
        self.assertIn("card_text를 답에 옮겨 쓰거나 인용하지 말고", adapter.PANEL_INSTRUCTIONS)

    def test_screen_action_only_on_the_panel_connection(self):
        # 칸은 기존 인자 그대로, 일반 연결은 별도의 일회용 화면 표 스키마로 등록한다.
        credential = {"secret": uuid4().hex + uuid4().hex, "url": self.url, "hub_id": self.http.hub_id, "client_id": str(uuid4())}
        async def exercise():
            with patch("server.profile_settings", return_value=credential):
                panel = adapter.create_server(self.url, "isolated-profile", "native", panel=True)
                plain = adapter.create_server(self.url, "isolated-profile", "native")
                names = {tool.name for tool in await plain.list_tools()}
                tools = await panel.list_tools()
                self.assertEqual(len(tools), len(adapter.PANEL_TOOLS))
                self.assertEqual(len(tools), 11)
                generation = next(tool for tool in tools if tool.name == "get_generation")
                self.assertNotIn("display_directory", generation.input_schema["properties"])
                self.assertNotIn("mv_preview", generation.input_schema["properties"])
                with patch.object(adapter.Broker, "action", return_value={"generation_status": "done", "asset_count": 1,
                                  "media": "outside", "folder_path": "outside", "display_context": {"preview_key": "outside"}}):
                    info = await panel.call_tool("get_generation", {"generation_id": str(uuid4()), "workspace_scope": "personal"})
                    self.assertIn("generation_status", str(info))
                    self.assertNotIn("outside", str(info))
                with patch.object(adapter.Broker, "connect", return_value={}):
                    connection = await panel.call_tool("connect", {})
                    self.assertIn(str(len(adapter.PANEL_TOOLS)), str(connection))
                with patch.object(adapter.Broker, "action", return_value={}) as dispatch:
                    for name, key in (("library.move", "project_id"), ("library.set_color", "color")):
                        body = {"name": name, "args": {"generation_ids": ["mine"], key: None}}
                        await panel.call_tool("screen_action", body)
                        dispatch.assert_called_with("screen_action", body)
                    await panel.call_tool("read_context", {"kind": "trash", "offset": 25})
                    dispatch.assert_called_with("read_context", {"kind": "trash", "offset": 25, "limit": 20})
                described = next(tool.description for tool in tools if tool.name == "screen_action")
                await panel.call_tool("screen_action", {"name": "canvas.read_selection", "args": {"scene_id": "s1"}})
                return names, described
        names, described = anyio.run(exercise)
        self.assertIn("screen_action", names)
        self.assertIn("회색(비활성)", described)
        self.assertIn("같은 동작을 자동으로 다시 내지 마세요", described)
        path, body = self.http.calls[-1][:2]
        self.assertEqual((path, body), ("/api/mcp/v2/client/action",
                                        {"method": "screen_action", "args": {"name": "canvas.read_selection", "args": {"scene_id": "s1"}}}))

    def test_attachment_boundary_and_bad_hosts(self):
        path, env = self.attachment()
        with patch.dict(os.environ, env):
            with attachment_file(str(path)) as (stream, size):
                self.assertEqual(b"".join(_attachment_chunks(stream, size)), path.read_bytes())
            outside = self.root / "outside.png"
            outside.write_bytes(path.read_bytes())
            other = path.parent.parent.parent / str(uuid4()) / "images"
            other.mkdir(parents=True)
            other_file = other / "other.png"
            other_file.write_bytes(path.read_bytes())
            for value in (str(outside), str(other_file), str(path) + ":stream",
                          "\\\\server\\share\\a.png", "\\\\?\\" + str(path), "\\\\.\\C:\\a.png"):
                with self.subTest(path=value), self.assertRaises(ToolError):
                    with attachment_file(value):
                        self.fail("unsafe file opened")
            for value in ("", "not-a-uuid", str(uuid4())):
                with patch.dict(os.environ, {"CLAUDE_CODE_SESSION_ID": value}), self.assertRaises(ToolError):
                    with attachment_file(str(path)):
                        self.fail("wrong session opened")
            duplicate = self.root / "claude" / "second-project" / env["CLAUDE_CODE_SESSION_ID"] / "images"
            duplicate.mkdir(parents=True)
            with self.assertRaises(ToolError):
                with attachment_file(str(path)):
                    self.fail("ambiguous session opened")

    def test_attachment_reparse_and_replacement_are_rejected(self):
        path, env = self.attachment()
        real_stat = Path.lstat
        def reparse(candidate, *args, **kwargs):
            if candidate == path.parent.parent:
                return SimpleNamespace(st_mode=0, st_file_attributes=0x400)
            return real_stat(candidate, *args, **kwargs)
        with patch.dict(os.environ, env), patch.object(Path, "lstat", reparse), self.assertRaises(ToolError):
            with attachment_file(str(path)):
                self.fail("reparse parent opened")
        original = adapter._open_attachment
        def replace(candidate):
            replacement = path.with_name("replacement.png")
            replacement.write_bytes(path.read_bytes() + b"replaced")
            replacement.replace(path)
            return original(candidate)
        with patch.dict(os.environ, env), patch.object(adapter, "_open_attachment", replace), self.assertRaises(ToolError):
            with attachment_file(str(path)):
                self.fail("replaced file opened")

    def test_attachment_folder_cannot_move_between_normalization_and_open(self):
        path, env = self.attachment()
        credential = {"secret": uuid4().hex + uuid4().hex, "url": self.url,
                      "hub_id": self.http.hub_id, "client_id": str(uuid4())}
        self.http.clients[credential["secret"]] = credential["client_id"]
        with patch("server.profile_settings", return_value=credential):
            broker = Broker(self.url, "isolated-profile")
        original = adapter._canonical_attachment_folder
        for target in (path.parent, path.parent.parent):
            with self.subTest(folder=target.name):
                moved = target.with_name(target.name + "-moved")
                blocked = []
                @contextlib.contextmanager
                def rename_after_normalization(kernel, folder):
                    with original(kernel, folder) as canonical:
                        (folder / "new-attachment.png").write_bytes(path.read_bytes())
                        try:
                            os.rename(target, moved)
                        except OSError as error:
                            blocked.append(error)
                            raise
                        os.rename(moved, target)
                        yield canonical
                with patch.dict(os.environ, env), patch.object(
                        adapter, "_canonical_attachment_folder", rename_after_normalization):
                    with self.assertRaises(ToolError):
                        broker.import_reference(str(path))
                self.assertEqual(len(blocked), 1)
                self.assertEqual(self.http.calls, [])
                # The failure path must release the folder handle as well.
                os.rename(target, moved)
                os.rename(moved, target)

    def test_attachment_rejects_canonical_folder_mismatch_before_upload(self):
        path, env = self.attachment()
        credential = {"secret": uuid4().hex + uuid4().hex, "url": self.url,
                      "hub_id": self.http.hub_id, "client_id": str(uuid4())}
        self.http.clients[credential["secret"]] = credential["client_id"]
        with patch("server.profile_settings", return_value=credential):
            broker = Broker(self.url, "isolated-profile")
        other = self.root / "junction-target"
        with patch.dict(os.environ, env), patch.object(
                adapter, "_final_attachment_path", side_effect=[other, other / path.name]) as final_path:
            with self.assertRaises(ToolError):
                broker.import_reference(str(path))
        self.assertEqual(final_path.call_count, 1)
        self.assertEqual(self.http.calls, [])
        moved = path.parent.with_name("images-moved")
        os.rename(path.parent, moved)
        os.rename(moved, path.parent)

    def test_attachment_accepts_short_temp_folder(self):
        import ctypes
        from ctypes import wintypes
        path, env = self.attachment()
        short = ctypes.WinDLL("kernel32", use_last_error=True).GetShortPathNameW
        short.argtypes = [wintypes.LPCWSTR, wintypes.LPWSTR, wintypes.DWORD]
        short.restype = wintypes.DWORD
        buffer = ctypes.create_unicode_buffer(32768)
        length = short(str(self.root), buffer, len(buffer))
        self.assertTrue(0 < length < len(buffer))
        short_root = Path(buffer.value)
        if short_root == self.root:
            self.skipTest("This volume has no distinct 8.3 name for the temporary folder")
        env["TEMP"] = str(short_root)
        short_path = short_root / path.relative_to(self.root)
        with patch.dict(os.environ, env), attachment_file(str(short_path)) as (stream, size):
            self.assertEqual(b"".join(_attachment_chunks(stream, size)), path.read_bytes())

    def test_attachment_type_size_and_bounded_reads(self):
        path, env = self.attachment()
        with patch.dict(os.environ, env):
            path.write_bytes(b"GIF89a")
            with self.assertRaises(ToolError):
                with attachment_file(str(path)):
                    self.fail("spoofed image opened")
            with path.open("wb") as output:
                output.write(b"\x89PNG\r\n\x1a\n")
                output.seek(MAX_REFERENCE - 1)
                output.write(b"x")
            with attachment_file(str(path)) as (stream, size):
                class LimitedRead:
                    def read(self, count):
                        self_assert = 0 < count <= 1024 * 1024
                        if not self_assert:
                            raise AssertionError("unbounded read")
                        return stream.read(count)
                self.assertEqual(sum(map(len, _attachment_chunks(LimitedRead(), size))), MAX_REFERENCE)
            with path.open("ab") as output:
                output.write(b"x")
            with self.assertRaises(ToolError):
                with attachment_file(str(path)):
                    self.fail("oversized image opened")

    def test_sdk_reference_tool_lists_counts_and_uses_same_handle(self):
        path, env = self.attachment()
        async def exercise():
            for mode, count in (("native", 16), ("conversation", 15)):
                config, _ = self.profile(mode)
                config["env"] = {**os.environ, **env}
                async with Client(StdioServerParameters(**config)) as client:
                    listing = (await client.list_tools()).tools
                    self.assertEqual(len(listing), count)
                    self.assertIn("import_reference", [tool.name for tool in listing])
                    result = await client.call_tool("import_reference", {"file_path": str(path), "workspace_scope": "personal"})
                    self.assertFalse(result.is_error, result.content)
                    ref = result.structured_content["reference"]["id"]
                    plan = await client.call_tool("prepare_generation_plan", {"title": "reference", "workspace_scope": "personal",
                        "items": [{"label": "one", "prompt": "hello", "model": "mock", "params": {}, "reference_ids": [ref]}]})
                    self.assertFalse(plan.is_error)
                    self.assertEqual(self.http.calls[-1][1]["args"]["items"][0]["reference_ids"], [ref])
                    await client.call_tool("read_context", {"kind": "references", "asset_project": "x"})
                    self.assertNotIn("offset", self.http.calls[-1][1]["args"])
                    await client.call_tool("read_context", {"kind": "references", "asset_project": "x", "offset": 0})
                    self.assertEqual(self.http.calls[-1][1]["args"]["offset"], 0)
        anyio.run(exercise)

    def test_profile_survives_new_adapter_and_revocation_is_immediate(self):
        config, credential = self.profile()
        path = config["args"][-1]
        for _ in range(2):
            broker = Broker(self.url, path)
            self.assertEqual(broker.connect()["client_id"], credential["client_id"])
            self.assertEqual(broker.action("read_context", {"kind": "workspace"})["method"], "read_context")
        self.http.clients.clear()
        with self.assertRaises(ToolError):
            broker.connect()
        self.assertNotIn(credential["secret"], json.dumps(self.http.calls))

    def test_panel_execute_rule_passes_through_connect_and_read_context(self):
        # MV Agent 칸 연결의 실행 규칙(execute_rule)은 어댑터가 그대로 AI 에게 넘긴다(docs/status/MVAgent_화면읽기_2026-11-10.md 3-3)
        config, _ = self.profile()
        rule = "MV Agent 칸 — 사용자가 이 대화에서 생성하라고 한 계획만"
        self.http.connect_extra = {"execute_rule": rule}
        self.http.context_values = {"workspace": {"workspace": {"scope": "personal"}, "can_execute": True, "execute_rule": rule}}
        broker = Broker(self.url, config["args"][-1])
        connected = broker.connect()
        self.assertEqual((connected["can_execute"], connected["execute_rule"]), (True, rule))
        self.assertEqual(broker.action("read_context", {"kind": "workspace"})["execute_rule"], rule)

    def test_agent_chat_kinds_pass_through_and_need_new_hub(self):
        # MV Agent 대화 기록 읽기(docs/status/MVAgent_대화기록_MCP읽기_2026-11-12.md 2-4·2-6) — 인자 전달, 옛 허브는 hub_outdated
        config, _ = self.profile()
        conversation = str(uuid4())
        async def exercise():
            async with Client(StdioServerParameters(**config)) as client:
                listed = await client.call_tool("read_context", {"kind": "agent_chats", "search": "고양이"})
                self.assertFalse(listed.is_error)
                args = self.http.calls[-1][1]["args"]
                self.assertEqual((args["kind"], args["search"], args.get("workspace_scope")), ("agent_chats", "고양이", None))
                one = await client.call_tool("read_context", {"kind": "agent_chat", "conversation_id": conversation, "chat_cursor": "abc"})
                self.assertFalse(one.is_error)
                args = self.http.calls[-1][1]["args"]
                self.assertEqual((args["conversation_id"], args["chat_cursor"]), (conversation, "abc"))
            self.http.features = sorted(HUB_FEATURES - {"agent_chat_read"})
            async with Client(StdioServerParameters(**config)) as client:
                self.assertEqual((await client.call_tool("check_connection", {})).structured_content["reload_required"], "hub")
                before = len(self.http.calls)
                refused = await client.call_tool("read_context", {"kind": "agent_chats"})
                self.assertTrue(refused.is_error)
                self.assertEqual(refused.structured_content["error"]["code"], "hub_outdated")
                self.assertEqual(len(self.http.calls), before)
                self.assertFalse((await client.call_tool("read_context", {"kind": "workspaces"})).is_error)  # 기존 조회는 그대로
        anyio.run(exercise)

    def test_exact_reference_inputs_pass_through_and_need_new_hub(self):
        # 끌어다 붙인 자료 정확히 찾기(docs/status/MVAgent_끌어다넣기_2026-11-12.md 2-4) — 인자 전달, reference_exact 없는 허브는 hub_outdated
        config, _ = self.profile()
        async def exercise():
            async with Client(StdioServerParameters(**config)) as client:
                found = await client.call_tool("read_context", {"kind": "references", "generation_ids": ["gen-1", "gen-2"]})
                self.assertFalse(found.is_error)
                args = self.http.calls[-1][1]["args"]
                self.assertEqual((args["kind"], args["generation_ids"], "asset_paths" in args), ("references", ["gen-1", "gen-2"], False))
                assets = await client.call_tool("read_context", {"kind": "references", "asset_project": "my-assets",
                                                                 "asset_paths": ["e001/apple.png"]})
                self.assertFalse(assets.is_error)
                self.assertEqual(self.http.calls[-1][1]["args"]["asset_paths"], ["e001/apple.png"])
                too_many = await client.call_tool("read_context", {"kind": "references", "generation_ids": [f"g{i}" for i in range(9)]})
                self.assertTrue(too_many.is_error)
            self.http.features = sorted(HUB_FEATURES - {"reference_exact"})
            async with Client(StdioServerParameters(**config)) as client:
                before = len(self.http.calls)
                refused = await client.call_tool("read_context", {"kind": "references", "generation_ids": ["gen-1"]})
                self.assertTrue(refused.is_error)
                self.assertEqual(refused.structured_content["error"]["code"], "hub_outdated")
                self.assertEqual(len(self.http.calls), before)
                self.assertFalse((await client.call_tool("read_context", {"kind": "references"})).is_error)  # 기존 조회는 그대로
        anyio.run(exercise)

    def test_wrong_hub_never_receives_profile_credential(self):
        config, _ = self.profile()
        broker = Broker(self.url, config["args"][-1])
        self.http.hub_id = "c" * 64
        self.assertEqual(broker.check_connection()["status"], "wrong_app")
        with self.assertRaises(ToolError):
            broker.connect()
        self.assertEqual(self.http.calls, [])
        self.assertTrue(all(value is None for value in self.http.probes))

    def test_missing_hub_identity_is_unavailable_without_credentials(self):
        # 허브가 잠시 DB 를 못 읽어 health 에 hub_id 가 빠졌다 — '다른 앱'이 아니라 '잠시 뒤', 연결 비밀은 보내지 않는다(Codex 리뷰 ①)
        config, _ = self.profile()
        broker = Broker(self.url, config["args"][-1])
        self.http.hub_id = None
        self.assertEqual(broker.check_connection()["status"], "unavailable")
        with self.assertRaises(ToolError):
            broker.connect()
        self.assertEqual(self.http.calls, [])
        self.assertTrue(all(value is None for value in self.http.probes))

    def test_upstream_outage_is_retryable_and_not_a_permission_problem(self):
        # 공유 서버 장애는 '권한 없음 → 다시 연결'이 아니다(Codex 리뷰 ②) — 잠시 뒤 확인, 생성은 다시 내지 않는다
        config, _ = self.profile()
        broker = Broker(self.url, config["args"][-1])
        self.http.failure = (502, "upstream_unavailable")
        with self.assertRaises(ToolError) as caught:
            broker.action("execute_generation_plan", {"plan_id": "p"})
        error = json.loads(str(caught.exception))["error"]
        self.assertEqual((error["code"], error["retryable"], error["next_action"]), ("upstream_unavailable", True, "check_connection"))
        self.assertIn("다시 제출하지 마세요", error["message"])

    def test_real_sdk_two_clients_without_browser_or_codes(self):
        first, _ = self.profile()
        second, _ = self.profile()
        async def exercise():
            with anyio.fail_after(30):
                async with Client(StdioServerParameters(**first)) as one, Client(StdioServerParameters(**second)) as two:
                    for client in (one, two):
                        connected = await client.call_tool("connect", {})
                        self.assertFalse(connected.is_error)
                        self.assertNotIn("pair_code", connected.structured_content)
                        self.assertEqual(connected.structured_content["status"], "connected")
                        tools = await client.list_tools()
                        self.assertIn("add_to_canvas", {tool.name for tool in tools.tools})
                        context = await client.call_tool("read_context", {})
                        self.assertEqual(context.structured_content["args"]["kind"], "workspaces")
                        plan = await client.call_tool("prepare_generation_plan", {"title": "plain prompt", "workspace_scope": "team", "workspace_id": "team-one", "items": [{"label": "one", "prompt": "dolphin", "model": "mock", "params": {}}]})
                        self.assertFalse(plan.is_error)
                        self.assertEqual(plan.structured_content["args"]["workspace_id"], "team-one")
                        self.assertIsNone(plan.structured_content["args"]["items"][0]["project_id"])
                        bad = await client.call_tool("add_to_canvas", {"plan_id": "plan"})
                        self.assertTrue(bad.is_error)
                        attached = await client.call_tool("add_to_canvas", {"plan_id": "plan", "scene_id": "chosen-scene"})
                        self.assertFalse(attached.is_error)
        anyio.run(exercise)
        self.assertTrue(all(path.startswith("/api/mcp/v2/client/") for path, _ in self.http.calls))

    def test_workflow_uses_ids_from_each_registered_hub_on_arbitrary_ports(self):
        other = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        other.hub_id = "c" * 64
        other.clients, other.calls, other.probes = {}, [], []
        thread = threading.Thread(target=other.serve_forever, daemon=True)
        thread.start()

        async def exercise():
            for hub in (self.http, other):
                url = f"http://127.0.0.1:{hub.server_port}"
                ids = {kind: str(uuid4()) for kind in ("workspace", "project", "reference", "generation", "plan")}
                hub.context_values = {
                    "workspaces": {"workspaces": [{"scope": "team", "id": ids["workspace"]}]},
                    "projects": {"projects": [{"id": ids["project"], "name": "same name"}]},
                    "models": {"models": [{"job_set_type": "mock", "display_name": "Mock"}]},
                    "references": {"references": [{"id": ids["reference"]}]},
                    "generations": {"generations": [{"id": ids["generation"]}], "next_cursor": None},
                }
                hub.plan_value = {"plan_id": ids["plan"], "items": [{}]}
                item = {"generation_id": ids["generation"], "generation_status": "done",
                        "media": {"mime": "image/jpeg", "data_base64": "/9j/eP/Z"}}
                credential = {"secret": uuid4().hex + uuid4().hex, "hub_id": hub.hub_id,
                              "url": url, "client_id": str(uuid4())}
                setup = configure_client("other", {"python": sys.executable,
                    "adapter": str(Path(__file__).with_name("server.py")), "url": url, "release": True},
                    credential, home=self.root, local_appdata=self.root)
                hub.clients[credential["secret"]] = credential["client_id"]
                config = json.loads(setup["config"])["mcpServers"]["mvhub"]
                with anyio.fail_after(30):
                    async with Client(StdioServerParameters(**config)) as client:
                        async def call(name, args):
                            result = await client.call_tool(name, args)
                            self.assertFalse(result.is_error, result.content)
                            return result

                        self.assertEqual((await call("check_connection", {})).structured_content["hub_url"], url)
                        await call("connect", {})
                        spaces = (await call("read_context", {"kind": "workspaces"})).structured_content
                        scope = {"workspace_scope": "team", "workspace_id": spaces["workspaces"][0]["id"]}
                        found = {}
                        for kind in ("projects", "models", "references", "generations"):
                            found[kind] = (await call("read_context", {"kind": kind, **scope})).structured_content[kind][0]
                        plan = await call("prepare_generation_plan", {"title": "fixture only", **scope, "items": [{
                            "label": "one", "prompt": "fixture only", "model": found["models"]["job_set_type"],
                            "params": {}, "project_id": found["projects"]["id"],
                            "reference_ids": [found["references"]["id"]]}]})
                        plan_args = {"plan_id": plan.structured_content["plan_id"]}
                        await call("execute_generation_plan", plan_args)
                        hub.result_value = {"items": [{**item, "media": None}], "all_terminal": True, "all_done": True}
                        await call("wait_results", {**plan_args, "item_indexes": [0], "wait_seconds": 0})
                        hub.result_value = {"items": [item], "all_terminal": True, "all_done": True}
                        shown = await call("show_results", {**plan_args, "item_indexes": [0]})
                        self.assertEqual(sum(block.type == "image" for block in shown.content), 1)
                        hub.result_value = item
                        result_args = {"generation_id": found["generations"]["id"], **scope}
                        existing = await call("get_generation", result_args)
                        self.assertEqual(existing.structured_content["generation_id"], ids["generation"])
                        self.assertEqual(sum(block.type == "image" for block in existing.content), 1)
                        before = len(hub.calls)
                        hub.failure = (404, "not_found")
                        missing = await client.call_tool("get_generation", result_args)
                        self.assertTrue(missing.is_error)
                        error = missing.structured_content["error"]
                        self.assertEqual(error["next_action"], "read_context")
                        self.assertIn("현재 연결된 허브", error["message"])
                        self.assertEqual(len(hub.calls), before + 1)
                actions = [body for path, body in hub.calls if path.endswith("/action")]
                prepared = next(body["args"] for body in actions if body["method"] == "prepare_generation_plan")
                self.assertEqual(prepared["workspace_id"], ids["workspace"])
                self.assertEqual(prepared["items"][0]["project_id"], ids["project"])
                self.assertEqual(prepared["items"][0]["reference_ids"], [ids["reference"]])
                self.assertEqual([body["args"]["plan_id"] for body in actions if "plan_id" in body["args"]], [ids["plan"]] * 3)
                self.assertEqual([body["args"]["generation_id"] for body in actions if "generation_id" in body["args"]], [ids["generation"]] * 2)
                self.assertEqual(sum(body["method"] == "execute_generation_plan" for body in actions), 1)

        try:
            anyio.run(exercise)
        finally:
            other.shutdown()
            other.server_close()
            thread.join(3)

    def test_real_sdk_image_content_and_text_only_pending(self):
        config, _ = self.profile()
        # Transport fixture only; real JPEG decoding is covered by backend/integration tests.
        jpeg = b"\xff\xd8\xff" + b"x" * MAX_RESPONSE + b"\xff\xd9"
        encoded = base64.b64encode(jpeg).decode("ascii")
        async def exercise():
            with anyio.fail_after(30):
                async with Client(StdioServerParameters(**config)) as client:
                    for state in ("running", "failed"):
                        self.http.result_value = {"generation_status": state, "media": None}
                        result = await client.call_tool("get_result", {"plan_id": "p"})
                        self.assertFalse(result.is_error)
                        self.assertEqual([block.type for block in result.content], ["text"])
                        self.assertEqual(result.structured_content["generation_status"], state)
                    self.http.result_value = {"generation_status": "done", "generation_id": "g", "media": {"mime": "image/jpeg", "data_base64": encoded}}
                    result = await client.call_tool("get_result", {"plan_id": "p", "item_index": 1, "wait_seconds": 25})
                    self.assertFalse(result.is_error)
                    self.assertEqual(self.http.calls[-1][1]["args"]["wait_seconds"], 25)
                    self.assertEqual([block.type for block in result.content], ["text", "image"])
                    self.assertEqual(base64.b64decode(result.content[1].data), jpeg)
                    self.assertEqual(result.content[1].mime_type, "image/jpeg")
                    self.assertNotIn("data_base64", result.content[0].text)
                    self.assertNotIn("media", result.structured_content)
                    self.assertNotIn("hub_url", result.structured_content)
                    self.assertNotIn(self.url, result.content[0].text)
                    for media in ({"mime": "image/svg+xml", "data_base64": encoded}, {"mime": "image/jpeg", "data_base64": "bad!"}):
                        self.http.result_value["media"] = media
                        rejected = await client.call_tool("get_result", {"plan_id": "p"})
                        self.assertTrue(rejected.is_error)
                        self.assertFalse(any(block.type == "image" for block in rejected.content))
                    bad_index = await client.call_tool("get_result", {"plan_id": "p", "item_index": -1})
                    self.assertTrue(bad_index.is_error)
                    for wait in (-1, 26, 1.5, True, "1"):
                        invalid_wait = await client.call_tool("get_result", {"plan_id": "p", "wait_seconds": wait})
                        self.assertTrue(invalid_wait.is_error)
        anyio.run(exercise)
        self.assertTrue(all(body["method"] == "get_result" for _, body in self.http.calls))

    def test_preview_response_limit_does_not_widen_other_actions(self):
        config, _ = self.profile()
        broker = Broker(self.url, config["args"][-1])
        with patch.object(broker, "check_connection", return_value={"status": "available", "hub_features": sorted(HUB_FEATURES)}), patch.object(broker, "request", return_value={}) as request:
            broker.action("get_result", {})
            self.assertEqual(request.call_args.kwargs["maximum"], MAX_RESULT_RESPONSE)
            self.assertEqual(request.call_args.kwargs["timeout"], 90)
            broker.action("show_results", {})
            self.assertEqual(request.call_args.kwargs["maximum"], MAX_GALLERY_RESPONSE)
            broker.action("wait_results", {"wait_seconds": 25})
            self.assertEqual(request.call_args.kwargs["maximum"], MAX_RESPONSE)
            self.assertEqual(request.call_args.kwargs["timeout"], 115)
            broker.action("get_result", {"wait_seconds": 25})
            self.assertEqual(request.call_args.kwargs["timeout"], 115)
            broker.action("get_plan", {})
            self.assertEqual(request.call_args.kwargs["maximum"], MAX_RESPONSE)
            self.assertEqual(request.call_args.kwargs["timeout"], 90)
        self.http.result_value = {"data": "x" * (MAX_RESULT_RESPONSE + 1)}
        with self.assertRaises(ToolError):
            broker.action("get_result", {})

    def test_display_file_roundtrip_and_failures_never_duplicate_image(self):
        config, _ = self.profile("conversation")
        output = self.root / "display"
        output.mkdir()
        encoded = base64.b64encode(b"\xff\xd8\xfftransport-fixture\xff\xd9").decode("ascii")
        async def exercise():
            with anyio.fail_after(30):
                async with Client(StdioServerParameters(**config)) as client:
                    tools = await client.list_tools()
                    tool = next(t for t in tools.tools if t.name == "get_result")
                    self.assertFalse(tool.annotations.read_only_hint)
                    self.assertFalse(tool.annotations.destructive_hint)
                    self.assertFalse(tool.annotations.idempotent_hint)
                    args = {"plan_id": "p", "wait_seconds": 25, "display_directory": str(output)}
                    pending = await client.call_tool("get_result", args)
                    self.assertEqual(pending.meta["display"]["status"], "unavailable")
                    self.assertEqual(list(output.iterdir()), [])
                    self.http.result_value = {"generation_status": "done", "media": {"mime": "image/jpeg", "data_base64": "bad!"}}
                    bad = await client.call_tool("get_result", args)
                    self.assertTrue(bad.is_error)
                    self.assertEqual(list(output.iterdir()), [])
                    self.http.result_value = {"generation_status": "done", "label": "<script>untrusted</script>", "media": {"mime": "image/jpeg", "data_base64": encoded}}
                    files = []
                    for _ in range(2):
                        result = await client.call_tool("get_result", args)
                        self.assertFalse(result.is_error)
                        display = result.meta["display"]
                        self.assertEqual(display["status"], "ready")
                        path = Path(display["path"])
                        files.append(path)
                        self.assertEqual(path.parent, output.resolve())
                        html = path.read_text(encoding="utf-8")
                        self.assertEqual(re.search(r"base64,([A-Za-z0-9+/=]+)", html).group(1), encoded)
                        self.assertFalse(any(c.type == "image" for c in result.content))
                        self.assertEqual(result.structured_content["delivery"]["mode"], "conversation")
                        self.assertEqual(html.count("<img "), 1)
                        self.assertNotIn("<script", html)
                        self.assertNotIn("http", html)
                        self.assertLess(len(html.encode()), 1_000_000)
                        self.assertEqual(json.loads(result.content[0].text)["display"], display)
                        self.assertEqual(result.structured_content["display"], display)
                        self.assertEqual(json.loads(display["reference"].removeprefix("visualize").removesuffix("")), {"path": path.as_posix()})
                        self.assertEqual(set(self.http.calls[-1][1]["args"]), {"plan_id", "item_index", "asset_index", "wait_seconds"})
                    self.assertNotEqual(*files)
                    self.assertTrue(all(p.exists() for p in files))
                    failing = self.root / "vanishing"
                    failing.mkdir()
                    self.http.before_result = failing.rmdir
                    failed = await client.call_tool("get_result", {**args, "display_directory": str(failing)})
                    self.assertFalse(failed.is_error)
                    self.assertEqual(failed.structured_content["generation_status"], "done")
                    self.assertEqual(failed.meta["display"]["status"], "error")
                    self.assertFalse(any(c.type == "image" for c in failed.content))
                    self.assertFalse(failed.structured_content["delivery"]["card_in_display"])
                    self.assertTrue(failed.structured_content["delivery"]["repeat_card_text"])
        anyio.run(exercise)
        self.assertTrue(all(body["method"] == "get_result" for _, body in self.http.calls))

    def test_invalid_display_path_rejected_before_hub_request(self):
        config, _ = self.profile("conversation")
        regular = self.root / "regular.txt"
        regular.write_text("keep")
        async def exercise():
            with anyio.fail_after(30):
                async with Client(StdioServerParameters(**config)) as client:
                    for name, args in (("get_result", {"plan_id": "p"}),
                                       ("show_results", {"plan_id": str(uuid4()), "item_indexes": [0]}),
                                       ("get_generation", {"generation_id": str(uuid4()), "workspace_scope": "personal"})):
                        for directory in ("relative", "C:relative", "\\rooted", "\\\\server\\share", "//server/share", "\\\\?\\C:\\", str(regular), str(self.root / "missing"), str(self.root) + "\x00", "x" * 1025):
                            result = await client.call_tool(name, {**args, "display_directory": directory})
                            self.assertTrue(result.is_error, (name, repr(directory)))
        anyio.run(exercise)
        self.assertEqual(self.http.calls, [])
        self.assertEqual(regular.read_text(), "keep")

    def test_display_does_not_overwrite_collision_or_leave_partial_file(self):
        output = self.root / "display"
        output.mkdir()
        existing = output / "mvhub-preview-fixed.html"
        existing.write_text("keep")
        with patch("server.secrets.token_hex", return_value="fixed"):
            with self.assertRaises(FileExistsError):
                write_result_display("data", output)
        self.assertEqual(existing.read_text(), "keep")
        original = Path.open
        def failing_open(path, *args, **kwargs):
            stream = original(path, *args, **kwargs)
            stream.write = lambda _: (_ for _ in ()).throw(OSError("private error"))
            return stream
        with patch.object(Path, "open", failing_open):
            with self.assertRaises(OSError):
                write_result_display("data", output)
        self.assertEqual(list(output.iterdir()), [existing])

    def test_mapped_network_display_drive_is_rejected(self):
        with patch("ctypes.windll.kernel32.GetDriveTypeW", return_value=4):
            with self.assertRaises(ToolError):
                validate_display_directory(str(self.root))

    def test_common_card_distinguishes_scope_and_stays_outside_html(self):
        item = {"model": "test-model", "params": {"aspect_ratio": "16:9", "resolution": "1k", "prompt": "DO NOT DISPLAY"},
                "folder_path": "<script>alert(1)</script>", "project_id": "project"}
        metadata = {"presentation": {"version": 1, "scope": "plan", "message": "전체 계획 · 생성 중 · 완료 1/3"},
                    "workspace": {"scope": "team", "name": "<team>"}}
        plan = present_result({**metadata, "items": [item]})
        selected = present_result({**metadata, **item, "presentation": {
            "version": 1, "scope": "item", "item_index": 0, "message": "선택 항목 1 · 생성 완료 · 완료 1/1"}})
        self.assertNotEqual(plan["card_text"], selected["card_text"])
        self.assertIn("전체 계획", plan["card_text"])
        self.assertIn("선택 항목 1", selected["card_text"])
        self.assertEqual(plan["card_text"].splitlines()[1:], selected["card_text"].splitlines()[1:])
        self.assertNotIn("프로젝트 ID", selected["card_text"])
        self.assertNotIn("test-model", selected["card_text"])
        self.assertIn("저장 위치:", selected["card_text"])
        self.assertNotIn("DO NOT DISPLAY", selected["card_text"])
        saved = write_result_display("safe-base64", self.root)
        html = Path(saved["path"]).read_text(encoding="utf-8")
        self.assertNotIn("<script>", html)
        self.assertNotIn(selected["card_text"], html)
        self.assertNotIn("<p", html)
        self.assertEqual(saved["rendered"], "unverified")

    def test_friendly_card_preserves_partial_failures_and_ids_only_in_data(self):
        result = {"title": "바나나", "workspace": {"scope": "team", "id": "secret-id", "name": "작업실"},
                  "items": [{"model": "nano_banana_flash", "project_id": "internal-project-id", "folder_path": "e001/c0010",
                             "params": {"aspect_ratio": "16:9"}}],
                  "presentation": {"version": 1, "stage": "running", "scope": "plan",
                                   "details": {"total": 3, "completed": 1, "by_stage": {"failed": 1, "running": 1, "completed": 1}}}}
        card = present_result(result, {"nano_banana_flash": "Nano Banana 2"})["card_text"]
        for value in ("바나나 생성 중입니다.", "완료 1/3", "실패 1", "Nano Banana 2 · 16:9", "작업실 / e001/c0010"):
            self.assertIn(value, card)
        for value in ("nano_banana_flash", "internal-project-id", "secret-id"):
            self.assertNotIn(value, card)
        self.assertEqual(result["items"][0]["project_id"], "internal-project-id")

    def test_sdk_live_card_uses_read_only_results_and_catalog_on_new_session(self):
        config, _ = self.profile()
        plan = str(uuid4())
        item = {"label": "바나나", "model": "nano_banana_flash", "workspace": {"scope": "personal"},
                "params": {"aspect_ratio": "16:9"},
                "presentation": {"version": 1, "scope": "item", "stage": "completed", "item_index": 0},
                "media": {"mime": "image/jpeg", "data_base64": "/9j/eP/Z"}}
        self.http.result_value = {"items": [item], "all_terminal": True, "all_done": True}
        self.http.plan_value = {"plan_id": plan, "items": [{}]}
        async def exercise():
            async with Client(StdioServerParameters(**config)) as client:
                listing = {t.name: t for t in (await client.list_tools()).tools}
                self.assertNotIn("ui", listing["execute_generation_plan"].meta or {})
                reader = listing["read_display_results"]
                self.assertTrue(reader.annotations.read_only_hint)
                self.assertEqual(reader.meta["ui"]["visibility"], ["app"])
                self.assertNotIn("display_directory", reader.input_schema["properties"])
                before = set(self.root.rglob("*"))
                result = await client.call_tool("read_display_results", {"plan_id": plan, "item_indexes": [0]})
                self.assertFalse(result.is_error)
                self.assertIn("Nano Banana 2", result.structured_content["card_text"])
                self.assertEqual(set(self.root.rglob("*")), before)
                self.assertEqual(len([b for b in result.content if b.type == "image"]), 1)
                forbidden = await client.call_tool("read_display_results", {"plan_id": plan, "item_indexes": [0], "display_directory": str(self.root)})
                self.assertNotIn("display", forbidden.structured_content["items"][0])
                self.assertEqual(set(self.root.rglob("*")), before)
                executed = await client.call_tool("execute_generation_plan", {"plan_id": plan})
                self.assertNotIn("live_plan_id", executed.structured_content)
        anyio.run(exercise)
        self.assertEqual([b["method"] for _, b in self.http.calls], ["show_results", "read_context", "show_results", "execute_generation_plan"])

    def test_two_display_modes_get_identical_card_and_exactly_one_image_path(self):
        configs = [self.profile()[0], self.profile("conversation")[0]]
        self.http.result_value = {
            "generation_status": "done", "model": "test-model", "params": {"resolution": "1k"},
            "workspace": {"scope": "personal"}, "presentation": {"version": 1, "scope": "item", "stage": "completed", "message": "생성 완료 · 완료 1/1"},
            "media": {"mime": "image/jpeg", "data_base64": base64.b64encode(b"\xff\xd8\xffx\xff\xd9").decode()},
        }
        async def exercise():
            cards = []
            with anyio.fail_after(30):
                for index, cfg in enumerate(configs):
                    async with Client(StdioServerParameters(**cfg)) as client:
                        args = {"plan_id": "p"}
                        if index:
                            args["display_directory"] = str(self.root)
                        result = await client.call_tool("get_result", args)
                        self.assertFalse(result.is_error)
                        cards.append(result.structured_content["card_text"])
                        self.assertEqual(any(c.type == "image" for c in result.content), index == 0)
                        if index:
                            self.assertEqual(len(result.content), 1)
                            fragment = Path(result.meta["display"]["path"]).read_text(encoding="utf-8")
                            self.assertNotIn(cards[-1], fragment)
                            self.assertNotIn('<p', fragment)
                            self.assertEqual(fragment.count('<img '), 1)
                            self.assertEqual(result.structured_content["delivery"], {
                                "mode": "conversation", "card_in_display": False, "repeat_card_text": True})
                            self.assertEqual(json.loads(result.content[0].text)["card_text"], cards[-1])
                        else:
                            self.assertEqual(result.content[-1].text, cards[-1])
                            self.assertNotIn("display", result.structured_content)
                self.assertEqual(*cards)
        anyio.run(exercise)

    def test_real_sdk_result_app_resource_and_path_free_default(self):
        config, _ = self.profile()
        self.http.result_value = {"generation_status": "done", "media": {
            "mime": "image/jpeg", "data_base64": base64.b64encode(b"\xff\xd8\xfftest\xff\xd9").decode()}}
        async def exercise():
            async with Client(StdioServerParameters(**config)) as client:
                tools = await client.list_tools()
                tool = next(t for t in tools.tools if t.name == "get_result")
                self.assertNotIn("resourceUri", (tool.meta or {}).get("ui", {}))
                resource = await client.read_resource(RESULT_UI_URI)
                self.assertEqual(resource.contents[0].mime_type, "text/html;profile=mcp-app")
                self.assertEqual(resource.contents[0].text, result_ui())
                self.assertFalse(resource.contents[0].meta["ui"]["prefersBorder"])
                before = set(self.root.rglob("*"))
                result = await client.call_tool("get_result", {"plan_id": "p"})
                self.assertFalse(result.is_error)
                self.assertNotIn("display", result.meta or {})
                self.assertEqual(set(self.root.rglob("*")), before)
                self.assertEqual(sum(b.type == "image" for b in result.content), 1)
                self.assertNotIn("hub_url", result.structured_content)
                self.assertNotIn("display", result.structured_content)
        anyio.run(exercise)

    def test_sdk_capability_negotiation_and_old_hub_diagnosis(self):
        config, _ = self.profile()
        async def exercise():
            for supported in (False, True):
                extensions = [advertise("io.modelcontextprotocol/ui", {"mimeTypes": ["text/html;profile=mcp-app"]})] if supported else []
                async with Client(StdioServerParameters(**config), extensions=extensions) as client:
                    self.assertIn("io.modelcontextprotocol/ui", client.server_capabilities.extensions)
                    self.assertEqual(client.server_info.version, ADAPTER_VERSION)
                    resource = await client.read_resource(RESULT_UI_URI)
                    self.assertEqual(resource.contents[0].text, result_ui())
                    response = await client.call_tool("check_connection", {})
                    self.assertFalse(response.is_error)
                    info = response.structured_content
                    self.assertEqual(info["apps_negotiated"], supported)
                    self.assertEqual(info["adapter"], {"version": ADAPTER_VERSION, "tools": 16})
                    self.assertIsNone(info["reload_required"])
                    listing = {t.name: t for t in (await client.list_tools()).tools}
                    self.assertTrue(all(not (t.meta or {}).get("ui", {}).get("resourceUri") for t in listing.values()))
                    self.assertEqual(listing["read_display_results"].meta["ui"]["visibility"], ["app"])
                    before = set(self.root.rglob("*"))
                    for name, args in (("get_result", {"plan_id": "p"}),
                                       ("get_generation", {"generation_id": str(uuid4()), "workspace_scope": "personal"}),
                                       ("show_results", {"plan_id": str(uuid4()), "item_indexes": [0]})):
                        item = {"media": {"mime": "image/jpeg", "data_base64": "/9j/eP/Z"}}
                        self.http.result_value = {"items": [item]} if name == "show_results" else item
                        result = await client.call_tool(name, args)
                        self.assertFalse(result.is_error)
                        self.assertEqual(sum(b.type == "image" for b in result.content), 1)
                        self.assertNotIn("display", result.structured_content)
                    self.assertEqual(set(self.root.rglob("*")), before)
            self.http.features = []
            async with Client(StdioServerParameters(**config)) as client:
                response = await client.call_tool("check_connection", {})
                self.assertEqual(response.structured_content["status"], "available")
                self.assertEqual(response.structured_content["reload_required"], "hub")
                before = len(self.http.calls)
                refused = await client.call_tool("estimate_plan", {"plan_id": str(uuid4())})
                self.assertTrue(refused.is_error)
                self.assertEqual(refused.structured_content["error"]["code"], "hub_outdated")
                self.assertEqual(len(self.http.calls), before)
        anyio.run(exercise)

    def test_sdk_apps_import_fallback_keeps_native_images(self):
        config, _ = self.profile()
        self.http.result_value = {"media": {"mime": "image/jpeg", "data_base64": "/9j/eP/Z"}}
        original = config["args"]
        script = "import sys,runpy; sys.modules['mcp.server.apps']=None; sys.path.insert(0," + repr(str(Path(__file__).parent)) + "); sys.argv=" + repr(original) + "; runpy.run_path(sys.argv[0],run_name='__main__')"
        config["args"] = ["-c", script]
        async def exercise():
            async with Client(StdioServerParameters(**config)) as client:
                tools = await client.list_tools()
                self.assertEqual(len(tools.tools), 16)
                self.assertTrue(all(not (t.meta or {}).get("ui", {}).get("resourceUri") for t in tools.tools))
                image = await client.call_tool("get_result", {"plan_id": "p"})
                self.assertFalse(image.is_error)
                self.assertTrue(any(b.type == "image" for b in image.content))
        anyio.run(exercise)

    def test_sdk_batch_wait_gallery_and_generation_selector(self):
        config, _ = self.profile()
        plan = str(uuid4())
        async def exercise():
            async with Client(StdioServerParameters(**config)) as client:
                tools = {t.name: t for t in (await client.list_tools()).tools}
                self.assertFalse((tools["wait_results"].meta or {}).get("ui"))
                self.assertNotIn("resourceUri", (tools["show_results"].meta or {}).get("ui", {}))
                self.http.result_value = {"items": [{"item_index": 0, "generation_status": "running"}], "all_terminal": False}
                waiting = await client.call_tool("wait_results", {"plan_id": plan, "item_indexes": [0]})
                self.assertFalse(waiting.is_error)
                self.assertFalse(any(b.type == "image" for b in waiting.content))
                self.http.result_value = {"items": [{"item_index": 0, "note": "failed", "media": None},
                    {"item_index": 1, "note": "done", "media": {"mime": "image/jpeg", "data_base64": "/9j/eP/Z"}}]}
                gallery = await client.call_tool("show_results", {"plan_id": plan, "item_indexes": [0, 1]})
                self.assertFalse(gallery.is_error)
                self.assertEqual(sum(b.type == "image" for b in gallery.content), 1)
                self.assertEqual([b.type for b in gallery.content], ["text", "image", "text"])
                self.assertEqual(gallery.content[-1].text, gallery.structured_content["card_text"])
                self.assertEqual(gallery.content[-1].text, "failed\n\ndone")
                self.assertIsNone(gallery.structured_content["items"][0]["image_index"])
                self.assertEqual(gallery.structured_content["items"][1]["image_index"], 0)
                self.assertNotIn("media", gallery.structured_content["items"][1])
                self.http.result_value["items"][0]["media"] = {"mime": "image/jpeg", "data_base64": "bad!"}
                broken = await client.call_tool("show_results", {"plan_id": plan, "item_indexes": [0, 1]})
                self.assertFalse(broken.is_error)
                self.assertEqual(sum(b.type == "image" for b in broken.content), 1)
                self.assertEqual(broken.content[-1].text, broken.structured_content["card_text"])
                self.assertIn("미리보기를 읽지 못했습니다", broken.structured_content["items"][0]["card_text"])
                for indexes in ([], list(range(9)), [-1], [True]):
                    bad = await client.call_tool("wait_results", {"plan_id": plan, "item_indexes": indexes})
                    self.assertTrue(bad.is_error)
                self.http.result_value = {"generation_id": plan, "media": {"mime": "image/jpeg", "data_base64": "/9j/eP/Z"}}
                one = await client.call_tool("get_generation", {"generation_id": plan, "workspace_scope": "personal"})
                self.assertFalse(one.is_error)
                self.assertEqual(self.http.calls[-1][1]["args"]["generation_id"], plan)
                page = await client.call_tool("read_context", {"kind": "generations", "workspace_scope": "personal",
                    "cursor_ts": 100.5, "cursor_id": "g", "folder_path": "e001/c0010", "media_type": "image"})
                self.assertFalse(page.is_error)
                self.assertEqual(page.structured_content["args"]["cursor_ts"], 100.5)
        anyio.run(exercise)

    def test_sdk_codex_gallery_and_generation_export_only_conversation_images(self):
        config, _ = self.profile("conversation")
        output = self.root / "display"
        output.mkdir()
        plan = str(uuid4())
        encoded = [base64.b64encode(b"\xff\xd8\xff" + bytes([i]) + b"\xff\xd9").decode() for i in range(2)]
        async def exercise():
            async with Client(StdioServerParameters(**config)) as client:
                tools = {t.name: t for t in (await client.list_tools()).tools}
                for name in ("get_result", "show_results", "get_generation"):
                    self.assertFalse(tools[name].annotations.read_only_hint)
                    self.assertFalse(tools[name].annotations.idempotent_hint)
                    self.assertIn("display_directory", tools[name].input_schema["properties"])
                self.http.result_value = {"items": [
                    {"item_index": 0, "error": {"code": "not_found"}, "media": None},
                    *[{"item_index": i + 1, "generation_status": "done", "media": {
                        "mime": "image/jpeg", "data_base64": data}} for i, data in enumerate(encoded)]]}
                args = {"plan_id": plan, "item_indexes": [0, 1, 2]}
                gallery = await client.call_tool("show_results", {**args, "display_directory": str(output)})
                self.assertFalse(gallery.is_error)
                items = gallery.structured_content["items"]
                self.assertEqual(gallery.structured_content["delivery"], {"mode": "conversation", "repeat_card_text": False})
                self.assertTrue(items[0]["delivery"]["repeat_card_text"])
                self.assertEqual(items[0]["card_text"], "결과 상태를 확인하세요.")
                self.assertEqual(items[0]["error"]["code"], "not_found")
                self.assertEqual(items[0]["display"]["status"], "unavailable")
                images = [b.data for b in gallery.content if b.type == "image"]
                self.assertEqual(images, [])
                self.assertEqual([b.type for b in gallery.content], ["text"])
                self.assertEqual(len(list(output.iterdir())), 2)
                for item in items[1:]:
                    self.assertTrue(item["delivery"]["repeat_card_text"])
                    self.assertFalse(item["delivery"]["card_in_display"])
                    display = item["display"]
                    self.assertEqual(display["rendered"], "unverified")
                    path = Path(display["path"])
                    self.assertEqual(path.parent, output.resolve())
                    self.assertEqual(json.loads(display["reference"].removeprefix("visualize").removesuffix("")), {"path": path.as_posix()})
                    html = path.read_text(encoding="utf-8")
                    self.assertEqual(re.search(r"base64,([A-Za-z0-9+/=]+)", html).group(1), encoded[item["item_index"] - 1])
                    self.assertIsNone(item["image_index"])
                    self.assertLess(path.stat().st_size, 1_000_000)
                self.assertEqual(json.loads(gallery.content[0].text)["items"], items)
                self.assertNotIn("display_directory", self.http.calls[-1][1]["args"])
                self.http.result_value["items"][0]["media"] = {"mime": "image/jpeg", "data_base64": "bad!"}
                failing = self.root / "vanishing"
                failing.mkdir()
                self.http.before_result = failing.rmdir
                failed = await client.call_tool("show_results", {**args, "display_directory": str(failing)})
                self.assertFalse(failed.is_error)
                self.assertEqual([b.data for b in failed.content if b.type == "image"], images)
                self.assertEqual([i["display"]["status"] for i in failed.structured_content["items"]], ["unavailable", "error", "error"])
                self.assertTrue(all(i["delivery"]["repeat_card_text"] for i in failed.structured_content["items"]))
                self.http.result_value = {"generation_id": plan, "media": {"mime": "image/jpeg", "data_base64": encoded[0]}}
                one = await client.call_tool("get_generation", {"generation_id": plan, "workspace_scope": "personal", "display_directory": str(output)})
                self.assertFalse(one.is_error)
                self.assertEqual(one.structured_content["display"], one.meta["display"])
                self.assertEqual(one.structured_content["display"]["status"], "ready")
                self.assertEqual([b.data for b in one.content if b.type == "image"], [])
                self.assertNotIn("display_directory", self.http.calls[-1][1]["args"])
        anyio.run(exercise)
        self.assertEqual([body["method"] for _, body in self.http.calls], ["show_results"] * 2 + ["get_generation"])

    def test_conversation_has_no_ui_registration_or_live_card_even_with_apps_host(self):
        config, _ = self.profile("conversation")
        plan = str(uuid4())
        self.http.plan_value = {"plan_id": plan, "items": [{}]}
        async def exercise():
            async with Client(StdioServerParameters(**config), extensions=[advertise(
                    "io.modelcontextprotocol/ui", {"mimeTypes": ["text/html;profile=mcp-app"]})]) as client:
                listing = (await client.list_tools()).tools
                self.assertEqual(len(listing), 15)
                self.assertNotIn("read_display_results", [t.name for t in listing])
                self.assertTrue(all("ui" not in (t.meta or {}) for t in listing))
                self.assertEqual((await client.list_resources()).resources, [])
                info = (await client.call_tool("check_connection", {})).structured_content
                self.assertEqual(info["display_mode"], "conversation")
                self.assertEqual(info["adapter"]["tools"], 15)
                self.assertFalse(info["apps_available"])
                executed = await client.call_tool("execute_generation_plan", {"plan_id": plan})
                self.assertNotIn("live_plan_id", executed.structured_content)
        anyio.run(exercise)

    def test_display_mode_mismatch_fails_before_read_or_file_write(self):
        async def exercise():
            for mode in ("native", "conversation"):
                config, _ = self.profile(mode)
                async with Client(StdioServerParameters(**config)) as client:
                    for name, args in (("get_result", {"plan_id": "p"}),
                                       ("show_results", {"plan_id": str(uuid4()), "item_indexes": [0]}),
                                       ("get_generation", {"generation_id": str(uuid4()), "workspace_scope": "personal"})):
                        if mode == "native":
                            args["display_directory"] = str(self.root)
                        response = await client.call_tool(name, args)
                        self.assertTrue(response.is_error)
                        self.assertIn("다시 등록" if mode == "native" else "display_directory",
                                      response.content[0].text)
        anyio.run(exercise)
        self.assertEqual(self.http.calls, [])
        self.assertEqual(list(self.root.glob("*.html")), [])

    def test_sdk_gallery_handles_eight_maximum_bounded_previews(self):
        config, _ = self.profile()
        data = base64.b64encode(b"\xff\xd8\xff" + b"x" * (512 * 1024 - 5) + b"\xff\xd9").decode()
        self.http.result_value = {"items": [{"media": {"mime": "image/jpeg", "data_base64": data}} for _ in range(8)]}
        self.assertLess(len(json.dumps(self.http.result_value).encode()), MAX_GALLERY_RESPONSE)
        async def exercise():
            async with Client(StdioServerParameters(**config)) as client:
                result = await client.call_tool("read_display_results", {"plan_id": str(uuid4()), "item_indexes": list(range(8))})
                self.assertFalse(result.is_error)
                self.assertEqual([b.data for b in result.content if b.type == "image"], [data] * 8)
        anyio.run(exercise)

    def test_sdk_safe_errors_are_structured_and_do_not_replay(self):
        config, _ = self.profile()
        async def exercise():
            async with Client(StdioServerParameters(**config)) as client:
                for status, header, expected in ((409, "reference_changed", "reference_changed"),
                    (403, "execution_not_allowed", "execution_not_allowed"), (500, "private-header", "request_failed")):
                    self.http.failure = (status, header)
                    before = len(self.http.calls)
                    failed = await client.call_tool("execute_generation_plan", {"plan_id": "p"})
                    self.assertTrue(failed.is_error)
                    self.assertEqual(failed.structured_content["error"]["code"], expected)
                    self.assertFalse(failed.structured_content["error"]["retryable"])
                    self.assertNotIn("private", failed.content[0].text)
                    self.assertEqual(len(self.http.calls), before + 1)
        anyio.run(exercise)

    def test_result_app_handshake_and_untrusted_messages(self):
        node = shutil.which("node")
        if node is None:
            self.skipTest("Node is required for the MCP Apps JavaScript check")
        script = r'''
const vm = require('node:vm');
const assert = require('node:assert/strict');
const html = JSON.parse(require('node:fs').readFileSync(0, 'utf8'));
(async () => {
const sent = [], handlers = {};
const timers = new Map(); let timerId = 0;
let now = 0;
const setTimeout = (fn, ms) => { timers.set(++timerId, {fn, ms}); return timerId; };
const clearTimeout = id => timers.delete(id);
let observer, disconnected = false;
const node = tag => ({tag, children: [], events: {}, textContent: '',
  setAttribute(name, value) {this[name] = value;},
  classList: {toggle() {this.expanded = !this.expanded; return this.expanded;}},
  append(child) {this.children.push(child); child.parent = this;},
  replaceChildren() {this.children = [];},
  addEventListener(name, fn) {this.events[name] = fn;},
  remove() {this.parent.children = this.parent.children.filter(c => c !== this);}});
const gallery = node('div'), status = node('p'), refresh = node('button');
const images = () => gallery.children.flatMap(f => f.children).filter(c => c.tag === 'img');
const parent = {postMessage: value => sent.push(value)};
const window = {parent, addEventListener: (name, fn) => handlers[name] = fn};
const document = {body: {getBoundingClientRect: () => ({height: 220})}, createElement: node,
  getElementById: name => ({gallery, status, refresh})[name]};
const ResizeObserver = class {
  constructor(fn) { observer = fn; }
  observe() { observer(); }
  disconnect() { disconnected = true; }
};
vm.runInNewContext(html.match(/<script>([\s\S]*?)<\/script>/)[1], {window, document, ResizeObserver, setTimeout, clearTimeout, Date: {now: () => now}});
const emit = (value, source = parent) => handlers.message({source, data: {jsonrpc: '2.0', ...value}});
assert.equal(sent[0].method, 'ui/initialize');
emit({id: 'mvhub-init', result: {protocolVersion: '2026-01-26'}}, {});
assert.equal(sent.length, 1);
emit({id: 'mvhub-init', result: {protocolVersion: '2026-01-26'}});
assert.equal(sent[1].method, 'ui/notifications/initialized');
assert.equal(sent[2].method, 'ui/notifications/size-changed');
observer(); assert.equal(sent.length, 3);
const data = '/9j/eP/Z';
const result = {structuredContent: {card_text: '<script>untrusted</script>'}, content: [{type: 'image', mimeType: 'image/jpeg', data}]};
emit({method: 'ui/notifications/tool-result', params: result}, {});
assert.equal(images().length, 0);
emit({method: 'ui/notifications/tool-result', params: result});
assert.equal(status.textContent, '<script>untrusted</script>');
assert.equal(images()[0].src, 'data:image/jpeg;base64,' + data);
for (const image of [null, {type: 'image', mimeType: 'image/svg+xml', data},
  {type: 'image', mimeType: 'image/jpeg', data: 'https://unsafe'},
  {type: 'image', mimeType: 'image/jpeg', data: '/9j/' + 'A'.repeat(699052)}]) {
  emit({method: 'ui/notifications/tool-result', params: {content: [image]}});
  assert.equal(images().length, 0);
}
emit({method: 'ui/notifications/tool-result', params: {...result, structuredContent: {items: [
  {card_text: 'failed', image_index: null}, {card_text: '<b>one</b>', image_index: 0}, {card_text: 'two', image_index: 0}]}}});
assert.equal(gallery.children.length, 3);
assert.equal(images().length, 2);
assert.equal(gallery.children[1].children[1].textContent, '<b>one</b>');
images()[0].events.error(); assert.equal(images().length, 1);
emit({method: 'ui/notifications/tool-result', params: {...result, isError: true}});
assert.equal(images().length, 0);
emit({method: 'ui/notifications/tool-result', params: result});
emit({method: 'ui/notifications/tool-cancelled'});
assert.equal(images().length, 0);
// A second host handshake enables the live card without granting generation access.
emit({method: 'ui/notifications/tool-result', params: {structuredContent: {
  live_plan_id: '11111111-1111-4111-8111-111111111111', items: [{}], card_text: '생성 대기 중'}}});
assert.ok(status.textContent.includes('자동 갱신을 지원하지 않습니다'));
assert.equal(sent.filter(m => m.method === 'tools/call').length, 0);
emit({method: 'ui/resource-teardown', id: 8});
emit({id: 'mvhub-init', result: {protocolVersion: '2026-01-26', hostCapabilities: {serverTools: {}}}});
const planId = '11111111-1111-4111-8111-111111111111';
const plan = {live_plan_id: planId, card_text: '생성 대기 중', items: Array(9).fill({}),
  presentation: {details: {by_stage: {queued: 9}}}};
const flush = async () => { await Promise.resolve(); await Promise.resolve(); };
const runTimer = () => {
  const entry = [...timers].find(([, t]) => t.ms === 2500);
  assert.ok(entry); timers.delete(entry[0]); entry[1].fn();
};
const respond = async result => { emit({id: sent.at(-1).id, result}); await flush(); };
emit({method: 'ui/notifications/tool-result', params: {structuredContent: plan}});
assert.equal(status.textContent, '생성 대기 중');
runTimer();
assert.equal(sent.at(-1).params.name, 'get_plan');
assert.equal([...timers.values()].filter(t => t.ms === 2500).length, 0); // no overlapping reads
await respond({structuredContent: {...plan, card_text: '생성 중', presentation: {details: {by_stage: {running: 9}}}}});
assert.equal(status.textContent, '생성 중');
runTimer();
await respond({structuredContent: {...plan, card_text: '완료 8/9 · 실패 1', presentation: {details: {by_stage: {completed: 8, failed: 1}}}}});
assert.equal(sent.at(-1).params.name, 'read_display_results');
assert.deepEqual(Array.from(sent.at(-1).params.arguments.item_indexes), [0,1,2,3,4,5,6,7]);
const batch = {structuredContent: {items: Array.from({length: 8}, (_, i) => ({image_index: i ? 0 : null, card_text: i ? '완료' : '실패'}))}, content: result.content};
await respond(batch);
assert.deepEqual(Array.from(sent.at(-1).params.arguments.item_indexes), [8]);
await respond({structuredContent: {items: [{image_index: 0, card_text: '완료'}]}, content: result.content});
assert.equal(gallery.children.length, 9); assert.equal(images().length, 8);
assert.equal(status.textContent, '완료 8/9 · 실패 1');
assert.equal(timers.size, 0);
assert.equal(refresh.hidden, false);
// Refresh only reads; a host denial stops polling and offers a safe retry.
refresh.events.click();
assert.equal(sent.at(-1).params.name, 'get_plan');
emit({id: sent.at(-1).id, error: {code: -1}}); await flush();
assert.equal(refresh.hidden, false); assert.equal(timers.size, 0);
assert.ok(status.textContent.includes('다시 생성하지 말고'));
refresh.events.click();
await respond({structuredContent: plan});
now = 601000;
runTimer(); await respond({structuredContent: plan});
assert.ok(status.textContent.includes('자동 확인을 잠시 멈췄습니다'));
assert.equal(timers.size, 0);
document.hidden = true;
const countBeforeHide = sent.length;
refresh.events.click(); await flush();
assert.equal(sent.length, countBeforeHide); assert.equal(timers.size, 0);
document.hidden = false;
refresh.events.click();
const lateId = sent.at(-1).id;
emit({method: 'ui/resource-teardown', id: 9});
emit({id: lateId, result: batch}); await flush();
assert.equal(images().length, 0); assert.equal(timers.size, 0);
assert.equal(disconnected, true); assert.equal(sent.at(-1).id, 9);
assert.ok(sent.filter(m => m.method === 'tools/call').every(m => ['get_plan', 'read_display_results'].includes(m.params.name)));
assert.ok(!html.includes('innerHTML') && !html.includes('fetch('));
})().catch(e => { console.error(e); process.exitCode = 1; });
'''
        checked = subprocess.run([node, "-e", script], input=json.dumps(result_ui()), text=True,
                                 capture_output=True, timeout=20)
        self.assertEqual(checked.returncode, 0, checked.stderr)

    def higgsfield_item(self, index, status="done", context="external_access_unverified", origin=True, media=False):
        item = {"item_index": index, "generation_id": str(uuid4()), "generation_status": status, "label": f"항목{index}",
                "model": "nano_banana_flash", "workspace": {"scope": "personal"}, "note": "생성이 완료되었습니다. show_results로 결과를 확인하세요.",
                "presentation": {"version": 1, "scope": "item", "stage": "completed" if status == "done" else "failed", "item_index": index}}
        if context is not None:
            item["display_context"] = {"provider": "higgsfield", "status": context, "origin_job_id": str(uuid4()) if origin else None,
                                       "tool": "job_display", "arguments": {"id": "x"}, "note": "외부 계정 권한을 확인하세요.",
                                       "access": "confirm_external_account_workspace_and_folder"}
        if media:
            item["media"] = {"mime": "image/jpeg", "data_base64": "/9j/eP/Z"}
        return item

    def test_native_wait_results_returns_higgsfield_display_plan(self):
        # 2026-10-30 계약 display_plan: 위젯 · MV 대신 보이기 · 글만 — 지금 MV 그림으로 보이던 완료 결과는 그림이 사라지지 않는다
        config, _ = self.profile()
        # 배열 순서와 다른 item_index — 표시 계획은 배열 순번이 아니라 원래 번호를 돌려줘야 한다(Codex 독립 리뷰 P2)
        items = [self.higgsfield_item(7), self.higgsfield_item(2, context="media_not_verified"),
                 self.higgsfield_item(15, context="origin_missing", origin=False), self.higgsfield_item(0, context="unavailable", origin=False),
                 self.higgsfield_item(11, context=None), self.higgsfield_item(4, status="failed", context="not_ready"),
                 self.higgsfield_item(9, context="asset_missing")]
        self.http.result_value = {"items": items, "all_terminal": True, "all_done": False}
        async def exercise():
            async with Client(StdioServerParameters(**config)) as client:
                waited = await client.call_tool("wait_results", {"plan_id": str(uuid4()), "item_indexes": [7, 2, 15, 0, 11, 4, 9], "wait_seconds": 0})
                self.assertFalse(waited.is_error, waited.content)
                return waited.structured_content
        result = anyio.run(exercise)
        plan = result["higgsfield_display"]
        self.assertEqual(plan["tool"], "show_generation_by_ids")
        self.assertEqual(plan["jobs"], [{"index": items[i]["item_index"], "job_id": items[i]["display_context"]["origin_job_id"]} for i in (0, 1)])
        self.assertEqual([job["index"] for job in plan["jobs"]], [7, 2])
        self.assertEqual(plan["fallback"], {"tool": "show_results", "item_indexes": [15, 0, 11]})
        self.assertEqual(plan["card_only_item_indexes"], [4, 9])
        shown = result["items"]
        for item in shown:
            for key in ("tool", "arguments", "note", "access"):
                self.assertNotIn(key, item.get("display_context") or {})
        for i in (0, 1):
            self.assertEqual(shown[i]["note"], adapter.WIDGET_NOTE)
            self.assertTrue(shown[i]["card_text"].endswith(adapter.WIDGET_HINT))
        for i in (2, 3, 4, 5, 6):  # 대신 보이기·글만 항목의 안내는 그대로
            self.assertEqual(shown[i]["note"], "생성이 완료되었습니다. show_results로 결과를 확인하세요.")
            self.assertNotIn(adapter.WIDGET_HINT, shown[i]["card_text"])

    def test_native_single_results_use_widget_unless_mv_preview(self):
        # 2026-10-30 계약 native_get_paths: 위젯 대상이면 MV 그림 대신 위젯 계획, mv_preview 면 바뀌기 전 그대로
        config, _ = self.profile()
        widget = self.higgsfield_item(7, media=True)
        job = widget["display_context"]["origin_job_id"]
        generation = str(uuid4())
        async def exercise():
            async with Client(StdioServerParameters(**config)) as client:
                tools = {t.name: t for t in (await client.list_tools()).tools}
                for name in ("get_result", "get_generation"):
                    self.assertIn("mv_preview", tools[name].input_schema["properties"])
                outcomes = {}
                for name, args in (("get_result", {"plan_id": "plan-1", "item_index": 7, "asset_index": 0, "wait_seconds": 5}),
                                   ("get_generation", {"generation_id": generation, "workspace_scope": "personal"})):
                    for preview in (False, True):
                        self.http.result_value = json.loads(json.dumps(widget))
                        outcomes[name, preview] = await client.call_tool(name, {**args, "mv_preview": preview})
                self.http.result_value = self.higgsfield_item(0, context="origin_missing", origin=False, media=True)
                outcomes["origin_missing"] = await client.call_tool("get_generation", {"generation_id": generation, "workspace_scope": "personal"})
                return outcomes
        outcomes = anyio.run(exercise)
        expected_fallback = {"get_result": {"plan_id": "plan-1", "item_index": 7, "asset_index": 0, "mv_preview": True},
                             "get_generation": {"generation_id": generation, "workspace_scope": "personal", "workspace_id": None,
                                                "asset_index": 0, "mv_preview": True}}
        for name, index in (("get_result", 7), ("get_generation", 0)):
            plain = outcomes[name, False]
            self.assertFalse(plain.is_error, plain.content)
            self.assertEqual(sum(block.type == "image" for block in plain.content), 0)
            self.assertEqual(plain.structured_content["higgsfield_display"],
                             {"tool": "show_generation_by_ids", "jobs": [{"index": index, "job_id": job}],
                              "fallback": {"tool": name, "arguments": expected_fallback[name]}})
            self.assertEqual(plain.structured_content["note"], adapter.WIDGET_NOTE)
            self.assertTrue(plain.structured_content["card_text"].endswith(adapter.WIDGET_HINT))
            preview = outcomes[name, True]
            self.assertEqual(sum(block.type == "image" for block in preview.content), 1)
            self.assertNotIn("higgsfield_display", preview.structured_content)
            self.assertEqual(preview.structured_content["note"], widget["note"])
            self.assertNotIn(adapter.WIDGET_HINT, preview.structured_content["card_text"])
            self.assertNotIn("tool", preview.structured_content["display_context"])
        missing = outcomes["origin_missing"]
        self.assertEqual(sum(block.type == "image" for block in missing.content), 1)
        self.assertNotIn("higgsfield_display", missing.structured_content)

    def test_native_instructions_make_higgsfield_widget_the_default(self):
        config, _ = self.profile()
        async def exercise():
            async with Client(StdioServerParameters(**config)) as client:
                return client.instructions, {t.name: t.description for t in (await client.list_tools()).tools}
        instructions, descriptions = anyio.run(exercise)
        for phrase in ("기본으로 힉스필드 위젯", "show_generation_by_ids(jobs)를 한 번", "lookup_failed인 항목만", "show_results(그 item_indexes)",
                       "higgsfield_display.fallback 호출", "8개씩 나눠", "도구 검색으로 불러온 뒤", "다시 보여 달라고 할 때만", "함께 출력하지 마세요"):
            self.assertIn(phrase, instructions)
        self.assertNotIn("명시적으로 고른 경우에만", instructions)
        for name in ("get_plan", "wait_results", "show_results", "get_result", "get_generation"):
            self.assertIn("show_generation_by_ids", descriptions[name])
            self.assertNotIn("명시적으로 고른 경우에만", descriptions[name])

    def test_conversation_surface_is_unchanged(self):
        # 일반 안내의 의도한 변경은 지문을 갱신하고 도구·칸 격리는 별도로 확인한다.
        config, _ = self.profile("conversation")
        async def exercise():
            async with Client(StdioServerParameters(**config)) as client:
                tools = sorted((tool.model_dump(mode="json", exclude_none=True) for tool in (await client.list_tools()).tools),
                               key=lambda tool: tool["name"])
                surface = json.dumps({"instructions": client.instructions, "tools": tools}, ensure_ascii=False, sort_keys=True)
                return hashlib.sha256(surface.encode("utf-8")).hexdigest()
        self.assertEqual(anyio.run(exercise), CONVERSATION_SURFACE_SHA256)

    def test_general_guidance_and_panel_isolation(self):
        from unittest.mock import patch
        import server
        self.assertEqual(server.ADAPTER_VERSION, "2026.12.17.1")
        credential = {"url": self.url, "hub_id": "b" * 64, "client_id": str(uuid4()), "secret": "x" * 43}
        async def exercise():
            with patch.object(server, "profile_settings", return_value=credential):
                general = server.create_server(self.url, "fixture", display_mode="conversation")
                panel = server.create_server(self.url, "fixture", panel=True)
            tools = sorted((tool.model_dump(mode="json", exclude_none=True) for tool in await general.list_tools()), key=lambda tool: tool["name"])
            surface = json.dumps({"instructions": general.instructions, "tools": tools}, ensure_ascii=False, sort_keys=True)
            self.assertEqual(hashlib.sha256(surface.encode()).hexdigest(), CONVERSATION_SURFACE_SHA256)
            self.assertIn("둘 다 응답하면", general.instructions)
            panel_tools = sorted((tool.model_dump(mode="json", exclude_none=True) for tool in await panel.list_tools()), key=lambda tool: tool["name"])
            self.assertEqual(len(panel_tools), 11)
            def actions(surface):
                tool = next(t for t in surface if t["name"] == "screen_action")
                return set(tool["input_schema"]["properties"]["name"]["enum"])
            basic = {"canvas.read_selection", "canvas.create_nodes", "canvas.connect", "library.set_hidden"}
            self.assertEqual(actions(tools), basic)
            self.assertEqual(actions(panel_tools), basic | {"library.move", "library.set_tags", "library.set_color",
                                                            "library.trash", "library.restore", "library.download"})
            for surface, allowed in ((tools, False), (panel_tools, True)):
                read = next(t for t in surface if t["name"] == "read_context")
                self.assertEqual("trash" in str(read["input_schema"]["properties"]["kind"]), allowed)
            panel_surface = json.dumps({"instructions": panel.instructions, "tools": panel_tools}, ensure_ascii=False, sort_keys=True)
            self.assertEqual(hashlib.sha256(panel_surface.encode()).hexdigest(), "d66e33a95ff7b1e4bba6b32760d52f6b0abefaee715e0b665f2a7918b1235fe5")
            external = next(t for t in tools if t["name"] == "screen_action")
            self.assertIn("screen_context", external["input_schema"]["required"])
            self.assertIn("30초·일회용", external["description"])
            self.assertEqual(panel.instructions, server.PANEL_INSTRUCTIONS)
            self.assertEqual({tool.name for tool in await panel.list_tools()}, set(server.PANEL_TOOLS))
        anyio.run(exercise)


if __name__ == "__main__":
    unittest.main()
