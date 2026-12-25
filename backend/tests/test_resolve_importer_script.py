"""Resolve 메뉴용 MVHub Importer 독립 스크립트 검증."""

from __future__ import annotations

import importlib.util
import tempfile
import unicodedata
import unittest
from pathlib import Path
from unittest import mock


SCRIPT_PATH = (
    Path(__file__).resolve().parents[1]
    / "app"
    / "resources"
    / "resolve"
    / "MVHub_Importer.py"
)


def _load_importer():
    spec = importlib.util.spec_from_file_location("mvhub_importer_test", SCRIPT_PATH)
    module = importlib.util.module_from_spec(spec)
    assert spec and spec.loader
    spec.loader.exec_module(module)
    return module


class FakeClip:
    def __init__(self, path: str):
        self.path = path
        self.third_party_metadata = {}

    def GetClipProperty(self, name=None):
        return self.path if name == "File Path" else {"File Path": self.path}

    def GetThirdPartyMetadata(self, key=None):
        return self.third_party_metadata.get(key, "") if key else self.third_party_metadata

    def SetThirdPartyMetadata(self, key, value):
        self.third_party_metadata[key] = value
        return True


class FakeFolder:
    def __init__(self, name: str):
        self.name = name
        self.children = []
        self.clips = []

    def GetName(self):
        return self.name

    def GetSubFolderList(self):
        return self.children

    def GetClipList(self):
        return self.clips


class FakeMediaPool:
    def __init__(self):
        self.root = FakeFolder("Master")
        self.current = self.root
        self.import_calls = []

    def GetRootFolder(self):
        return self.root

    def GetCurrentFolder(self):
        return self.current

    def AddSubFolder(self, parent, name):
        folder = FakeFolder(name)
        parent.children.append(folder)
        return folder

    def SetCurrentFolder(self, folder):
        self.current = folder
        return True

    def ImportMedia(self, paths):
        self.import_calls.append(list(paths))
        # 실제 API 처럼 경로 목록과 clipInfo dict 목록을 모두 받는다.
        clips = [
            FakeClip(path["FilePath"] if isinstance(path, dict) else path)
            for path in paths
        ]
        self.current.clips.extend(clips)
        return clips

    def RefreshFolders(self):
        return None


class FakeProject:
    def __init__(self, media_pool, project_id="resolve-1", name="편집 프로젝트"):
        self.media_pool = media_pool
        self.project_id = project_id
        self.name = name

    def GetMediaPool(self):
        return self.media_pool

    def GetUniqueId(self):
        return self.project_id

    def GetName(self):
        return self.name


class FakeManager:
    def __init__(self, project):
        self.project = project
        self.saved = 0

    def GetCurrentProject(self):
        return self.project

    def SaveProject(self):
        self.saved += 1
        return True


class FakeResolve:
    def __init__(self, manager):
        self.manager = manager

    def GetProjectManager(self):
        return self.manager


class ResolveImporterScriptTests(unittest.TestCase):
    def test_same_selector_as_hub_including_unicode_and_duplicates(self):
        from app.services import resolve_bridge
        cases = [("B", ["A"], []), ("B", ["A"], ["A"]), ("B", ["A"], ["B", "A"]),
                 ("B", ["A", "C"], ["A", "C"]), ("A", ["A", "B"], ["A"]),
                 ("한글/X", ["한글_x", "한글\\X"], ["한글_x"]),
                 ("B", ["A"], ["B", "b"]), ("B", ["A"], ["A", "a"])]
        for name, aliases, existing in cases:
            with self.subTest(existing=existing):
                root, hub = FakeFolder("Master"), FakeFolder("MV Hub")
                root.children, hub.children = [hub], [FakeFolder(value) for value in existing]
                manifest = {"project_name": name, "project_former_names": aliases}
                try:
                    expected = resolve_bridge._select_project_bin(root, manifest)
                except resolve_bridge.ResolveBridgeError as exc:
                    with self.assertRaises(self.importer.ImporterError) as raised:
                        self.importer._select_project_bin(root, manifest)
                    self.assertEqual(raised.exception.code, exc.code)
                else:
                    result = self.importer._select_project_bin(root, manifest)
                    self.assertEqual(result, expected)

    def test_renamed_import_uses_old_bin_then_warns_for_coexistence(self):
        manifest = self._manifest()
        with mock.patch.object(self.importer, "_post_result") as post:
            self.importer._import_locked(self.resolve, [manifest], "http://127.0.0.1")
            old_bin = self.pool.root.children[0].children[0]
            manifest.update(project_name="New", project_former_names=[manifest["project_name"]])
            self.importer._import_locked(self.resolve, [manifest], "http://127.0.0.1")
            result = post.call_args.args[2]
            self.assertEqual((result["imported"], result["skipped"]), (0, 1))
            self.assertEqual(result["target_root"], "MV Hub/" + old_bin.name)
            new_bin = FakeFolder("New")
            self.pool.root.children[0].children.append(new_bin)
            message = self.importer._import_locked(self.resolve, [manifest], "http://127.0.0.1")
            self.assertIn("자동으로 합치지", message)
            self.assertTrue(old_bin.children[0].children[0].clips)
            self.assertEqual(post.call_args.args[2]["target_root"], "MV Hub/New")

    def test_nfc_project_name_reuses_nfd_bin_without_creating_or_importing(self):
        manifest = self._manifest()
        composed = manifest["project_name"]
        manifest["project_name"] = unicodedata.normalize("NFD", composed)
        self.assertNotEqual(manifest["project_name"], composed)
        with mock.patch.object(self.importer, "_post_result") as post:
            self.importer._import_locked(self.resolve, [manifest], "http://127.0.0.1")
            hub = self.pool.root.children[0]
            original = hub.children[0]
            manifest["project_name"] = composed
            with mock.patch.object(self.pool, "AddSubFolder", wraps=self.pool.AddSubFolder) as add, \
                    mock.patch.object(self.pool, "ImportMedia", wraps=self.pool.ImportMedia) as imports:
                self.importer._import_locked(self.resolve, [manifest], "http://127.0.0.1")
            result = post.call_args.args[2]
            self.assertEqual((result["status"], result["imported"], result["skipped"]), ("complete", 0, 1))
            self.assertEqual(hub.children, [original])
            self.assertEqual(result["target_root"], "MV Hub/" + original.name)
            add.assert_not_called()
            imports.assert_not_called()

    def test_ambiguity_or_read_failure_posts_failure_without_mutations(self):
        manifest = self._manifest()
        manifest.update(project_name="New", project_former_names=["Old", "Older"])
        hub = FakeFolder("MV Hub")
        self.pool.root.children = [hub]
        hub.children = [FakeFolder("Old"), FakeFolder("Older")]
        for failure in (False, True):
            with self.subTest(failure=failure), mock.patch.object(self.importer, "_post_result") as post, \
                    mock.patch.object(self.pool, "SetCurrentFolder") as select, mock.patch.object(self.pool, "AddSubFolder") as add, \
                    mock.patch.object(hub, "GetSubFolderList", side_effect=RuntimeError("offline") if failure else None, return_value=hub.children):
                self.importer._import_locked(self.resolve, [manifest], "http://127.0.0.1")
                result = post.call_args.args[2]
                self.assertEqual((result["status"], result["imported"], result["skipped"], result["error_count"]), ("failed", 0, 0, 1))
                if not failure:
                    self.assertEqual(result["error_code"], "project_bin_ambiguous")
                select.assert_not_called()
                add.assert_not_called()
                self.assertFalse(self.pool.import_calls)

    def test_recovery_filename_matches_hub_and_missing_old_bin_still_blocks(self):
        from app.services import resolve_bridge
        manifest = self._manifest()
        manifest.update(project_name="New", project_former_names=["한글/Film"])
        folder = Path(manifest["manifest_root"]) / ".mvhub" / "resolve-recovery"
        folder.mkdir(parents=True)
        label = self.importer._project_labels(manifest)[1]
        path = self.importer._recovery_record_path(str(folder), "resolve-1", label)
        expected = resolve_bridge._recovery_record_path(folder, "resolve-1", resolve_bridge._path_identity(("MV Hub", label)))
        self.assertEqual(Path(path), expected)
        Path(path).write_text("{}")
        with mock.patch.object(self.importer, "_post_result") as post, mock.patch.object(self.pool, "SetCurrentFolder") as select, \
                mock.patch.object(self.pool, "AddSubFolder") as add:
            self.importer._import_locked(self.resolve, [manifest], "http://127.0.0.1")
        self.assertEqual(post.call_args.args[2]["error_code"], "rebuild_recovery_pending")
        select.assert_not_called()
        add.assert_not_called()
        self.assertEqual(Path(path).read_text(), "{}")

    def setUp(self):
        self.importer = _load_importer()
        self.temp = tempfile.TemporaryDirectory()
        self.source = Path(self.temp.name) / "clip.mp4"
        self.source.write_bytes(b"video")
        self.pool = FakeMediaPool()
        self.manager = FakeManager(FakeProject(self.pool))
        self.resolve = FakeResolve(self.manager)

    def tearDown(self):
        self.temp.cleanup()

    def _manifest(self):
        return {
            "project_id": "p1",
            "project_name": "MV 프로젝트",
            "manifest_root": str(Path(self.temp.name) / "@davinci"),
            "transfer_id": "transfer-1",
            "resolve_target": {
                "project_id": "resolve-1",
                "project_name": "편집 프로젝트",
            },
            "items": [
                {
                    "generation_id": "generation-1",
                    "status": "downloaded",
                    "folder_path": "e001/c0010",
                    "local_path": str(self.source),
                }
            ],
        }

    def test_imports_pending_media_and_records_completion(self):
        calls = []

        def fake_http(method, path, payload=None, bases=None):
            calls.append((method, path, payload, bases))
            if method == "GET":
                return {"items": [self._manifest()]}, "http://127.0.0.1:8010"
            return {"ok": True}, "http://127.0.0.1:8010"

        with mock.patch.object(self.importer, "_http_json", side_effect=fake_http):
            message = self.importer.import_pending(self.resolve)

        mv_hub = self.pool.root.children[0]
        project = mv_hub.children[0]
        episode = project.children[0]
        sequence = episode.children[0]
        self.assertEqual(
            [mv_hub.name, project.name, episode.name, sequence.name],
            ["MV Hub", "MV 프로젝트", "e001", "c0010"],
        )
        self.assertEqual(sequence.clips[0].path, str(self.source))
        self.assertIn("generation-1", sequence.clips[0].third_party_metadata["MV Hub"])
        self.assertIn("새 원본 1개", message)
        self.assertEqual(calls[-1][2]["status"], "complete")
        self.assertEqual(self.manager.saved, 1)

    def test_save_precedes_post_inside_project_lock(self):
        events = []
        second = self._manifest()
        second["items"][0]["folder_path"] = "other"
        with (
            mock.patch.object(self.importer.FileLock, "try_acquire", side_effect=lambda: events.append("lock") or True),
            mock.patch.object(self.importer.FileLock, "release", side_effect=lambda: events.append("release")),
            mock.patch.object(self.manager, "SaveProject", side_effect=lambda: events.append("save") or True),
            mock.patch.object(self.importer, "_post_result", side_effect=lambda *_: events.append("post")),
        ):
            self.importer._import_locked(self.resolve, [second, self._manifest()], "hub")
        self.assertEqual(events, ["lock", "save", "post", "release"] * 2)

    def test_save_false_or_exception_remains_retryable(self):
        for failure in (False, RuntimeError("save")):
            manifest = self._manifest()
            manifest["items"][0]["folder_path"] = str(failure)
            manifest["items"].append({"status": "skipped", "local_path": str(self.source) + ".gone"})
            with self.subTest(failure=failure), mock.patch.object(self.manager, "SaveProject", side_effect=[failure]), \
                    mock.patch.object(self.importer, "_post_result") as post:
                message = self.importer._import_locked(self.resolve, [self._manifest(), manifest], "hub")
                post.assert_called_once()
                self.assertIn("중단", message)
                result = post.call_args.args[2]
                self.assertEqual((result["status"], result.get("error_code")), ("failed", "save_failed"))
                self.assertEqual((result["imported"], result["skipped"], result["error_count"], result["total"]), (0, 0, 2, 2))
                self.assertIn("새 원본 0개, 기존 0개, 실패 2개", message)
                self.assertIn("저장", message)

    def test_save_by_name_when_id_unavailable_preserves_bin_warnings_on_failure(self):
        manifest = self._manifest()
        self.manager.project.project_id = ""
        with (
            mock.patch.object(self.importer, "_select_project_bin", return_value=(None, "New", ["old bin"])),
            mock.patch.object(self.manager, "SaveProject", return_value=False) as save,
            mock.patch.object(self.importer, "_post_result") as post,
        ):
            self.importer._import_locked(self.resolve, [manifest], "hub")
        save.assert_called_once()
        self.assertEqual(post.call_args.args[2]["warnings"], ["old bin"])

    def test_save_failed_retry_with_existing_clips_saves_again(self):
        manifest = self._manifest()
        with mock.patch.object(self.importer, "_post_result") as post:
            self.importer._import_locked(self.resolve, [manifest], "hub")
            self.importer._import_locked(self.resolve, [manifest], "hub")
            self.assertEqual(self.manager.saved, 2)
            manifest["resolve_import"] = {"status": "failed", "error_code": "save_failed"}
            self.importer._import_locked(self.resolve, [manifest], "hub")
            self.assertEqual(self.manager.saved, 3)
            self.assertEqual(post.call_args.args[2]["skipped"], 1)
            manifest["resolve_import"] = {"status": "complete"}
            manifest["items"][0]["job_id"] = "new-job"
            self.importer._import_locked(self.resolve, [manifest], "hub")
            self.assertEqual(self.manager.saved, 4)
            self.assertEqual(len(self.pool.import_calls), 1)

    def test_duplicate_transfer_waits_after_failed_save_then_saves_skipped_clip(self):
        first = self._manifest()
        second = dict(first, transfer_id="transfer-2")
        with (
            mock.patch.object(self.manager, "SaveProject", side_effect=[False, True]) as save,
            mock.patch.object(self.importer, "_post_result", side_effect=[RuntimeError("offline"), None]) as post,
        ):
            message = self.importer._import_locked(self.resolve, [second, first], "hub")
            self.assertIn("중단", message)
            self.assertIn("완료 기록 실패", message)
            post.assert_called_once()
            self.assertIs(post.call_args.args[1], first)
            self.assertEqual(post.call_args.args[2]["status"], "failed")
            self.importer._import_locked(self.resolve, [second], "hub")
            self.assertEqual(save.call_count, 2)
            self.assertIs(post.call_args.args[1], second)
            result = post.call_args.args[2]
            self.assertEqual((result["status"], result["skipped"]), ("complete", 1))
            self.assertEqual(len(self.pool.import_calls), 1)

    def test_menu_saves_existing_clip_after_legacy_direct_partial(self):
        manifest = self._manifest()
        with mock.patch.object(self.importer, "_post_result") as post:
            self.importer._import_locked(self.resolve, [manifest], "hub")
            manifest["resolve_import"] = {"status": "partial", "error_code": "api_unavailable"}
            with mock.patch.object(self.manager, "SaveProject", return_value=False) as save:
                self.importer._import_locked(self.resolve, [manifest], "hub")
            save.assert_called_once()
            self.assertEqual(post.call_args.args[2]["error_code"], "save_failed")
            self.assertEqual(len(self.pool.import_calls), 1)

    def test_changed_project_is_not_saved_and_stops_remaining_transfers(self):
        for uid, name in (("other", "편집 프로젝트"), ("", "다른 이름")):
            manifest = self._manifest()
            manifest["items"][0]["folder_path"] = name
            with self.subTest(uid=uid), mock.patch.object(self.importer, "_post_result") as post, \
                    mock.patch.object(self.manager, "GetCurrentProject", side_effect=[self.manager.project, FakeProject(self.pool, uid, name)]):
                self.importer._import_locked(self.resolve, [self._manifest(), manifest], "hub")
                self.assertEqual(self.manager.saved, 0)
                post.assert_called_once()
                self.assertEqual(post.call_args.args[2]["status"], "failed")

    def test_missing_prepared_file_is_partial(self):
        manifest = self._manifest()
        missing = self.source.with_name("missing.mp4")
        manifest["items"].extend([dict(manifest["items"][0], status="skipped", local_path=str(missing)), {"status": "error"}])
        with mock.patch.object(self.importer, "_post_result") as post:
            self.importer._import_locked(self.resolve, [manifest], "hub")
            result = post.call_args.args[2]
            self.assertEqual((result["status"], result["total"], result["imported"], result["error_count"]), ("partial", 2, 1, 1))
            self.assertEqual(result["error"], "원본 파일 없음 1개")
            missing.write_bytes(b"video")
            self.importer._import_locked(self.resolve, [manifest], "hub")
            result = post.call_args.args[2]
            self.assertEqual((result["status"], result["total"], result["imported"], result["skipped"]), ("complete", 2, 1, 1))

    def test_all_missing_is_deferred_and_preflight_counts_missing(self):
        manifest = self._manifest()
        manifest["items"].append({"status": "downloaded", "local_path": str(self.source) + ".gone"})
        with mock.patch.object(self.importer, "_post_result") as post, \
                mock.patch.object(self.importer, "_check_recovery", side_effect=RuntimeError("stop")):
            self.importer._import_locked(self.resolve, [manifest], "hub")
            result = post.call_args.args[2]
            self.assertEqual((result["total"], result["error_count"]), (2, 2))
            manifest["items"].pop(0)
            self.importer._import_locked(self.resolve, [manifest], "hub")
            post.assert_called_once()
            self.assertEqual(self.manager.saved, 0)

    def test_different_target_project_is_left_pending(self):
        manifest = self._manifest()
        manifest["resolve_target"]["project_id"] = "another-project"

        def fake_http(method, _path, payload=None, bases=None):
            if method == "GET":
                return {"items": [manifest]}, "http://127.0.0.1:8010"
            self.fail("다른 프로젝트 전송은 완료 처리하면 안 됩니다")

        with mock.patch.object(self.importer, "_http_json", side_effect=fake_http):
            message = self.importer.import_pending(self.resolve)

        self.assertIn("다른 프로젝트 전송은 보류", message)
        self.assertEqual(self.pool.root.children, [])
        self.assertEqual(self.manager.saved, 0)


if __name__ == "__main__":
    unittest.main()
