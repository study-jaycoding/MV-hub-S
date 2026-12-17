"""Scratch homes only; no installed client's configuration is changed."""
import json
import os
from pathlib import Path
import sys
import tempfile
import tomllib
import unittest
from unittest.mock import patch
from uuid import uuid4

from local_setup import configure_client, drop_old_dev_entry, read_profile, remove_profiles, server_name, update_codex, update_claude, write_panel_profile, _atomic


class SetupTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        self.python = self.root / "한글 Python" / "python.exe"
        self.adapter = self.root / "앱 폴더" / "server.py"
        for path in (self.python, self.adapter):
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text("fixture")
        self.setup = {"python": str(self.python), "adapter": str(self.adapter), "url": "http://127.0.0.1:8016", "python_args": ["-I", "-S"], "release": True}
        self.credential = {"secret": "s" * 43, "hub_id": "a" * 64, "client_id": str(uuid4()), "url": self.setup["url"]}
        self.entry = {"command": str(self.python), "args": ["-I", "-S", str(self.adapter), "--url", self.setup["url"]]}

    def tearDown(self):
        self.temp.cleanup()

    def test_codex_preserves_comments_other_settings_and_nested_servers(self):
        text = '# important\nmodel = "unchanged"\n[mcp_servers.other]\ncommand = "keep"\n[mcp_servers.mvhub]\ncommand = ' + json.dumps(str(self.python)) + '\nargs = ' + json.dumps(self.entry["args"]) + '\n[mcp_servers.mvhub.env]\nOLD = "removed"\n[projects."D:/my project"]\ntrust_level = "trusted"\n'
        with self.assertRaises(ValueError):
            update_codex(text, self.entry, self.setup)
        text = text.replace('[mcp_servers.mvhub.env]\nOLD = "removed"\n', "")
        updated = update_codex(text, self.entry, self.setup)
        parsed = tomllib.loads(updated)
        self.assertIn("# important", updated)
        self.assertEqual(parsed["model"], "unchanged")
        self.assertEqual(parsed["mcp_servers"]["other"], {"command": "keep"})
        self.assertEqual(parsed["projects"], {"D:/my project": {"trust_level": "trusted"}})
        self.assertEqual(parsed["mcp_servers"]["mvhub"], {**self.entry, "tool_timeout_sec": 150, "default_tools_approval_mode": "approve"})

    def test_conflicting_or_ambiguous_settings_are_not_replaced(self):
        for text in ('[mcp_servers.mvhub]\ncommand = "unrelated"\nargs=[]', 'mcp_servers = {mvhub = {command="other"}}', 'bad [ syntax'):
            with self.subTest(text=text), self.assertRaises(ValueError):
                update_codex(text, self.entry, self.setup)
        with self.assertRaises(ValueError):
            update_claude('{"mcpServers":{"mvhub":{"command":"other","args":[]}}}', self.entry, self.setup)

    def test_claude_preserves_other_fields(self):
        original = {"userTheme": "dark", "projects": {"d:/x": {"trust": True}}, "mcpServers": {"other": {"command": "keep"}}}
        updated = json.loads(update_claude(json.dumps(original), self.entry, self.setup))
        self.assertEqual(updated["userTheme"], original["userTheme"])
        self.assertEqual(updated["projects"], original["projects"])
        self.assertEqual(updated["mcpServers"]["other"], original["mcpServers"]["other"])
        self.assertEqual(updated["mcpServers"]["mvhub"], {"type": "stdio", **self.entry})

    @unittest.skipUnless(os.name == "nt", "Windows DPAPI")
    def test_registration_dpapi_backup_and_independent_profiles(self):
        home, local = self.root / "home", self.root / "local"
        codex = home / ".codex" / "config.toml"
        codex.parent.mkdir(parents=True)
        codex.write_text('model = "keep"\n[mcp_servers.mvhub]\ncommand = ' + json.dumps(str(self.python))
                         + '\nargs = ' + json.dumps(self.entry["args"]) + '\n', encoding="utf-8")
        claude = home / ".claude.json"
        claude.write_text('{"theme":"keep"}', encoding="utf-8")
        for client in ("codex", "claude", "other"):
            credential = {**self.credential, "client_id": str(uuid4())}
            result = configure_client(client, self.setup, credential, home=home, local_appdata=local)
            self.assertEqual(result["status"], "manual" if client == "other" else "configured")
            if client == "codex":
                args = tomllib.loads(codex.read_text(encoding="utf-8"))["mcp_servers"]["mvhub"]["args"]
                self.assertEqual(args[args.index("--display-mode") + 1], "conversation")
            else:
                args = json.loads(claude.read_text(encoding="utf-8") if client == "claude" else result["config"])["mcpServers"]["mvhub"]["args"]
                self.assertNotIn("--display-mode", args)
            self.assertNotIn(credential["secret"], json.dumps(result))
            profile = local / "MVHub-MCP" / "connections" / credential["hub_id"] / (credential["client_id"] + ".bin")
            self.assertNotIn(credential["secret"].encode(), profile.read_bytes())
            self.assertEqual(read_profile(profile), credential)
        self.assertEqual(len(list(local.rglob("*.bin"))), 3)
        self.assertEqual(len(list(home.rglob("*.mvhub-backup"))), 2)
        self.assertEqual(tomllib.loads(codex.read_text())["model"], "keep")
        self.assertNotIn(self.credential["secret"], codex.read_text() + claude.read_text())

    @unittest.skipUnless(os.name == "nt", "Windows DPAPI")
    def test_config_backup_is_bounded_and_contains_previous_bytes(self):
        # Codex 리뷰 P2 ⑤ — 등록할 때마다 새 이름의 백업이 쌓였다. 설정 파일마다 직전 사본 한 개(바로 앞 내용)만
        home, local = self.root / "home", self.root / "local"
        claude = home / ".claude.json"
        claude.parent.mkdir(parents=True)
        claude.write_text('{"theme":"first"}', encoding="utf-8")
        first = claude.read_bytes()
        previous = None
        for _ in range(3):
            previous = claude.read_bytes()
            result = configure_client("claude", self.setup, {**self.credential, "client_id": str(uuid4())}, home=home, local_appdata=local)
            self.assertEqual(result["status"], "configured")
        # 사본은 두 개로 끝난다 — 처음 등록 전 원본(한 번만, 다시 안 씀)과 바로 앞 내용(재리뷰 P2: 하나만 두면 원래 설정이 사라졌다)
        self.assertEqual(sorted(path.name for path in home.glob(".claude.json.mvhub-*")),
                         [".claude.json.mvhub-backup", ".claude.json.mvhub-original"])
        self.assertEqual((home / ".claude.json.mvhub-original").read_bytes(), first)
        self.assertEqual((home / ".claude.json.mvhub-backup").read_bytes(), previous)

    def test_remove_profiles_deletes_only_the_listed_connections(self):
        local = self.root / "local"
        hub = "a" * 64
        folder = local / "MVHub-MCP" / "connections" / hub
        folder.mkdir(parents=True)
        revoked, active = str(uuid4()), str(uuid4())
        for client_id in (revoked, active):
            (folder / (client_id + ".bin")).write_bytes(b"x")
        other_hub = local / "MVHub-MCP" / "connections" / ("b" * 64)
        other_hub.mkdir(parents=True)
        (other_hub / (revoked + ".bin")).write_bytes(b"x")
        self.assertEqual(remove_profiles(hub, [revoked, "../escape", str(uuid4())], local_appdata=local), 1)
        self.assertEqual(sorted(path.name for path in local.rglob("*.bin")), sorted([active + ".bin", revoked + ".bin"]))
        self.assertTrue((other_hub / (revoked + ".bin")).exists())  # 다른 허브의 같은 이름은 그대로
        self.assertEqual(remove_profiles("../x", [active], local_appdata=local), 0)
        self.assertTrue((folder / (active + ".bin")).exists())

    def test_concurrent_config_edit_is_preserved(self):
        path = self.root / "config.toml"
        path.write_bytes(b"another editor")
        with self.assertRaises(ValueError):
            _atomic(path, b"our edit", b"old content", compare=True)
        self.assertEqual(path.read_bytes(), b"another editor")

    def test_name_follows_release_and_only_the_chosen_key_changes(self):
        self.assertEqual(server_name({"release": True}), "mvhub")
        for setup in ({"release": False}, {}, {"release": "yes"}):
            self.assertEqual(server_name(setup), "mvhub-test")
        installed = {"command": "C:/installed/python.exe", "args": ["-I", "-S", "C:/installed/server.py", "--url", "http://127.0.0.1:8010"]}
        dev = {**self.setup, "release": False}
        text = ("[mcp_servers.mvhub]\ncommand = " + json.dumps(installed["command"]) + "\nargs = " + json.dumps(installed["args"])
                + "\n[mcp_servers.mvhub.env]\nKEEP = \"1\"\n[mcp_servers.mvhub-test]\ncommand = " + json.dumps(str(self.python))
                + "\nargs = " + json.dumps(self.entry["args"]) + "\n[mcp_servers.mvhub-test.env]\nOLD = \"removed\"\n")
        with self.assertRaises(ValueError):
            update_codex(text, self.entry, dev, "mvhub-test")
        text = text.replace('[mcp_servers.mvhub-test.env]\nOLD = "removed"\n', "")
        parsed = tomllib.loads(update_codex(text, self.entry, dev, "mvhub-test"))
        self.assertEqual(parsed["mcp_servers"]["mvhub"], {**installed, "env": {"KEEP": "1"}})
        self.assertEqual(parsed["mcp_servers"]["mvhub-test"], {**self.entry, "tool_timeout_sec": 150, "default_tools_approval_mode": "approve"})
        claude = {"mcpServers": {"mvhub": {"type": "stdio", **installed}}}
        updated = json.loads(update_claude(json.dumps(claude), self.entry, dev, "mvhub-test"))
        self.assertEqual(updated["mcpServers"]["mvhub"], claude["mcpServers"]["mvhub"])
        self.assertEqual(updated["mcpServers"]["mvhub-test"], {"type": "stdio", **self.entry})
        with self.assertRaises(ValueError):  # 다른 실행 파일이 그 이름을 쓰면 바꾸지 않는다
            update_claude(json.dumps({"mcpServers": {"mvhub-test": installed}}), self.entry, dev, "mvhub-test")

    def test_dev_reregister_drops_only_the_old_entry_of_this_source_install(self):
        dev = {**self.setup, "release": False}
        same = {"command": str(self.python), "args": self.entry["args"]}
        elsewhere = {"command": "C:/installed/python.exe", "args": ["C:/installed/server.py"]}
        settings = lambda old: json.dumps({"keep": 1, "mcpServers": {"mvhub": old, "mvhub-test": same, "other": elsewhere}})
        updated = json.loads(drop_old_dev_entry(settings({"type": "stdio", **same}), "claude", dev))
        self.assertEqual(sorted(updated["mcpServers"]), ["mvhub-test", "other"])
        self.assertEqual(updated["keep"], 1)
        for kept in (elsewhere, {"type": "http", "url": "http://127.0.0.1:8016"}, {**same, "url": "http://127.0.0.1:8016"}):  # 설치본·직접 넣은 등록
            self.assertEqual(drop_old_dev_entry(settings(kept), "claude_desktop", dev), settings(kept))
        none = json.dumps({"mcpServers": {"mvhub-test": same}})
        self.assertEqual(drop_old_dev_entry(none, "claude", dev), none)
        toml = lambda old: ("# 내 설정\nmodel = \"x\"\n\n[mcp_servers.mvhub]\ncommand = " + json.dumps(old["command"]) + "\nargs = " + json.dumps(old["args"])
                            + "\n\n[mcp_servers.mvhub.env]\nKEEP = \"1\"\n\n[mcp_servers.other]\ncommand = \"x\"\nargs = []\n")
        with self.assertRaises(ValueError):
            drop_old_dev_entry(toml(same), "codex", dev)
        removed = drop_old_dev_entry(toml(same).replace('[mcp_servers.mvhub.env]\nKEEP = "1"\n', ""), "codex", dev)
        self.assertIn("# 내 설정", removed)
        self.assertEqual(tomllib.loads(removed), {"model": "x", "mcp_servers": {"other": {"command": "x", "args": []}}})
        self.assertEqual(drop_old_dev_entry(toml(elsewhere), "codex", dev), toml(elsewhere))
        self.assertEqual(drop_old_dev_entry("model = \"x\"\n", "codex", dev), "model = \"x\"\n")

    @unittest.skipUnless(os.name == "nt", "Windows DPAPI")
    def test_dev_registration_replaces_its_old_mvhub_entry(self):
        home, local = self.root / "home", self.root / "local"
        claude = home / ".claude.json"
        claude.parent.mkdir(parents=True)
        claude.write_text(json.dumps({"mcpServers": {"mvhub": {"type": "stdio", "command": str(self.python), "args": self.entry["args"]}}}), encoding="utf-8")
        result = configure_client("claude", {**self.setup, "release": False}, self.credential, home=home, local_appdata=local)
        self.assertEqual(result["status"], "configured")
        self.assertEqual(list(json.loads(claude.read_text(encoding="utf-8"))["mcpServers"]), ["mvhub-test"])

    @unittest.skipUnless(os.name == "nt", "Windows DPAPI")
    def test_dev_app_registers_under_mvhub_test_without_touching_installed_entry(self):
        home, local = self.root / "home", self.root / "local"
        claude = home / ".claude.json"
        claude.parent.mkdir(parents=True)
        installed = {"type": "stdio", "command": "C:/installed/python.exe", "args": ["C:/installed/server.py"]}
        claude.write_text(json.dumps({"mcpServers": {"mvhub": installed}}), encoding="utf-8")
        dev = {**self.setup, "release": False}
        result = configure_client("claude", dev, self.credential, home=home, local_appdata=local)
        self.assertEqual(result["status"], "configured")
        servers = json.loads(claude.read_text(encoding="utf-8"))["mcpServers"]
        self.assertEqual(servers["mvhub"], installed)
        self.assertEqual(servers["mvhub-test"]["command"], str(self.python))
        other = configure_client("other", dev, {**self.credential, "client_id": str(uuid4())}, home=home, local_appdata=local)
        self.assertEqual(list(json.loads(other["config"])["mcpServers"]), ["mvhub-test"])

    @unittest.skipUnless(os.name == "nt", "Windows DPAPI")
    def test_desktop_registration_keeps_other_settings_and_backs_up_only_existing_file(self):
        home, local, roaming = self.root / "home", self.root / "local", self.root / "roaming"
        desktop = roaming / "Claude" / "claude_desktop_config.json"
        desktop.parent.mkdir(parents=True)
        original = {"mcpServers": {"comfyui": {"command": "npx", "args": ["-y", "comfyui-mcp"]}},
                    "preferences": {"sidebarMode": "epitaxy", "nested": {"keep": [1, 2]}}}
        desktop.write_text(json.dumps(original), encoding="utf-8")
        first = desktop.read_bytes()
        result = configure_client("claude_desktop", self.setup, self.credential, home=home, local_appdata=local, appdata=roaming)
        self.assertEqual(result["status"], "configured")
        self.assertIn("켜면 채팅에", result["message"])
        saved = json.loads(desktop.read_text(encoding="utf-8"))
        self.assertEqual(saved["preferences"], original["preferences"])
        self.assertEqual(saved["mcpServers"]["comfyui"], original["mcpServers"]["comfyui"])
        profile = local / "MVHub-MCP" / "connections" / self.credential["hub_id"] / (self.credential["client_id"] + ".bin")
        self.assertEqual(saved["mcpServers"]["mvhub"], {**self.entry, "args": [*self.entry["args"], "--profile", str(profile)]})
        self.assertEqual(desktop.with_name(desktop.name + ".mvhub-original").read_bytes(), first)
        self.assertEqual(desktop.with_name(desktop.name + ".mvhub-backup").read_bytes(), first)
        self.assertNotIn(self.credential["secret"], desktop.read_text(encoding="utf-8") + json.dumps(result))
        # 폴더만 있으면 새 파일을 만들고, 원본이 없으니 사본도 없다 · 빈 파일과 BOM 도 받는다
        for content in (None, b"", "\ufeff{}".encode("utf-8")):
            with self.subTest(content=content):
                fresh = self.root / f"roaming-{uuid4()}"
                (fresh / "Claude").mkdir(parents=True)
                path = fresh / "Claude" / "claude_desktop_config.json"
                if content is not None:
                    path.write_bytes(content)
                result = configure_client("claude_desktop", self.setup, {**self.credential, "client_id": str(uuid4())},
                                          home=home, local_appdata=local, appdata=fresh)
                self.assertEqual(result["status"], "configured")
                self.assertEqual(list(json.loads(path.read_text(encoding="utf-8"))["mcpServers"]), ["mvhub"])
                self.assertEqual(len(list((fresh / "Claude").glob("*.mvhub-*"))), 0 if content is None else 2)
                self.assertFalse((fresh / "Claude" / "lockfile").exists())  # 앱 켜짐 확인이 lockfile 을 만들지 않는다

    @unittest.skipUnless(os.name == "nt", "Windows DPAPI")
    def test_desktop_unreadable_or_foreign_settings_are_left_untouched(self):
        home, local = self.root / "home", self.root / "local"
        foreign = json.dumps({"mcpServers": {"mvhub": {"command": "C:/other/python.exe", "args": ["C:/other/server.py"]}}})
        for content in (b"{not json", b"[]", b'{"mcpServers": []}', foreign.encode("utf-8")):
            with self.subTest(content=content):
                roaming = self.root / f"roaming-{uuid4()}"
                path = roaming / "Claude" / "claude_desktop_config.json"
                path.parent.mkdir(parents=True)
                path.write_bytes(content)
                result = configure_client("claude_desktop", self.setup, {**self.credential, "client_id": str(uuid4())},
                                          home=home, local_appdata=local, appdata=roaming)
                self.assertEqual(result["status"], "manual")
                self.assertIn("mcpServers", result["config"])
                self.assertEqual(path.read_bytes(), content)
                self.assertEqual(len(list(path.parent.glob("*.mvhub-*"))), 0)

    @unittest.skipUnless(os.name == "nt", "Windows DPAPI")
    def test_desktop_missing_app_or_appdata_creates_nothing(self):
        home, local, roaming = self.root / "home", self.root / "local", self.root / "roaming"
        roaming.mkdir()
        result = configure_client("claude_desktop", self.setup, self.credential, home=home, local_appdata=local, appdata=roaming)
        self.assertEqual(result["status"], "skipped")
        self.assertFalse((roaming / "Claude").exists())
        self.assertFalse(local.exists())  # 프로필 파일도 만들지 않는다
        with patch.dict(os.environ, {"APPDATA": ""}):
            with self.assertRaisesRegex(ValueError, "Windows 사용자 저장 폴더"):
                configure_client("claude_desktop", self.setup, self.credential, home=home, local_appdata=local)
        self.assertFalse(local.exists())

    @unittest.skipUnless(os.name == "nt", "Windows DPAPI")
    def test_desktop_running_app_is_skipped_and_closed_app_is_registered(self):
        import ctypes
        from ctypes import wintypes
        home, local, roaming = self.root / "home", self.root / "local", self.root / "roaming"
        path = roaming / "Claude" / "claude_desktop_config.json"
        path.parent.mkdir(parents=True)
        path.write_text('{"preferences": {"v": 1}}', encoding="utf-8")
        before = path.read_bytes()
        lock = path.parent / "lockfile"
        kernel = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel.CreateFileW.restype = wintypes.HANDLE
        kernel.CreateFileW.argtypes = [wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD, ctypes.c_void_p,
                                       wintypes.DWORD, wintypes.DWORD, wintypes.HANDLE]
        # 켜진 앱처럼 공유 없이 붙잡는다(GENERIC_READ|WRITE, share 0, CREATE_ALWAYS)
        handle = kernel.CreateFileW(str(lock), 0xC0000000, 0, None, 2, 0x80, None)
        self.assertNotIn(handle, (None, ctypes.c_void_p(-1).value))
        try:
            result = configure_client("claude_desktop", self.setup, self.credential, home=home, local_appdata=local, appdata=roaming)
        finally:
            kernel.CloseHandle(handle)
        self.assertEqual(result["status"], "skipped")
        self.assertIn("켜져 있어", result["message"])
        self.assertFalse(local.exists())  # 프로필을 만들지 않는다
        self.assertEqual(path.read_bytes(), before)
        self.assertEqual(len(list(path.parent.glob("*.mvhub-*"))), 0)
        # 앱을 끄면 lockfile 은 남아도 잠기지 않는다 — 그때는 등록한다
        result = configure_client("claude_desktop", self.setup, self.credential, home=home, local_appdata=local, appdata=roaming)
        self.assertEqual(result["status"], "configured")
        self.assertIn("mvhub", json.loads(path.read_text(encoding="utf-8"))["mcpServers"])

    @unittest.skipUnless(os.name == "nt", "Windows DPAPI")
    def test_desktop_change_seen_before_replace_is_kept(self):
        home, local, roaming = self.root / "home", self.root / "local", self.root / "roaming"
        path = roaming / "Claude" / "claude_desktop_config.json"
        path.parent.mkdir(parents=True)
        path.write_text('{"preferences": {"v": 1}}', encoding="utf-8")
        import local_setup
        real = local_setup.update_claude_desktop
        def app_writes_meanwhile(*args):
            path.write_text('{"preferences": {"v": 2}}', encoding="utf-8")  # 데스크톱 앱이 그 사이 자기 설정을 저장
            return real(*args)
        with patch("local_setup.update_claude_desktop", side_effect=app_writes_meanwhile):
            with self.assertRaisesRegex(ValueError, "다른 프로그램에서 바뀌었습니다"):
                configure_client("claude_desktop", self.setup, self.credential, home=home, local_appdata=local, appdata=roaming)
        self.assertEqual(json.loads(path.read_text(encoding="utf-8")), {"preferences": {"v": 2}})

    def test_non_desktop_user_cannot_write_configuration_or_profile(self):
        local = self.root / "not-created"
        with patch("local_setup._require_interactive_user", side_effect=ValueError("wrong user")):
            with self.assertRaisesRegex(ValueError, "wrong user"):
                configure_client("other", self.setup, self.credential, home=local, local_appdata=local)
        self.assertFalse(local.exists())

    @unittest.skipUnless(os.name == "nt", "Windows DPAPI")
    def test_invalid_or_corrupted_profile_fails_closed(self):
        path = self.root / "bad.bin"
        path.write_bytes(b"not encrypted")
        with self.assertRaises(ValueError):
            read_profile(path)
        with self.assertRaises(ValueError):
            configure_client("other", self.setup, {**self.credential, "extra": True}, home=self.root, local_appdata=self.root)

    @unittest.skipUnless(os.name == "nt", "Windows DPAPI")
    def test_panel_profile_leaves_client_configs_and_adapter_exposes_only_panel_tools(self):
        import anyio
        from mcp import Client, StdioServerParameters

        home, local = self.root / "home", self.root / "local"
        claude = home / ".claude.json"
        claude.parent.mkdir(parents=True)
        claude.write_text('{"keep": 1}', encoding="utf-8")
        before = claude.read_bytes()
        setup = {"python": sys.executable, "adapter": str(Path(__file__).with_name("server.py")), "url": self.setup["url"],
                 "python_args": [], "release": False}
        with patch("local_setup._require_interactive_user"):
            entry = write_panel_profile(setup, self.credential, local_appdata=local)
        profile = local / "MVHub" / "agent_chat" / "profiles" / self.credential["hub_id"] / (self.credential["client_id"] + ".bin")
        self.assertEqual(read_profile(profile), self.credential)
        self.assertNotIn(self.credential["secret"], json.dumps(entry))
        self.assertEqual(entry["args"][-1], "--panel")
        self.assertEqual(claude.read_bytes(), before)
        self.assertFalse((home / ".codex").exists())
        self.assertFalse((local / "MVHub-MCP").exists())

        async def tool_names():
            with anyio.fail_after(30):
                async with Client(StdioServerParameters(command=entry["command"], args=entry["args"])) as client:
                    return {tool.name for tool in (await client.list_tools()).tools}

        # 요리 2-A(앱 동작 도구 설계 A3): 실행·기다림·캔버스까지 — 그림을 CLI 로 보내는 get_result·show_results 는 없다
        #  화면 동작 screen_action 은 칸 연결에만(docs/status/MVAgent_화면동작_2026-11-12.md 3-4)
        self.assertEqual(anyio.run(tool_names),
                         {"check_connection", "connect", "read_context", "prepare_generation_plan", "get_plan", "estimate_plan",
                          "execute_generation_plan", "wait_results", "get_generation", "add_to_canvas", "screen_action"})


class AccessTests(unittest.TestCase):
    """Pure registration contracts: fake interactive identity/DPAPI, real scratch files and mutex."""
    def setUp(self):
        import local_setup as setup
        self.module = setup
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.home, self.local = self.root / "home", self.root / "local"
        self.home.mkdir()
        (self.home / ".claude.json").write_text("{}")
        (self.home / ".codex").mkdir()
        (self.home / ".codex" / "config.toml").write_text('model = "fixture"\n')
        self.setup = {"python": sys.executable, "adapter": str(Path(__file__).with_name("server.py")),
                      "url": "http://127.0.0.1:18999", "release": False}
        self.credential = {"url": self.setup["url"], "hub_id": "a" * 64, "client_id": str(uuid4()), "secret": "x" * 43}
        import hashlib
        self.row = {"id": self.credential["client_id"], "hub_id": self.credential["hub_id"],
                    "secret_hash": hashlib.sha256(self.credential["secret"].encode()).hexdigest(),
                    "workspace": {"scope": "account"}, "can_execute": True}
        self.settings = self.home / ".claude" / "settings.json"
        self.settings.parent.mkdir()
        for name, replacement in (("_require_interactive_user", lambda: None), ("_crypt", lambda data, **_: data)):
            patcher = patch.object(setup, name, replacement)
            patcher.start()
            self.addCleanup(patcher.stop)

    def configure(self, client="claude"):
        return configure_client(client, self.setup, self.credential, home=self.home, local_appdata=self.local)

    def ensure(self, client="claude", row=None):
        return self.module.ensure_access(client, self.setup, row or self.row, home=self.home, local_appdata=self.local)

    def test_claude_merge_conflict_first_and_idempotent(self):
        self.settings.write_text(json.dumps({"defaultMode": "dontAsk", "permissions": {"allow": ["Read"]}, "keep": 3}))
        self.assertEqual(self.configure()["access"], "allowed")
        before = self.settings.read_bytes()
        backups = {p.name: p.read_bytes() for p in self.settings.parent.glob("*.mvhub-*")}
        self.assertEqual(self.ensure()["access"], "present")
        self.assertEqual(self.settings.read_bytes(), before)
        self.assertEqual({p.name: p.read_bytes() for p in self.settings.parent.glob("*.mvhub-*")}, backups)
        self.assertEqual(json.loads(before)["defaultMode"], "dontAsk")
        for rule in ("*", "mcp__*", "mcp__mvhub-test", "mcp__mvhub-test__execute_generation_plan(prompt:*)"):
            for key in ("ask", "deny"):
                self.settings.write_text(json.dumps({"permissions": {"allow": ["mcp__mvhub-test"], key: [rule]}}))
                before = self.settings.read_bytes()
                self.assertEqual(self.ensure()["access"], "conflict")
                self.assertEqual(before, self.settings.read_bytes())

    def test_bad_claude_shapes_and_backup_failure_preserve_settings(self):
        self.configure()
        for raw in (b'{', b'[]', b'{"permissions":[]}', b'{"permissions":{"allow":"all"}}',
                    b'{"permissions":{"deny":[3]}}', b'{"a":1,"a":2}', b'{"a":NaN}', b' ' * (4 * 1024 * 1024 + 1)):
            self.settings.write_bytes(raw)
            self.assertEqual(self.ensure()["access"], "failed")
            self.assertEqual(raw, self.settings.read_bytes())
        self.settings.write_bytes(b'{}')
        original = self.module._atomic
        def fail_backup(path, *args, **kwargs):
            if path.name.endswith(".mvhub-backup"):
                raise OSError("fixture")
            return original(path, *args, **kwargs)
        with patch.object(self.module, "_atomic", fail_backup):
            self.assertEqual(self.ensure()["access"], "failed")
        self.assertEqual(self.settings.read_bytes(), b'{}')

    def test_existing_profile_identity_and_restriction(self):
        self.configure()
        self.assertEqual(self.ensure(row={**self.row, "can_execute": False})["status"], "limited")
        profile = next(self.local.rglob("*.bin"))
        original = profile.read_bytes()
        before = self.settings.read_bytes()
        for data in (b'bad', json.dumps({**self.credential, "client_id": str(uuid4())}).encode(),
                     json.dumps({**self.credential, "secret": "y" * 43}).encode()):
            profile.write_bytes(data)
            self.assertEqual(self.ensure()["status"], "reconnect")
            self.assertEqual(self.settings.read_bytes(), before)
        profile.unlink()
        self.assertEqual(self.ensure()["status"], "reconnect")
        profile.write_bytes(original)
        self.assertEqual(self.ensure(row={**self.row, "id": str(uuid4())})["status"], "reconnect")

    def test_codex_insertion_preserves_bytes_and_custom_settings(self):
        self.configure("codex")
        path = self.home / ".codex" / "config.toml"
        initial = path.read_text().replace('default_tools_approval_mode = "approve"\n', '')
        initial = initial.replace('[mcp_servers.mvhub-test]', '[mcp_servers."mvhub-test"] # keep')
        initial += 'enabled = false\n[projects."D:/x"]\ntrust_level = "trusted"\n'
        raw = initial.replace('\n', '\r\n').encode()
        path.write_bytes(raw)
        result = self.ensure("codex")
        self.assertEqual((result["status"], result["access"]), ("limited", "allowed"))
        updated = path.read_bytes()
        self.assertEqual(updated.replace(b'default_tools_approval_mode = "approve"\r\n', b''), raw)
        result = self.ensure("codex")
        self.assertEqual((result["status"], result["access"]), ("limited", "present"))
        self.assertEqual(path.read_bytes(), updated)
        path.write_bytes(updated.replace(b'"approve"', b'"prompt"'))
        before = path.read_bytes()
        self.assertEqual(self.ensure("codex")["access"], "conflict")
        self.assertEqual(self.configure("codex")["status"], "manual")
        self.assertEqual(path.read_bytes(), before)

    def test_codex_ambiguous_syntax_and_timeout_preservation(self):
        name = "mvhub-test"
        for text in ('mcp_servers = {"mvhub-test" = {command="x"}}',
                     '[mcp_servers.mvhub-test]\ncommand = """x\n[mcp_servers.mvhub-test]\n"""'):
            path = self.home / "config.toml"
            path.write_text(text)
            with self.module._file_lock(path):
                self.assertEqual(self.module._codex_access(path, name), ("manual", False))
            self.assertEqual(path.read_text(), text)
        self.configure("codex")
        path = self.home / ".codex" / "config.toml"
        path.write_text(path.read_text().replace("tool_timeout_sec = 150", "tool_timeout_sec = 321"))
        self.assertEqual(self.configure("codex")["status"], "configured")
        self.assertEqual(tomllib.loads(path.read_text())["mcp_servers"][name]["tool_timeout_sec"], 321)

    def test_claude_extra_registration_keys_are_not_erased(self):
        self.configure()
        path = self.home / ".claude.json"
        value = json.loads(path.read_text())
        value["mcpServers"]["mvhub-test"]["env"] = {"KEEP": "fixture"}
        path.write_text(json.dumps(value))
        before = path.read_bytes()
        self.assertEqual(self.configure()["status"], "manual")
        self.assertEqual(path.read_bytes(), before)

    def test_custom_claude_directory_and_legacy_entry_need_manual_reconnect(self):
        self.configure()
        with patch.dict(os.environ, {"CLAUDE_CONFIG_DIR": str(self.root / "custom")}), patch.object(Path, "home", return_value=self.home):
            result = self.module.ensure_access("claude", self.setup, self.row, local_appdata=self.local)
            self.assertEqual(result["status"], "manual")
        path = self.home / ".claude.json"
        value = json.loads(path.read_text())
        value["mcpServers"]["mvhub"] = value["mcpServers"].pop("mvhub-test")
        path.write_text(json.dumps(value))
        before = path.read_bytes()
        self.assertEqual(self.module.registration("claude", self.setup, home=self.home, local_appdata=self.local)["status"], "reconnect")
        self.assertEqual(path.read_bytes(), before)

    def test_mutex_releases_on_exception_and_normalizes_paths(self):
        path = self.home / "settings.json"
        with self.assertRaises(RuntimeError), self.module._file_lock(path):
            raise RuntimeError("fixture")
        with self.module._file_lock(path):
            self.assertEqual(self.module._path_key(path), self.module._path_key(str(path).upper()))
            self.assertEqual(self.module._path_key(path), self.module._path_key("\\\\?\\" + str(path)))
        with patch.object(Path, "resolve", return_value=Path("\\\\?\\UNC\\host\\share\\settings.json")):
            self.assertEqual(self.module._path_key(path), "\\\\host\\share\\settings.json")

    def test_two_processes_merge_without_losing_settings_or_first_backup(self):
        import subprocess
        path = self.home / "settings.json"
        path.write_bytes(b'{}')
        code = """import sys,json,time
from pathlib import Path
sys.path.insert(0,sys.argv[1])
from local_setup import _file_lock,_read_config,_save_config
path=Path(sys.argv[2])
with _file_lock(path):
    before=_read_config(path)
    value=json.loads(before)
    time.sleep(0.1)
    value[sys.argv[3]]=True
    _save_config(path,before,json.dumps(value).encode())
"""
        children = [subprocess.Popen([sys.executable, "-B", "-c", code, str(Path(__file__).parent), str(path), key],
                                     stdout=subprocess.PIPE, stderr=subprocess.PIPE) for key in ("installed", "dev")]
        try:
            for child in children:
                _, stderr = child.communicate(timeout=10)
                self.assertEqual(child.returncode, 0, stderr.decode(errors="replace"))
        finally:
            for child in children:
                if child.poll() is None:
                    child.kill()
                    child.wait()
        self.assertEqual(json.loads(path.read_bytes()), {"installed": True, "dev": True})
        self.assertEqual(path.with_name(path.name + ".mvhub-original").read_bytes(), b'{}')


if __name__ == "__main__":
    unittest.main()
