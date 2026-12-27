"""Resolve Media Pool 가져오기 — 계층·중복·복원 검증."""

from __future__ import annotations

import copy
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import pytest

from app.services import resolve_bridge
from app.services.resolve_bridge import import_manifest_to_current_project


@pytest.fixture(autouse=True)
def restore_resolve_api_paths(monkeypatch):
    """_prepare_resolve_api 는 찾은 모듈 폴더와 DLL 을 이 프로세스에 심는다 — 시험의 임시 폴더가 뒤 시험에 남지 않게 되돌린다."""
    monkeypatch.setattr(sys, "path", [*sys.path])
    with mock.patch.dict(os.environ):
        yield


class FakeClip:
    _next_id = 0

    def __init__(self, path: str):
        type(self)._next_id += 1
        self.unique_id = f"clip-{type(self)._next_id}"
        self.path = path
        self.third_party_metadata = {}
        self.name = Path(path).name
        self.usage = "0"

    def GetUniqueId(self):
        return self.unique_id

    def GetClipProperty(self, key=None):
        props = {"File Path": self.path, "Clip Name": self.name, "Usage": self.usage}
        return props.get(key, "") if key else props

    def SetClipProperty(self, key, value):
        if key == "Clip Name":
            self.name = value
        return False

    def ReplaceClip(self, path):
        self.path = path
        self.third_party_metadata.clear()
        return True

    def GetThirdPartyMetadata(self, key=None):
        return self.third_party_metadata.get(key, "") if key else self.third_party_metadata

    def SetThirdPartyMetadata(self, key, value=None):
        if isinstance(key, dict):
            self.third_party_metadata.update(key)
            return True
        self.third_party_metadata[key] = value
        return True


class PanelStagingTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.media = Path(self.tmp.name) / "media"
        self.media.mkdir()
        self.path = self.media / "one.png"
        self.path.write_bytes(b"image")
        self.pool = FakeMediaPool()
        self.project = FakeProject(self.pool)
        self.manager = FakeProjectManager(self.project)
        self.resolve = FakeResolve(self.manager)
        self.payload = {"project_id": "p", "project_name": "Film", "folder_path": "S/C1", "create": True,
                        "manifest_root": str(Path(self.tmp.name) / "journal"), "hub_key": "hub", "account": "a",
                        "media_root": str(self.media), "resolve_project_id": self.project.unique_id,
                        "items": [{"gen_id": "g", "path": str(self.path), "label": "Jay · Model · 5s"}]}
        self.assertEqual(self.run_op("target")["state"], "ok")
        self.folder = self.pool.current

    def run_op(self, operation, **kwargs):
        return resolve_bridge.panel_operation({**self.payload, "operation": operation, **kwargs}, resolve=self.resolve)

    def staged(self, usage="0"):
        self.assertEqual(self.run_op("stage")["items"][0]["state"], "staged")
        clip = self.folder.clips[-1]
        clip.usage = usage
        return clip

    def record(self, clip):
        return {"account": "a", "hub_key": "hub", "resolve_project_id": self.project.unique_id,
                "project_id": "p", "gen_id": "g", "item_id": clip.unique_id, "bin_id": self.folder.unique_id,
                "local_path": str(self.path), "nas_path": str(Path(self.tmp.name) / "nas.png")}

    def test_present_job_stamp_failure_keeps_drag(self):
        clip = self.staged()
        self.payload["items"][0]["job_id"] = "job"
        with mock.patch.object(clip, "SetThirdPartyMetadata", return_value=False) as stamp:
            result = self.run_op("stage")
        self.assertTrue(stamp.called)
        self.assertEqual(result["items"][0]["state"], "present")
        self.assertEqual(result["drag_items"]["g"]["item_id"], clip.unique_id)

    def test_stage_present_and_adopt_keep_job(self):
        clip = self.staged()
        self.payload["items"][0]["job_id"] = "job"
        self.assertEqual(self.run_op("stage")["items"][0]["state"], "present")
        mark = resolve_bridge._panel_raw_mark(clip)
        self.assertEqual((mark["job_id"], mark["staged_by"], mark["item_id"]), ("job", "hub", clip.unique_id))
        self.assertEqual(self.run_op("adopt", gen_id="g", records=[self.record(clip)])["state"], "in_bin")
        self.assertEqual(resolve_bridge._panel_raw_mark(clip), {
            "generation_id": "g", "project_id": "p", "version": 1, "job_id": "job"})

    def test_stage_name_readback_raw_marker_and_no_save(self):
        clip = self.staged()
        self.assertEqual(clip.name, "Jay · Model · 5s")
        self.assertEqual(resolve_bridge._panel_raw_mark(clip)["item_id"], clip.unique_id)
        self.assertEqual(self.run_op("stage")["items"][0]["state"], "present")
        self.assertEqual(len(self.pool.import_calls), 1)
        self.assertEqual(self.manager.saved, 0)

    def test_drag_ready_requires_one_owned_local_item(self):
        result = self.run_op("stage")
        clip = self.folder.clips[-1]
        self.assertEqual(result["drag_items"]["g"], {
            "path": clip.path, "item_id": clip.unique_id, "preview_url": "/media/one.png"})
        self.assertEqual(self.run_op("stage")["drag_items"], result["drag_items"])
        duplicate = FakeClip(str(self.path))
        resolve_bridge._panel_stamp(duplicate, "g", "p", lambda: None, hub_key="hub")
        self.folder.clips.append(duplicate)
        self.assertEqual(self.run_op("stage")["drag_items"], {})

    def test_unowned_local_drop_blocks_inventory_without_taking_ownership(self):
        original = self.staged()
        dropped = FakeClip(str(self.path))
        dropped.usage = "1"
        self.pool.root.clips.append(dropped)
        with mock.patch.object(dropped, "GetThirdPartyMetadata", side_effect=AssertionError("풀 밖 항목의 표식 조회 금지")) as metadata:
            inventory = self.run_op("inventory")
            metadata.assert_not_called()
        self.assertEqual(inventory["unmanaged_local"], 1)
        self.assertEqual([item["item_id"] for item in inventory["items"]], [original.unique_id])
        self.assertEqual(dropped.third_party_metadata, {})
        self.assertTrue(self.path.is_file())

    def test_drag_keeps_resolve_path_spelling(self):
        clip = self.staged()
        clip.path = str(self.media) + "/./one.png"
        result = self.run_op("stage")
        self.assertEqual(result["drag_items"]["g"]["path"], clip.path)
        self.assertEqual(result["drag_items"]["g"]["preview_url"], "/media/one.png")

    def test_drag_info_failure_preserves_completed_stage_result(self):
        with mock.patch.object(resolve_bridge, "quote", side_effect=ValueError("preview read failed")):
            result = self.run_op("stage")
        self.assertEqual(result["state"], "ok")
        self.assertEqual(result["items"], [{"gen_id": "g", "state": "staged"}])
        self.assertEqual(result["drag_items"], {})
        self.assertEqual(len(self.folder.clips), 1)
        self.assertEqual(self.manager.saved, 0)

    def test_local_drag_restarts_beside_preserved_used_nas_item(self):
        nas_path = Path(self.tmp.name) / "nas.png"
        nas_path.write_bytes(b"image")
        nas = FakeClip(str(nas_path))
        nas.usage = "1"
        resolve_bridge.stamp_and_verify(nas, "g", "p")
        self.folder.clips.append(nas)
        original_id = nas.unique_id
        prestage = resolve_bridge._panel_stage(self.pool, self.folder, self.payload, self.project.unique_id,
                                               lambda: None, rename=False)
        self.assertEqual(prestage["items"], [{"gen_id": "g", "state": "present"}])
        self.assertEqual(prestage["drag_items"], {})
        self.assertEqual((len(self.folder.clips), self.pool.import_calls), (1, []))
        result = self.run_op("stage")
        local = self.folder.clips[-1]
        self.assertEqual(result["items"], [{"gen_id": "g", "state": "staged"}])
        self.assertEqual(result["drag_items"]["g"]["item_id"], local.unique_id)
        self.assertIs(self.folder.clips[0], nas)
        self.assertEqual((nas.unique_id, nas.path, nas.usage), (original_id, str(nas_path), "1"))
        self.assertEqual(self.run_op("stage")["items"], [{"gen_id": "g", "state": "present"}])
        self.assertEqual(len(self.folder.clips), 2)
        inventory = self.run_op("inventory")
        self.assertEqual([(row["item_id"], row["usage"]) for row in inventory["items"]], [(local.unique_id, 0)])
        self.assertEqual(self.manager.saved, 0)

    def test_missing_bin_defers_without_creating(self):
        def add_and_select(parent, name):
            # 실제 리졸브처럼 새 빈이 지금 빈이 된다(11-11 mv test 실측).
            folder = FakeMediaPool.AddSubFolder(self.pool, parent, name)
            self.pool.current = folder
            return folder
        self.pool.current = self.pool.root
        with mock.patch.object(self.pool, "AddSubFolder", side_effect=add_and_select) as add:
            result = self.run_op("stage", folder_path="S/C2")
            self.assertEqual((result["state"], result["deferred"], result["items"]), ("ok", 1, [{"gen_id": "g", "state": "deferred"}]))
            self.assertEqual((result["bin_id"], result["bin_path"]), ("", "MV Hub/Film/S/C2"))  # 상태 줄에 옛 빈이 남지 않게(Codex P3)
            self.assertEqual((add.call_count, self.pool.import_calls), (0, []))
            self.assertIs(self.pool.current, self.pool.root)
            self.assertIsNone(resolve_bridge._folder_at_path(self.pool.root, ("MV Hub", "Film", "S", "C2")))
            # [맞추기] = target(create) 뒤 stage 는 가져온다.
            self.assertEqual(self.run_op("target", folder_path="S/C2")["state"], "ok")
            self.assertEqual(self.run_op("stage", folder_path="S/C2")["items"][0]["state"], "staged")

    def selecting_add(self, skip=()):
        real = FakeMediaPool.AddSubFolder
        def add(parent, name):
            if name in skip:
                return None
            folder = real(self.pool, parent, name)
            self.pool.current = folder  # 실제 리졸브처럼 새 빈이 지금 빈이 된다(11-11 실측)
            return folder
        return mock.patch.object(self.pool, "AddSubFolder", side_effect=add)

    def duplicate_add(self, name):
        made = {}
        real = FakeMediaPool.AddSubFolder
        def add(parent, requested):
            folder = real(self.pool, parent, requested)
            if requested == name:
                made["winner"] = folder
                folder = real(self.pool, parent, requested + " copy")
                made["copy"] = folder
            self.pool.current = folder
            return folder
        return mock.patch.object(self.pool, "AddSubFolder", side_effect=add), made

    def bin(self, *names):
        return resolve_bridge._folder_at_path(self.pool.root, ("MV Hub", "Film", *names))

    def test_episode_target_makes_cut_bins_and_returns_to_episode(self):
        self.assertNotIn("bins", self.run_op("target"))  # create_paths 없으면 지금과 같다
        with self.selecting_add():
            result = self.run_op("target", folder_path="E1", episode_path="E1", create_paths=["E1/C10", "E1/C20"])
        episode = self.bin("E1")
        self.assertEqual(result["bins"], {"E1/C10": self.bin("E1", "C10").unique_id, "E1/C20": self.bin("E1", "C20").unique_id})
        self.assertEqual((result["bin_id"], result["episode_bin_id"], result["bin_create_failed"]), (episode.unique_id, episode.unique_id, []))
        self.assertIs(self.pool.current, episode)  # 마지막에 만든 C20 이 아니라 에피소드 빈
        self.assertEqual(self.pool.import_calls, [])

    def test_episode_target_partial_failure_still_aligns(self):
        with self.selecting_add(skip={"C20"}):
            result = self.run_op("target", folder_path="E1/C10", episode_path="E1", create_paths=["E1/C10", "E1/C20", "E1/C30"])
        self.assertEqual((result["state"], sorted(result["bins"]), result["bin_create_failed"]), ("ok", ["E1/C10", "E1/C30"], ["E1/C20"]))
        self.assertIs(self.pool.current, self.bin("E1", "C10"))

    def episode_op(self, **kwargs):
        return self.run_op("target", folder_path="E1", episode_path="E1", create_paths=["E1/C10", "E1/C20", "E1/C30"], **kwargs)

    def test_episode_target_preserves_existing_bins_clips_and_ids(self):
        self.run_op("target", folder_path="E1/C30")
        old = self.bin("E1", "C30")
        old_id = old.unique_id
        clip = FakeClip(str(self.path))
        old.clips.append(clip)
        child = FakeMediaPool.AddSubFolder(self.pool, old, "Notes")
        child_id = child.unique_id
        nested_clip = FakeClip(str(self.path))
        child.clips.append(nested_clip)
        before = {folder.unique_id for folder, _ in resolve_bridge._panel_walk(self.bin())}
        with mock.patch.object(self.manager, "SaveProject", wraps=self.manager.SaveProject) as save, \
                mock.patch.object(self.manager, "ExportProject", wraps=self.manager.ExportProject) as export, \
                mock.patch.object(self.pool, "MoveFolders", wraps=self.pool.MoveFolders) as move_folders, \
                mock.patch.object(self.pool, "MoveClips", wraps=self.pool.MoveClips) as move_clips, \
                mock.patch.object(self.pool, "DeleteFolders", wraps=self.pool.DeleteFolders) as delete:
            result = self.episode_op()
            self.assertEqual(result["state"], "ok")
            self.assertIs(self.bin("E1", "C30"), old)
            self.assertEqual((old.unique_id, old.clips, old.children), (old_id, [clip], [child]))
            self.assertEqual((child.unique_id, child.clips), (child_id, [nested_clip]))
            self.assertTrue(before <= {folder.unique_id for folder, _ in resolve_bridge._panel_walk(self.bin())})
            self.assertEqual([folder.name for folder in self.bin("E1").children], ["C30", "C10", "C20"])
            self.assertEqual((result["reordered"], result["ids_changed"], result["folder_order_backup"], result["order_error"]), (False, False, "", ""))
            self.assertEqual(result["bins"], {f"E1/{name}": self.bin("E1", name).unique_id for name in ("C10", "C20", "C30")})
            self.assertIs(self.pool.current, self.bin("E1"))
            with mock.patch.object(self.pool, "AddSubFolder", wraps=self.pool.AddSubFolder) as add:
                again = self.episode_op()
            add.assert_not_called()
            self.assertEqual(again["bins"], result["bins"])
            for operation in (save, export, move_folders, move_clips, delete):
                operation.assert_not_called()

    def test_episode_target_creates_shuffled_paths_in_natural_order(self):
        with mock.patch.object(self.pool, "AddSubFolder", wraps=self.pool.AddSubFolder) as add:
            result = self.run_op("target", folder_path="E1", episode_path="E1", create_paths=["E1/C30", "E1/C20", "E1/C2", "E1/C10"])
        self.assertEqual(result["state"], "ok")
        self.assertEqual([folder.name for folder in self.bin("E1").children], ["C2", "C10", "C20", "C30"])
        self.assertEqual([call.args[1] for call in add.call_args_list], ["E1", "C2", "C10", "C20", "C30"])

    def test_episode_target_selection_failure_still_returns_preserved_ids(self):
        self.run_op("target", folder_path="E1/C30")
        self.run_op("target", folder_path="E1/C10")
        with mock.patch.object(self.pool, "SetCurrentFolder", return_value=False):
            failed = self.episode_op()
        self.assertEqual((failed["state"], failed["ids_changed"]), ("unavailable", False))
        self.assertEqual(failed["bins"], {f"E1/{name}": self.bin("E1", name).unique_id for name in ("C10", "C20", "C30")})
        self.run_op("target", folder_path="E2/C30")
        self.run_op("target", folder_path="E2/C10")
        real = resolve_bridge._destination_folder
        def dest(pool, root, parts, guard=None, *, cleanup_duplicate=True):
            if parts[-1] == "C99":
                raise RuntimeError("빈 만들기 실패")
            return real(pool, root, parts, guard, cleanup_duplicate=cleanup_duplicate)
        with mock.patch.object(resolve_bridge, "_destination_folder", side_effect=dest):
            boom = self.run_op("target", folder_path="E2/C99", episode_path="E2", create_paths=["E2/C10", "E2/C20", "E2/C30"])
        self.assertEqual((boom["state"], boom["ids_changed"], sorted(boom["bins"])), ("unavailable", False, ["E2/C10", "E2/C20", "E2/C30"]))

    def test_failure_inside_bins_helper_after_creation_invalidates_ids(self):
        self.run_op("target", folder_path="E1/C30")
        self.run_op("target", folder_path="E1/C10")
        real = resolve_bridge._panel_walk
        def walk(folder, parts=()):  # 생성이 끝난 뒤 도우미의 마지막 트리 훑기에서 예외
            if folder is not self.pool.root and len(parts) == 0 and self.bin("E1", "C20") is not None:
                raise RuntimeError("트리 읽기 실패")
            return real(folder, parts)
        with mock.patch.object(resolve_bridge, "_panel_walk", side_effect=walk):
            result = self.episode_op()
        self.assertEqual((result["state"], result["ids_changed"], "bins" in result), ("unavailable", True, False))  # Codex P2(3차)
        self.assertEqual([folder.name for folder in self.bin("E1").children], ["C30", "C10", "C20"])

    def test_keep_current_restores_current_bin(self):
        self.pool.current = self.folder  # 사람이 S/C1 을 보는 중
        with self.selecting_add():
            result = self.run_op("target", folder_path="S", episode_path="S", create_paths=["S/C1", "S/C2"], keep_current=True)
        self.assertEqual((result["state"], result["bin_id"], result["ids_changed"]), ("ok", self.folder.unique_id, False))
        self.assertIs(self.pool.current, self.folder)
        self.assertEqual(sorted(result["bins"]), ["S/C1", "S/C2"])

    def test_keep_current_restores_original_id_after_adding_missing_cut(self):
        self.run_op("target", folder_path="S/C3")
        old = self.pool.current
        with self.selecting_add():
            result = self.run_op("target", folder_path="S", episode_path="S", create_paths=["S/C1", "S/C2", "S/C3"], keep_current=True)
        now = self.bin("S", "C3")
        self.assertEqual((result["state"], result["ids_changed"], result["bin_id"]), ("ok", False, old.unique_id))
        self.assertIs(now, old)
        self.assertIs(self.pool.current, now)

    def test_keep_current_restore_error_after_creation_still_returns_bins(self):
        self.run_op("target", folder_path="S/C3")
        real = resolve_bridge._panel_restore_current
        calls = []
        def restore(*args):
            calls.append(args)
            if len(calls) == 1:
                raise RuntimeError("되돌리기 읽기 실패")
            return real(*args)
        with mock.patch.object(resolve_bridge, "_panel_restore_current", side_effect=restore):
            result = self.run_op("target", folder_path="S", episode_path="S", create_paths=["S/C1", "S/C2", "S/C3"], keep_current=True)
        self.assertEqual((result["state"], result["ids_changed"]), ("unavailable", False))
        self.assertEqual(sorted(result["bins"]), ["S/C1", "S/C2", "S/C3"])
        self.assertEqual(len(calls), 2)  # 실패 길에서도 한 번 더 되돌려 본다
        self.assertIs(self.pool.current, self.bin("S", "C3"))

    def test_keep_current_restore_failure_is_not_ok(self):
        self.pool.current = self.folder
        with mock.patch.object(self.pool, "SetCurrentFolder", return_value=False):
            result = self.run_op("target", folder_path="S", episode_path="S", create_paths=["S/C1", "S/C2"], keep_current=True)
        self.assertEqual(result["state"], "restore_failed")

    def test_keep_current_does_not_pick_same_name_bin(self):
        mine = FakeMediaPool.AddSubFolder(self.pool, self.pool.root, "Mine")
        self.pool.current = mine
        real = FakeMediaPool.AddSubFolder
        def add(parent, name):
            if mine in self.pool.root.children:  # 그사이 사람이 Mine 을 지우고 같은 이름으로 다시 만들었다
                self.pool.root.children.remove(mine)
                real(self.pool, self.pool.root, "Mine")
            return real(self.pool, parent, name)
        with mock.patch.object(self.pool, "AddSubFolder", side_effect=add):
            result = self.run_op("target", folder_path="S", episode_path="S", create_paths=["S/C1", "S/C2"], keep_current=True)
        self.assertEqual(result["state"], "restore_failed")

    def test_expect_project_mismatch_writes_nothing(self):
        with mock.patch.object(resolve_bridge, "_settle_recovery_record", side_effect=AssertionError("쓰기")), \
                mock.patch.object(self.pool, "AddSubFolder", side_effect=AssertionError("쓰기")):
            for operation in ("target", "stage", "unstage"):
                result = self.run_op(operation, expect_project="다른 프로젝트", bin_id=self.folder.unique_id,
                                     folder_path="E1", episode_path="E1", create_paths=["E1/C10"])
                self.assertEqual((result["state"], result["resolve_project_id"]), ("project_changed", self.project.unique_id), operation)
        self.assertEqual(self.pool.import_calls, [])
        self.assertEqual(self.run_op("target", expect_project=self.project.unique_id)["state"], "ok")

    def test_episode_target_skips_reconcile_but_recovery_gate_still_halts(self):
        with mock.patch.object(resolve_bridge, "_reconcile_folder_tree", side_effect=AssertionError("패널 정렬 금지")) as reconcile:
            result = self.episode_op()
        reconcile.assert_not_called()
        self.assertEqual((result["state"], result["order_error"], sorted(result["bins"])), ("ok", "", ["E1/C10", "E1/C20", "E1/C30"]))
        stop = resolve_bridge.ResolveBridgeError("복구 먼저", code="rebuild_recovery_pending")
        with mock.patch.object(resolve_bridge, "_settle_recovery_record", side_effect=stop), \
                mock.patch.object(self.pool, "AddSubFolder", wraps=self.pool.AddSubFolder) as add:
            halted = self.run_op("target", folder_path="E2", episode_path="E2", create_paths=["E2/C10"])
        add.assert_not_called()
        self.assertEqual(halted["code"], "rebuild_recovery_pending")
        self.assertIsNone(self.bin("E2", "C10"))

    def test_episode_target_stops_after_project_changes_during_creation(self):
        other_pool = FakeMediaPool()
        other_project = FakeProject(other_pool)
        other_project.unique_id = "resolve-project-2"
        real = self.pool.AddSubFolder
        def add(parent, name):
            folder = real(parent, name)
            if name == "C10":
                self.manager.project = other_project
            return folder
        with mock.patch.object(self.pool, "AddSubFolder", side_effect=add) as create:
            result = self.episode_op()
        self.assertEqual((result["state"], result["code"]), ("unavailable", "project_changed"))
        self.assertEqual([call.args[1] for call in create.call_args_list], ["E1", "C10"])
        self.assertIsNotNone(self.bin("E1", "C10"))
        self.assertIsNone(self.bin("E1", "C20"))
        self.assertEqual((other_pool.root.children, self.manager.saved), ([], 0))

    def test_episode_target_keeps_unsettled_prior_recovery_record_and_writes_no_bins(self):
        folder = Path(self.payload["manifest_root"]) / ".mvhub" / "resolve-recovery"
        identity = resolve_bridge._path_identity(("MV Hub", "Film"))
        path = resolve_bridge._recovery_record_path(folder, self.project.unique_id, identity)
        record = {"schema": resolve_bridge._RECOVERY_SCHEMA, "project_id": self.project.unique_id,
                  "managed_identity": list(identity), "parent_uid": self.bin("S").unique_id,
                  "staging": "__MVHUB_SORT_prior", "backup": str(Path(self.tmp.name) / "prior.drp"),
                  "prefix": [], "tail_order": [], "desired": [], "parent_clips": {}, "tails": {}, "root_children": []}
        resolve_bridge._write_recovery_record(path, record)
        with mock.patch.object(self.pool, "AddSubFolder", wraps=self.pool.AddSubFolder) as add:
            result = self.episode_op()
        self.assertEqual((result["state"], result["code"]), ("rebuild_recovery_pending", "rebuild_recovery_pending"))
        add.assert_not_called()
        self.assertEqual(json.loads(path.read_text(encoding="utf-8")), record)
        self.assertEqual(self.manager.saved, 0)

    def test_episode_cut_name_race_reports_failure_without_deleting_copy(self):
        adding, made = self.duplicate_add("C20")
        with adding as add, mock.patch.object(self.pool, "DeleteFolders", wraps=self.pool.DeleteFolders) as delete:
            result = self.episode_op()
            self.assertEqual((result["state"], result["bin_create_failed"]), ("ok", ["E1/C20"]))
            self.assertNotIn("E1/C20", result["bins"])
            self.assertNotIn(made["copy"].unique_id, result["bins"].values())
            self.assertEqual(self.bin("E1").children.count(made["copy"]), 1)
            add.reset_mock()
            again = self.episode_op()
            add.assert_not_called()
            self.assertEqual((again["bin_create_failed"], again["bins"]["E1/C20"]), ([], made["winner"].unique_id))
            self.assertEqual(self.bin("E1").children.count(made["copy"]), 1)
            delete.assert_not_called()

    def test_single_target_name_race_is_not_ok_and_keeps_current_copy(self):
        adding, made = self.duplicate_add("C99")
        with adding as add, mock.patch.object(self.pool, "DeleteFolders", wraps=self.pool.DeleteFolders) as delete:
            result = self.run_op("target", folder_path="S/C99")
            self.assertNotEqual(result["state"], "ok")
            self.assertNotEqual(result.get("bin_id"), made["copy"].unique_id)
            self.assertIs(self.pool.current, made["copy"])
            add.reset_mock()
            again = self.run_op("target", folder_path="S/C99")
            add.assert_not_called()
            self.assertEqual((again["state"], again["bin_id"]), ("ok", made["winner"].unique_id))
            self.assertEqual(self.bin("S").children.count(made["copy"]), 1)
            delete.assert_not_called()

    def test_managed_root_name_race_stops_without_deleting_copy(self):
        adding, made = self.duplicate_add("OtherFilm")
        with adding as add, mock.patch.object(self.pool, "DeleteFolders", wraps=self.pool.DeleteFolders) as delete:
            result = self.run_op("target", project_name="OtherFilm", folder_path="E1", episode_path="E1", create_paths=["E1/C10"])
            self.assertEqual((result["state"], result["ids_changed"]), ("unavailable", True))
            self.assertNotEqual(result.get("bin_id"), made["copy"].unique_id)
            self.assertEqual(made["winner"].children, [])
            self.assertIs(self.pool.current, made["copy"])
            self.assertEqual(add.call_count, 1)
            add.reset_mock()
            again = self.run_op("target", project_name="OtherFilm", folder_path="", episode_path="", create_paths=[""])
            add.assert_not_called()
            self.assertEqual((again["state"], again["bin_id"]), ("ok", made["winner"].unique_id))
            managed = resolve_bridge._folder_at_path(self.pool.root, ("MV Hub",))
            self.assertEqual(managed.children.count(made["copy"]), 1)
            delete.assert_not_called()

    def test_cut_name_race_with_keep_current_restores_original_id(self):
        standing, standing_id = self.folder, self.folder.unique_id
        adding, made = self.duplicate_add("C20")
        selected = []
        real = self.pool.SetCurrentFolder
        def select(folder):
            selected.append((self.pool.current, folder))
            return real(folder)
        with adding as add, mock.patch.object(self.pool, "DeleteFolders", wraps=self.pool.DeleteFolders) as delete, \
                mock.patch.object(self.pool, "SetCurrentFolder", side_effect=select):
            result = self.run_op("target", folder_path="E1", episode_path="E1", create_paths=["E1/C20"], keep_current=True)
            self.assertEqual((result["state"], result["bin_id"], result["bin_create_failed"], result["bins"]),
                             ("ok", standing_id, ["E1/C20"], {}))
            self.assertEqual(selected, [(made["copy"], standing)])
            self.assertIs(self.pool.current, standing)
            self.assertEqual(self.pool.current.unique_id, standing_id)
            self.assertEqual(self.bin("E1").children.count(made["copy"]), 1)
            add.reset_mock()
            again = self.run_op("target", folder_path="E1", episode_path="E1", create_paths=["E1/C20"], keep_current=True)
            add.assert_not_called()
            self.assertEqual((again["bin_id"], again["bin_create_failed"], again["bins"]["E1/C20"]),
                             (standing_id, [], made["winner"].unique_id))
            self.assertIs(self.pool.current, standing)
            self.assertEqual(self.bin("E1").children.count(made["copy"]), 1)
            delete.assert_not_called()

    def test_managed_root_name_race_with_keep_current_restores_original_id(self):
        standing, standing_id = self.folder, self.folder.unique_id
        adding, made = self.duplicate_add("OtherFilm")
        selected = []
        real = self.pool.SetCurrentFolder
        def select(folder):
            selected.append((self.pool.current, folder))
            return real(folder)
        with adding as add, mock.patch.object(self.pool, "DeleteFolders", wraps=self.pool.DeleteFolders) as delete, \
                mock.patch.object(self.pool, "SetCurrentFolder", side_effect=select):
            result = self.run_op("target", project_name="OtherFilm", folder_path="E1", episode_path="E1", create_paths=["E1/C10"], keep_current=True)
            self.assertEqual((result["state"], result["ids_changed"]), ("unavailable", True))
            self.assertNotEqual(result.get("bin_id"), made["copy"].unique_id)
            self.assertEqual(selected, [(made["copy"], standing)])
            self.assertIs(self.pool.current, standing)
            self.assertEqual(self.pool.current.unique_id, standing_id)
            self.assertEqual(made["winner"].children, [])
            add.reset_mock()
            again = self.run_op("target", project_name="OtherFilm", folder_path="", episode_path="", create_paths=[""], keep_current=True)
            add.assert_not_called()
            self.assertEqual((again["state"], again["bin_id"], again["bins"][""]), ("ok", standing_id, made["winner"].unique_id))
            self.assertIs(self.pool.current, standing)
            managed = resolve_bridge._folder_at_path(self.pool.root, ("MV Hub",))
            self.assertEqual(managed.children.count(made["copy"]), 1)
            delete.assert_not_called()

    def test_duplicate_cleanup_requires_both_lists(self):
        for method in ("GetClipList", "GetSubFolderList"):
            parent = FakeFolder("parent")
            created = FakeFolder("item copy")
            setattr(created, method, lambda: None)
            def add(parent, name):
                parent.children.extend([FakeFolder(name), created])
                return created
            with mock.patch.object(self.pool, "AddSubFolder", add), mock.patch.object(self.pool, "DeleteFolders") as delete:
                with self.assertRaises(resolve_bridge._Unknown):
                    resolve_bridge._subfolder(parent, "item", self.pool)
                delete.assert_not_called()

    def test_non_panel_destination_still_cleans_duplicate_by_default(self):
        adding, made = self.duplicate_add("C99")
        with adding, mock.patch.object(self.pool, "DeleteFolders", wraps=self.pool.DeleteFolders) as delete:
            folder = resolve_bridge._destination_folder(self.pool, self.pool.root, ["MV Hub", "Film", "S", "C99"])
        self.assertIs(folder, made["winner"])
        delete.assert_called_once_with([made["copy"]])
        self.assertNotIn(made["copy"], self.bin("S").children)

    def test_follow_stage_uses_bin_id_not_name(self):
        self.folder.name = "사람이 바꾼 이름"
        same_name = FakeMediaPool.AddSubFolder(self.pool, self.bin("S"), "C1")  # 이름 경로로는 이 빈이 잡힌다
        result = self.run_op("stage", bin_id=self.folder.unique_id)
        self.assertEqual((result["items"][0]["state"], result["bin_id"]), ("staged", self.folder.unique_id))
        self.assertEqual((len(self.folder.clips), same_name.clips), (1, []))
        self.pool.current = same_name
        gone = self.run_op("stage", bin_id="folder-없음")  # 그 ID 가 없으면 경로로 대신하지 않는다
        self.assertEqual((gone["deferred"], gone["bin_id"], same_name.clips), (1, "", []))

    def test_unstage_never_deletes_the_bin_even_if_asked(self):
        # 옛 delete_empty 입구는 없앴다(11-12) — 빈 지우기는 settle 만, unstage 는 항목 정리만
        self.staged()
        self.pool.current = self.pool.root
        with mock.patch.object(self.pool, "DeleteFolders", side_effect=AssertionError("지우면 안 됨")):
            result = self.run_op("unstage", items=[], bin_id=self.folder.unique_id, delete_empty=True)
        self.assertEqual((result["removed"], "bin_deleted" in result), (1, False))
        self.assertIsNotNone(self.bin("S", "C1"))

    # ── 앞 에피소드 컷 빈 한 번에 정리(settle, 11-12) ──
    def settle_bins(self, *names):
        """S 에피소드 컷 빈들 — target 으로 만들고 내 클립 하나씩 띄운 뒤 다빈치는 루트로."""
        folders = {}
        for name in names:
            self.assertEqual(self.run_op("target", folder_path=f"S/{name}")["state"], "ok")
            folders[name] = self.pool.current
            self.assertEqual(self.run_op("stage", folder_path=f"S/{name}")["items"][0]["state"], "staged")
        self.pool.current = self.pool.root
        return folders

    def settle(self, folders, **kwargs):
        return self.run_op("settle", folder_path="S", bins=[{"folder_path": f"S/{name}", "bin_id": folder.unique_id}
                                                             for name, folder in folders.items()], **kwargs)

    def test_settle_clears_unused_and_empty_bins_at_once(self):
        folders = self.settle_bins("A", "U", "P", "N", "R")
        folders["U"].clips[-1].usage = "1"  # 타임라인에 쓴 것
        person = FakeClip(str(self.path))
        folders["P"].clips.append(person)  # 사람이 넣은 항목
        folders["N"].clips[-1].usage = "1"
        self.pool.current = folders["N"]  # 다빈치가 들어가 있는 빈 — 쓴 것이 있어도 used 를 돌려주지 않는다
        folders["R"].name = "사람이 바꾼 이름"
        deletes = []
        real_folders, real_clips = FakeMediaPool.DeleteFolders, FakeMediaPool.DeleteClips
        def delete_folders(batch):
            deletes.append(list(batch))
            parent = self.pool._parent_of(batch[0])
            done = real_folders(self.pool, batch)
            self.pool.current = parent  # 실제 리졸브처럼 지금 빈이 지운 빈의 부모로 옮겨 간다(11-12 실측)
            return done
        def delete_clips(batch):
            done = real_clips(self.pool, batch)
            for clip in batch:
                clip.unique_id = ""  # 실제 리졸브처럼 지운 클립은 ID 를 못 읽는다(11-12 실측)
            return done
        with mock.patch.object(self.pool, "DeleteFolders", side_effect=delete_folders), \
                mock.patch.object(self.pool, "DeleteClips", side_effect=delete_clips):
            result = self.settle({**folders, "X": FakeFolder("없음")})
        self.assertIs(self.pool.current, folders["N"])  # 사람이 보던 빈으로 되돌림
        bins = result["bins"]
        self.assertEqual(bins["S/A"], {"state": "ok", "removed": 1, "bin_deleted": True, "used": []})
        self.assertEqual(bins["S/U"], {"state": "ok", "removed": 0, "bin_deleted": False, "used": ["g"]})
        self.assertEqual(bins["S/P"], {"state": "ok", "removed": 1, "bin_deleted": False, "used": []})
        self.assertEqual((bins["S/N"], bins["S/R"], bins["S/X"]), ({"state": "current"}, {"state": "renamed"}, {"state": "not_seen"}))
        self.assertEqual((result["state"], result["removed"], deletes), ("ok", 2, [[folders["A"]]]))  # 빈 지우기는 한 번에
        self.assertIsNone(self.bin("S", "A"))
        self.assertEqual((len(folders["U"].clips), folders["P"].clips, len(folders["N"].clips), len(folders["R"].clips)), (1, [person], 1, 1))
        self.assertIsNotNone(self.bin("S"))  # 에피소드 빈은 남긴다
        self.assertEqual(self.manager.saved, 0)

    def test_settle_reports_when_current_bin_cannot_be_restored(self):
        folders = self.settle_bins("A")
        real = FakeMediaPool.DeleteFolders
        def delete_folders(batch):
            done = real(self.pool, batch)
            self.pool.current = self.pool.root  # 지금 빈이 옮겨 갔는데
            return done
        with mock.patch.object(self.pool, "DeleteFolders", side_effect=delete_folders), \
                mock.patch.object(self.pool, "SetCurrentFolder", return_value=False):  # 되돌리기가 안 된다
            self.pool.current = self.bin("S")
            result = self.settle(folders)
        self.assertEqual((result["state"], result["bins"]["S/A"]["bin_deleted"], result["removed"]), ("restore_failed", True, 1))

    def test_settle_restores_whatever_delete_folders_and_tree_walk_do(self):
        episode = self.bin("S")
        def moving_delete(returned=None, after=None):
            real = FakeMediaPool.DeleteFolders
            def delete_folders(batch):
                done = real(self.pool, batch)
                self.pool.current = self.pool.root  # 지금 빈이 옮겨 갔다
                if after:
                    after()
                return done if returned is None else returned
            return mock.patch.object(self.pool, "DeleteFolders", side_effect=delete_folders)
        # DeleteFolders 가 False 를 돌려줘도 되돌린다
        folders = self.settle_bins("A")
        self.pool.current = episode
        with moving_delete(returned=False):
            self.assertEqual(self.settle(folders)["bins"]["S/A"]["bin_deleted"], True)
        self.assertIs(self.pool.current, episode)
        # 지운 뒤 트리 훑기가 실패해도 되돌리기는 먼저 했다 — 못 훑으면 지웠다고 하지 않는다
        folders = self.settle_bins("B")
        self.pool.current = episode
        real_walk = resolve_bridge._panel_walk
        def walk(folder, parts=()):
            if folder is self.pool.root and not parts and self.bin("S", "B") is None:
                raise resolve_bridge._Unknown("트리 읽기 실패")  # 지운 뒤 미디어 풀 전체 훑기가 실패
            return real_walk(folder, parts)
        with moving_delete(), mock.patch.object(resolve_bridge, "_panel_walk", side_effect=walk):
            walked = self.settle(folders)
        self.assertIs(self.pool.current, episode)
        self.assertEqual((walked["state"], walked["bins"]["S/B"]["bin_deleted"]), ("ok", False))
        # 빈을 지운 뒤 되돌리기 전에 프로젝트가 바뀌면 다른 프로젝트의 빈을 고르지 않고 멈춘다
        folders = self.settle_bins("C")
        self.pool.current = episode
        other = FakeProject(self.pool)
        other.unique_id = "resolve-project-2"
        def switch():
            self.manager.project = other
        with moving_delete(after=switch), mock.patch.object(self.pool, "SetCurrentFolder", side_effect=AssertionError("고르면 안 됨")):
            stopped = self.settle(folders)
        self.assertEqual(stopped["code"], "project_changed")

    def test_settle_rechecks_name_and_emptiness_right_before_deleting(self):
        folders = self.settle_bins("A", "B")
        real_owned = resolve_bridge._panel_owned
        def owned(clip, payload):
            if clip in folders["B"].clips:
                folders["A"].name = "사람이 바꾼 이름"  # B 를 판정하는 사이 A 의 이름이 바뀌었다
            return real_owned(clip, payload)
        with mock.patch.object(resolve_bridge, "_panel_owned", side_effect=owned):
            result = self.settle(folders)
        self.assertEqual((result["bins"]["S/A"], result["bins"]["S/B"]["bin_deleted"]), ({"state": "renamed"}, True))
        self.assertEqual(len(folders["A"].clips), 1)  # 이름이 바뀐 빈은 클립도 안 지운다
        # 클립을 지운 뒤 그 빈의 마지막 확인 전에 사람이 클립을 넣으면 그 빈은 지우지 않는다
        folders = self.settle_bins("C")
        clip, person = folders["C"].clips[-1], FakeClip(str(self.path))
        reads = iter([[clip], [], [], [person]])  # 판정 · 지운 뒤 셈 · 남은 것 · 빈 지우기 바로 전 확인
        with mock.patch.object(folders["C"], "GetClipList", side_effect=lambda: next(reads)), \
                mock.patch.object(self.pool, "DeleteFolders", side_effect=AssertionError("지우면 안 됨")):
            late = self.settle(folders)
        self.assertEqual((late["bins"]["S/C"]["removed"], late["bins"]["S/C"]["bin_deleted"]), (1, False))
        self.assertIsNotNone(self.bin("S", "C"))

    def test_settle_never_deletes_a_bin_that_was_current_during_the_stage(self):
        episode = self.bin("S")
        def moving_delete(first_to=None):
            real = FakeMediaPool.DeleteFolders
            calls = []
            def delete_folders(batch):
                calls.append(batch[0].name)
                done = real(self.pool, batch)
                # 실제 리졸브처럼 지금 빈이 부모로 — 첫 번째에는 그 직후 사람이 다른 빈(first_to)을 열었다
                self.pool.current = first_to if first_to is not None and len(calls) == 1 else episode
                return done
            return calls, mock.patch.object(self.pool, "DeleteFolders", side_effect=delete_folders)
        # 빈 지우기 단계 시작 때 사람이 뒤 순서 빈 X 에 있다 — 앞 빈을 지우며 지금 빈이 부모로 옮겨도 X 는 남고 되돌리기 ok
        folders = self.settle_bins("A", "X")
        real_many = resolve_bridge._panel_delete_many
        def delete_many(pool, folder, clips, guard):
            done = real_many(pool, folder, clips, guard)
            if folder is folders["X"]:
                self.pool.current = folders["X"]  # 클립을 지우는 사이 사람이 X 를 열었다
            return done
        calls, deleting = moving_delete()
        with deleting, mock.patch.object(resolve_bridge, "_panel_delete_many", side_effect=delete_many):
            result = self.settle(folders)
        self.assertEqual((calls, result["state"], result["bins"]["S/X"]["bin_deleted"]), (["A"], "ok", False))
        self.assertIs(self.pool.current, folders["X"])
        # 단계 중 첫 빈을 지운 뒤 사람이 뒤 순서 빈 Y 를 열었다 — 다음 빈을 지우며 다시 부모로 끌려 나가도 Y 는 남는다
        folders = self.settle_bins("B", "D", "Y")
        self.pool.current = episode
        calls, deleting = moving_delete(first_to=folders["Y"])
        with deleting:
            result = self.settle(folders)
        self.assertEqual((calls, result["bins"]["S/Y"]["bin_deleted"]), (["B", "D"], False))
        self.assertIsNotNone(self.bin("S", "Y"))

    def test_settle_bin_moved_outside_mv_hub_is_not_counted_deleted(self):
        folders = self.settle_bins("A")
        outside = FakeMediaPool.AddSubFolder(self.pool, self.pool.root, "사람 빈")
        def move_out(batch):
            parent = self.pool._parent_of(batch[0])
            parent.children.remove(batch[0])
            outside.children.append(batch[0])  # 지우기는 실패했고 그사이 사람이 MV Hub 밖으로 옮겼다
            return False
        with mock.patch.object(self.pool, "DeleteFolders", side_effect=move_out):
            result = self.settle(folders)
        self.assertIs(result["bins"]["S/A"]["bin_deleted"], False)

    def test_settle_rechecks_usage_before_each_batch(self):
        folders = self.settle_bins("A")
        clip = folders["A"].clips[-1]
        reads = {"n": 0}
        original = FakeClip.GetClipProperty
        def usage(target, key=None):
            if key == "Usage" and target is clip:
                reads["n"] += 1
                if reads["n"] > 1:  # 고른 뒤, 그 묶음을 지우기 전에 사람이 타임라인에 넣었다
                    return "1"
            return original(target, key)
        with mock.patch.object(FakeClip, "GetClipProperty", usage):
            result = self.settle(folders)
        self.assertEqual(result["bins"]["S/A"], {"state": "ok", "removed": 0, "bin_deleted": False, "used": ["g"]})  # 남고 그 뒤 NAS 로
        self.assertIn(clip, folders["A"].clips)

    def test_settle_stops_when_project_changes_mid_way(self):
        folders = self.settle_bins("A", "B", "C")
        real = resolve_bridge._panel_delete_many
        calls = []
        def delete_many(pool, folder, clips, guard):
            calls.append(folder)
            if len(calls) == 2:
                other = FakeProject(self.pool)
                other.unique_id = "resolve-project-2"
                self.manager.project = other  # 둘째 빈을 지우는 사이 사람이 프로젝트를 바꿨다
            return real(pool, folder, clips, guard)
        with mock.patch.object(resolve_bridge, "_panel_delete_many", side_effect=delete_many):
            result = self.settle(folders)
        self.assertEqual(result["code"], "project_changed")
        self.assertEqual((len(folders["A"].clips), len(folders["B"].clips), len(folders["C"].clips)), (0, 1, 1))  # 셋째는 손대지 않음
        self.assertIsNotNone(self.bin("S", "A"))  # 빈 지우기 전에 멈췄다

    def test_settle_read_failures(self):
        folders = self.settle_bins("A", "B")
        with mock.patch.object(self.pool, "GetCurrentFolder", return_value=None):
            self.assertEqual(self.settle(folders)["state"], "unavailable")  # 지금 빈을 모르면 지우기 0
        self.assertEqual((len(folders["A"].clips), len(folders["B"].clips)), (1, 1))
        with mock.patch.object(folders["A"], "GetClipList", return_value=None):
            result = self.settle(folders)
        self.assertEqual(result["bins"]["S/A"], {"state": "unreadable"})  # 그 빈만 손대지 않고 나머지는 계속
        self.assertEqual((result["bins"]["S/B"]["removed"], result["bins"]["S/B"]["bin_deleted"]), (1, True))
        self.assertEqual(len(folders["A"].clips), 1)
        reads = iter([[folders["A"].clips[-1]], None])  # 판정은 읽히고 지운 뒤 되읽기가 실패
        with mock.patch.object(folders["A"], "GetClipList", side_effect=lambda: next(reads)), \
                mock.patch.object(self.pool, "DeleteFolders", side_effect=AssertionError("지우면 안 됨")):
            failed = self.settle({"A": folders["A"]})
        self.assertEqual(failed["bins"]["S/A"]["state"], "unverified")

    def test_unstage_only_unused_owned_and_not_capped(self):
        clip = self.staged()
        duplicate = FakeClip(clip.path)
        duplicate.third_party_metadata = dict(clip.third_party_metadata)
        person = FakeClip(clip.path)
        self.folder.clips.extend([duplicate, person])
        self.run_op("stage", items=[], capped=True)
        self.assertIn(clip, self.folder.clips)
        self.run_op("unstage", items=[], bin_id=self.folder.unique_id)
        self.assertEqual(self.folder.clips, [duplicate, person])
        self.assertEqual(self.manager.saved, 0)

    def test_unstage_sweep_matches_single_calls_and_walks_root_once(self):
        hub = self.pool.root.children[0]
        twin = self.pool.AddSubFolder(self.pool.root, resolve_bridge.MEDIA_POOL_ROOT)
        outside = self.pool.AddSubFolder(self.pool.root, "Human")
        folders = [self.folder, hub, twin, outside]
        changing_ids = set()
        for folder in folders:
            for kind in ("unused", "unknown", "used", "changing", "duplicate", "missing", "nas", "foreign", "other_hub"):
                clip = FakeClip(str(self.path))
                resolve_bridge._panel_stamp(clip, kind, "q" if kind == "foreign" else "p", lambda: None,
                                            hub_key="other" if kind == "other_hub" else "hub")
                if kind == "unknown": clip.usage = ""
                if kind == "used": clip.usage = "1"
                if kind == "changing": changing_ids.add(clip.unique_id)
                if kind == "duplicate": clip.unique_id += "-copy"
                if kind == "missing": clip.path = str(self.media / "missing.png")
                if kind == "nas":
                    nas = Path(self.tmp.name) / "nas.png"
                    nas.write_bytes(b"image")
                    clip.path = str(nas)
                folder.clips.append(clip)
        rows = [{"bin_id": folder.unique_id, "folder_path": f"S/C{n}"} for n, folder in enumerate(folders)]
        rows.append({"bin_id": "missing-bin", "folder_path": "S/missing"})
        original = copy.deepcopy(self.pool)
        read_property = FakeClip.GetClipProperty
        def snapshot(folder):
            return (folder.unique_id, [clip.unique_id for clip in folder.clips], [snapshot(child) for child in folder.children])
        outcomes = []
        for batch in (False, True):
            self.pool = copy.deepcopy(original)
            self.project.media_pool = self.pool
            reads = {}
            def usage(clip, key=None):
                if key == "Usage" and clip.unique_id in changing_ids:
                    reads[clip.unique_id] = reads.get(clip.unique_id, 0) + 1
                    return "0" if reads[clip.unique_id] == 1 else "1"
                return read_property(clip, key)
            walk = resolve_bridge._panel_walk
            roots = []
            def counted(folder, *args):
                if folder is self.pool.root: roots.append(folder)
                yield from walk(folder, *args)
            with mock.patch.object(FakeClip, "GetClipProperty", usage), \
                    mock.patch.object(resolve_bridge, "_panel_walk", side_effect=counted), \
                    mock.patch.object(self.pool, "DeleteFolders", side_effect=AssertionError("no bin deletion")), \
                    mock.patch.object(self.pool, "SetCurrentFolder", side_effect=AssertionError("no navigation")):
                if batch:
                    result = self.run_op("unstage", bins=rows, items=[])
                    self.assertEqual(len(roots), 1)
                    results = result["bin_results"]
                    self.assertEqual(result["removed"], 3)
                else:
                    results = [self.run_op("unstage", **row, items=[]) for row in rows]
            self.assertEqual([row["state"] for row in results], ["ok", "ok", "ok", "not_seen", "not_seen"])
            outcomes.append((snapshot(self.pool.root), self.pool.current.unique_id,
                             [row.get("removed", 0) for row in results]))
        self.assertEqual(outcomes[0], outcomes[1])
        self.assertEqual(self.manager.saved, 0)

    def test_unstage_sweep_duplicate_id_uses_first_folder(self):
        clip = self.staged()
        twin = self.pool.AddSubFolder(self.pool.root.children[0], "duplicate-id")
        twin.unique_id = self.folder.unique_id
        twin.clips.append(FakeClip(str(self.path)))
        result = self.run_op("unstage", bins=[{"bin_id": twin.unique_id, "folder_path": "S/C1"}])
        self.assertEqual(result["removed"], 1)
        self.assertNotIn(clip, self.folder.clips)
        self.assertEqual(len(twin.clips), 1)

    def test_unstage_sweep_isolates_each_read_or_resolve_error(self):
        folders = [self.folder, self.pool.AddSubFolder(self.pool.root.children[0], "second"),
                   self.pool.AddSubFolder(self.pool.root.children[0], "third")]
        rows = [{"bin_id": folder.unique_id, "folder_path": f"S/C{n}", "same_file_ids": [str(n)]}
                for n, folder in enumerate(folders)]
        for error in (resolve_bridge._Unknown("unreadable"), RuntimeError("read failed"),
                      resolve_bridge.ResolveBridgeError("failed", code="resolve_error")):
            with self.subTest(error=type(error).__name__):
                error.leftover = {"import_records": [{"item_id": "pending"}]}
                with mock.patch.object(resolve_bridge, "_panel_stage", side_effect=[
                    {"state": "ok", "removed": 2, "import_records": [{"item_id": "first"}]}, error,
                    {"state": "ok", "removed": 1, "import_records": []}]) as stage:
                    result = self.run_op("unstage", bins=rows)
                self.assertEqual((result["state"], result["removed"]), ("ok", 3))
                self.assertEqual([row["state"] for row in result["bin_results"]], ["ok", "unavailable", "ok"])
                self.assertEqual([record["item_id"] for row in result["bin_results"] for record in row["import_records"]], ["first", "pending"])
                for n, call in enumerate(stage.call_args_list):
                    self.assertEqual((call.args[2]["folder_path"], call.args[2]["same_file_ids"], call.args[2]["items"]),
                                     (rows[n]["folder_path"], [str(n)], []))

    def test_unstage_sweep_stop_codes_preserve_completed_and_pending_records(self):
        rows = [{"bin_id": self.folder.unique_id, "folder_path": f"S/C{n}"} for n in range(3)]
        for code in resolve_bridge._PANEL_STOP_CODES:
            with self.subTest(code=code):
                error = resolve_bridge.ResolveBridgeError("stop", code=code)
                error.leftover = {"import_records": [{"item_id": "pending"}]}
                with mock.patch.object(resolve_bridge, "_panel_stage", side_effect=[
                    {"state": "ok", "removed": 2, "import_records": [{"item_id": "first"}]}, error]) as stage:
                    result = self.run_op("unstage", bins=rows)
                self.assertEqual((result["code"], result["removed"], stage.call_count), (code, 2, 2))
                self.assertNotEqual(result["state"], "ok")
                self.assertEqual(result["bin_results"][0]["import_records"], [{"item_id": "first"}])
                self.assertEqual(result["import_records"], [{"item_id": "pending"}])

    def test_unstage_sweep_second_bin_unreadable_still_cleans_third(self):
        folders = [self.folder, self.pool.AddSubFolder(self.pool.root.children[0], "second"),
                   self.pool.AddSubFolder(self.pool.root.children[0], "third")]
        for folder in folders:
            clip = FakeClip(str(self.path))
            resolve_bridge._panel_stamp(clip, "g", "p", lambda: None, hub_key="hub")
            folder.clips.append(clip)
        with mock.patch.object(folders[1], "GetClipList", return_value=None):
            result = self.run_op("unstage", bins=[{"bin_id": folder.unique_id, "folder_path": f"S/C{n}"}
                                                for n, folder in enumerate(folders)])
        self.assertEqual((result["state"], result["removed"]), ("ok", 2))
        self.assertEqual([len(folder.clips) for folder in folders], [0, 1, 0])
        self.assertEqual([row["state"] for row in result["bin_results"]], ["ok", "unavailable", "ok"])
        self.assertEqual([row["removed"] for row in result["bin_results"]], [1, 0, 1])

    def test_unstage_sweep_project_switch_before_second_bin_stops(self):
        self.staged()
        rows = [{"bin_id": self.folder.unique_id, "folder_path": "S/C1"}] * 3
        stage = resolve_bridge._panel_stage
        def switch(*args):
            result = stage(*args)
            self.manager.project = None
            return result
        with mock.patch.object(resolve_bridge, "_panel_stage", side_effect=switch) as call:
            result = self.run_op("unstage", bins=rows)
        self.assertEqual((result["code"], result["removed"], call.call_count), ("project_changed", 1, 1))
        self.assertEqual(len(result["bin_results"]), 1)

    def test_unstage_sweep_unreadable_tree_or_recovery_pending_never_writes(self):
        self.staged()
        rows = [{"bin_id": self.folder.unique_id, "folder_path": "S/C1"}]
        with mock.patch.object(self.pool.root, "GetSubFolderList", return_value=None), \
                mock.patch.object(self.pool, "DeleteClips") as delete:
            self.assertEqual(self.run_op("unstage", bins=rows)["state"], "unavailable")
            delete.assert_not_called()
        with mock.patch.object(resolve_bridge, "_settle_recovery_record", side_effect=resolve_bridge.ResolveBridgeError(
                "pending", code="rebuild_recovery_pending")), mock.patch.object(resolve_bridge, "_panel_unstage_bins") as sweep:
            self.assertEqual(self.run_op("unstage", bins=rows)["state"], "rebuild_recovery_pending")
            sweep.assert_not_called()

    def test_project_absence_codes_only_describe_explicit_absence(self):
        with mock.patch.object(self.resolve, "GetProjectManager", return_value=None):
            result = self.run_op("current-bin")
            self.assertEqual((result["state"], result["code"]), ("unavailable", "no_project_manager"))
            self.assertNotIn("resolve_project_id", result)
        with mock.patch.object(self.manager, "GetCurrentProject", return_value=None):
            result = self.run_op("current-bin")
            self.assertEqual((result["state"], result["code"]), ("unavailable", "no_open_project"))
            self.assertNotIn("resolve_project_id", result)
        for target, method, value in ((self.resolve, "GetProjectManager", RuntimeError("API failed")),
                                       (self.manager, "GetCurrentProject", AttributeError("API failed")),
                                       (self.project, "GetUniqueId", ""), (self.pool, "GetCurrentFolder", None)):
            with self.subTest(method=method), mock.patch.object(target, method, **(
                    {"side_effect": value} if isinstance(value, Exception) else {"return_value": value})):
                result = self.run_op("current-bin")
                self.assertEqual(result["state"], "unavailable")
                self.assertNotIn("code", result)
        for code in ("api_unavailable", "not_running", "resolve_error"):
            with mock.patch.object(resolve_bridge, "_connect_resolve", side_effect=resolve_bridge.ResolveBridgeError("failed", code=code)):
                result = resolve_bridge.panel_operation({**self.payload, "operation": "current-bin"})
            self.assertEqual(result["code"], code)

    def test_usage_unknown_used_or_changed_preserved(self):
        for usage in ("", "bad", "1.0", "-1", None, True, "2"):
            with self.subTest(usage=usage):
                self.folder.clips.clear()
                clip = self.staged(usage)
                self.run_op("stage", items=[])
                self.assertIn(clip, self.folder.clips)
        clip.usage = "0"
        original = clip.GetClipProperty
        reads = 0
        def changing(key=None):
            nonlocal reads
            if key == "Usage":
                reads += 1
                return "0" if reads == 1 else "1"
            return original(key)
        clip.GetClipProperty = changing
        self.run_op("stage", items=[])
        self.assertIn(clip, self.folder.clips)

    def test_missing_file_other_owner_and_nas_preserved(self):
        clip = self.staged()
        self.path.unlink()
        self.run_op("stage", items=[])
        self.assertIn(clip, self.folder.clips)
        self.path.write_bytes(b"image")
        mark = resolve_bridge._panel_raw_mark(clip)
        mark["staged_by"] = "elsewhere"
        clip.third_party_metadata[resolve_bridge.MVHUB_METADATA_KEY] = json.dumps(mark)
        self.assertEqual(self.run_op("stage")["items"][0]["state"], "staged")
        self.assertEqual(len(self.folder.clips), 2)
        self.run_op("stage", items=[])
        self.assertEqual(self.folder.clips, [clip])

    def test_same_file_and_existing_import_return_never_mutate(self):
        existing = FakeClip(str(self.media / "other.png"))
        self.folder.clips.append(existing)
        self.pool.ImportMedia = mock.Mock(return_value=[existing])
        with mock.patch.object(existing, "SetClipProperty") as name, mock.patch.object(existing, "SetThirdPartyMetadata") as stamp, mock.patch.object(self.pool, "DeleteClips") as delete:
            result = self.run_op("stage")
        self.assertEqual(result["items"][0]["state"], "import_failed")
        self.assertEqual(result["import_records"], [])
        name.assert_not_called(); stamp.assert_not_called(); delete.assert_not_called()
        existing.path = str(self.path)
        self.assertEqual(self.run_op("stage")["items"][0]["state"], "same_file_exists")

    def test_failed_stamp_cleanup_and_record_resume_conflicts(self):
        with mock.patch.object(FakeClip, "SetThirdPartyMetadata", return_value=False):
            result = self.run_op("stage")
        self.assertEqual(result["items"][0]["state"], "import_failed")
        self.assertEqual(self.folder.clips, [])
        with mock.patch.object(FakeClip, "SetThirdPartyMetadata", return_value=False), mock.patch.object(self.pool, "DeleteClips", return_value=False):
            failed = self.run_op("stage")
        self.assertEqual(len(failed["import_records"]), 1)
        record = failed["import_records"][0]
        clip = self.folder.clips[0]
        for change in (dict(account="other"), dict(hub_key="other")):
            self.assertEqual(self.run_op("stage", import_records=[{**record, **change}])["items"][0]["state"], "conflict")
        clip.path = str(self.media / "different.png")
        self.assertEqual(self.run_op("stage", import_records=[record])["items"][0]["state"], "conflict")
        clip.path = str(self.path)
        self.assertEqual(self.run_op("stage", import_records=[record])["items"][0]["state"], "staged")
        self.assertEqual(len(self.folder.clips), 1)

    def test_read_operations_never_mutate_and_paginate_501(self):
        original = self.staged("1")
        for index in range(500):
            clip = FakeClip(str(self.path))
            resolve_bridge._panel_stamp(clip, str(index), "p", lambda: None, hub_key="hub")
            self.folder.clips.append(clip)
        with mock.patch.object(self.pool, "ImportMedia", side_effect=AssertionError), mock.patch.object(self.pool, "DeleteClips", side_effect=AssertionError), mock.patch.object(self.pool, "SetCurrentFolder", side_effect=AssertionError), mock.patch.object(self.pool, "AddSubFolder", side_effect=AssertionError), mock.patch.object(FakeClip, "SetThirdPartyMetadata", side_effect=AssertionError), mock.patch.object(FakeClip, "ReplaceClip", side_effect=AssertionError), mock.patch.object(FakeClip, "SetClipProperty", side_effect=AssertionError), mock.patch.object(self.manager, "SaveProject", side_effect=AssertionError):
            first = self.run_op("inventory")
            second = self.run_op("inventory", after=first["after"])
            current = self.run_op("current-bin")
        self.assertEqual(len(first["items"]), 500)
        self.assertTrue(first["more"])
        self.assertEqual(len(second["items"]), 1)
        self.assertFalse(second["more"])
        self.assertEqual(current["used"], ["g"])
        self.assertEqual(original.path, str(self.path))

    def test_adopt_replace_raw_stamp_save_and_recovery(self):
        clip = self.staged("1")
        record = self.record(clip)
        with mock.patch.object(clip, "SetThirdPartyMetadata", return_value=False):
            self.assertEqual(self.run_op("adopt", gen_id="g", records=[record])["state"], "stamp_failed")
        self.assertEqual(clip.path, record["nas_path"])
        self.manager.save_result = False
        self.assertEqual(self.run_op("adopt", gen_id="g", records=[record])["state"], "save_failed")
        self.manager.save_result = True
        with mock.patch.object(clip, "ReplaceClip", side_effect=AssertionError):
            self.assertEqual(self.run_op("adopt", gen_id="g", records=[record])["state"], "in_bin")
        self.assertNotIn("staged_by", resolve_bridge._panel_raw_mark(clip))
        self.assertNotIn("item_id", resolve_bridge._panel_raw_mark(clip))

    def test_adopt_relinked_or_other_stamp_conflict_zero_writes(self):
        clip = self.staged("1")
        record = self.record(clip)
        clip.path = str(self.media / "another.png")
        with mock.patch.object(clip, "ReplaceClip") as replace:
            self.assertEqual(self.run_op("adopt", gen_id="g", records=[record])["state"], "conflict")
        replace.assert_not_called()
        clip.path = str(self.path)
        resolve_bridge.stamp_and_verify(clip, "other", "p")
        self.assertEqual(self.run_op("adopt", gen_id="g", records=[record])["state"], "conflict")
        self.assertEqual(self.manager.saved, 0)

    def test_adopt_replace_false_and_wrong_readback(self):
        clip = self.staged("1")
        for value in (False, True):
            with mock.patch.object(clip, "ReplaceClip", return_value=value):
                self.assertEqual(self.run_op("adopt", gen_id="g", records=[self.record(clip)])["state"], "replace_failed")
        self.assertEqual(self.manager.saved, 0)

    def test_multiple_adoptions_partial_failure_and_resume(self):
        first = self.staged("1")
        second = FakeClip(str(self.path))
        resolve_bridge._panel_stamp(second, "g", "p", lambda: None, hub_key="hub")
        self.folder.clips.append(second)
        records = [self.record(first), self.record(second)]
        with mock.patch.object(second, "ReplaceClip", return_value=False):
            result = self.run_op("adopt", gen_id="g", records=records)
        self.assertEqual(result["state"], "replace_failed")
        self.assertEqual(result["remaining"], 1)
        self.assertEqual(self.manager.saved, 0)
        self.assertEqual(self.run_op("adopt", gen_id="g", records=records)["state"], "in_bin")

    def test_recovery_pending_blocks_stage_and_unstage_zero_writes(self):
        clip = self.staged()
        with mock.patch.object(resolve_bridge, "_settle_recovery_record", side_effect=resolve_bridge.ResolveBridgeError("pending", code="rebuild_recovery_pending")), mock.patch.object(self.pool, "ImportMedia") as imports, mock.patch.object(self.pool, "DeleteClips") as deletes:
            self.assertEqual(self.run_op("stage")["state"], "rebuild_recovery_pending")
            self.assertEqual(self.run_op("unstage", items=[], bin_id=self.folder.unique_id)["state"], "rebuild_recovery_pending")
        imports.assert_not_called(); deletes.assert_not_called()
        self.assertIn(clip, self.folder.clips)

    def test_unmarked_nas_without_record_is_not_adopted(self):
        clip = FakeClip(str(Path(self.tmp.name) / "nas.png"))
        self.folder.clips.append(clip)
        self.assertEqual(self.run_op("adopt", gen_id="g", path=clip.path)["state"], "not_prepared")
        self.assertEqual(clip.third_party_metadata, {})
        self.assertEqual(self.manager.saved, 0)

    def test_inventory_mixed_ownership_and_locations(self):
        mine = self.staged()
        outside = self.pool.AddSubFolder(self.pool.root, "Human")
        external = FakeClip(str(self.path))
        resolve_bridge._panel_stamp(external, "outside", "p", lambda: None, hub_key="hub")
        outside.clips.append(external)
        human = FakeClip(str(self.path))
        nas = FakeClip(str(Path(self.tmp.name) / "nas.png"))
        resolve_bridge.stamp_and_verify(nas, "nas", "p")
        other = FakeClip(str(self.path))
        resolve_bridge._panel_stamp(other, "other", "p", lambda: None, hub_key="other-hub")
        attention = FakeClip(str(self.path))
        resolve_bridge.stamp_and_verify(attention, "attention", "p")
        self.folder.clips.extend([human, nas, other, attention])
        result = self.run_op("inventory")
        self.assertEqual([row["item_id"] for row in result["items"]], [mine.unique_id])
        self.assertEqual(result["other_owner"], 1)
        self.assertEqual(result["needs_attention"], 1)

    def test_unmarked_timeline_item_usage_zero_preserved(self):
        human = FakeClip("")
        human.name = "Human Timeline"
        human.usage = "0"
        self.folder.clips.append(human)
        for operation in ("stage", "unstage"):
            result = self.run_op(operation, items=[], bin_id=self.folder.unique_id)
            self.assertEqual(result["state"], "ok")
            self.assertIn(human, self.folder.clips)
            self.assertEqual(human.third_party_metadata, {})

    def test_missing_record_confirmed_only_after_complete_read(self):
        clip = self.staged()
        old = {**self.record(clip), "item_id": "gone"}
        result = self.run_op("adopt", gen_id="g", records=[old, self.record(clip)])
        self.assertEqual(result["state"], "in_bin")
        self.assertEqual(result["missing_record_ids"], ["gone"])
        with mock.patch.object(self.folder, "GetClipList", side_effect=RuntimeError("read failed")):
            result = self.run_op("adopt", gen_id="g", records=[old])
        self.assertNotIn("missing_record_ids", result)

    def test_unexpected_import_count_and_zero_mutations(self):
        for count in (1, 2):
            self.folder.clips.clear()
            clips = [FakeClip(str(self.media / f"wrong-{n}.png")) for n in range(count)]
            with mock.patch.object(self.pool, "ImportMedia", return_value=clips), mock.patch.object(FakeClip, "SetClipProperty") as name, mock.patch.object(FakeClip, "SetThirdPartyMetadata") as stamp, mock.patch.object(self.pool, "DeleteClips") as delete:
                result = self.run_op("stage")
            self.assertEqual(result["unexpected_imports"], count)
            self.assertEqual(result["import_records"], [])
            name.assert_not_called(); stamp.assert_not_called(); delete.assert_not_called()

    def test_unexpected_import_count_excludes_existing_items(self):
        existing = FakeClip(str(self.media / "existing.png"))
        self.folder.clips.append(existing)
        new = FakeClip(str(self.media / "wrong.png"))
        for returned, expected in (([existing], 0), ([existing, new], 1)):
            with mock.patch.object(self.pool, "ImportMedia", return_value=returned), mock.patch.object(FakeClip, "SetClipProperty") as name, mock.patch.object(FakeClip, "SetThirdPartyMetadata") as stamp, mock.patch.object(self.pool, "DeleteClips") as delete:
                result = self.run_op("stage")
            self.assertEqual(result["unexpected_imports"], expected)
            self.assertEqual(result["import_records"], [])
            name.assert_not_called(); stamp.assert_not_called(); delete.assert_not_called()

    # ── 띄움 속도 1단계(11-12) — 묶어 띄우기 ──
    def videos(self, *names):
        rows = []
        for name in names:
            path = self.media / f"{name}.mp4"
            path.write_bytes(b"video")
            rows.append({"gen_id": f"g{name}", "path": str(path), "label": f"Jay · {name}"})
        return rows

    def test_stage_batches_one_import_and_stamps_before_names(self):
        items = self.videos("1", "2", "3")
        events = []
        real_set, real_stamp = FakeClip.SetClipProperty, FakeClip.SetThirdPartyMetadata
        def named(clip, key, value):
            events.append("name"); return real_set(clip, key, value)
        def stamped(clip, key, value=None):
            events.append("stamp"); return real_stamp(clip, key, value)
        with mock.patch.object(FakeClip, "SetClipProperty", named), mock.patch.object(FakeClip, "SetThirdPartyMetadata", stamped):
            result = self.run_op("stage", items=items)
        self.assertEqual([row["state"] for row in result["items"]], ["staged"] * 3)
        self.assertEqual(self.pool.import_calls, [[row["path"] for row in items]])  # 영상은 한 호출
        self.assertLess(max(i for i, kind in enumerate(events) if kind == "stamp"), min(i for i, kind in enumerate(events) if kind == "name"))
        self.assertEqual(sorted(clip.name for clip in self.folder.clips), ["Jay · 1", "Jay · 2", "Jay · 3"])
        self.assertEqual(self.run_op("stage", items=items)["items"], [{"gen_id": row["gen_id"], "state": "present"} for row in items])

    def test_stage_batch_name_failure_removes_only_that_clip(self):
        items = self.videos("1", "2")
        real_set = FakeClip.SetClipProperty
        def named(clip, key, value):
            return False if clip.path.endswith("2.mp4") else real_set(clip, key, value)
        with mock.patch.object(FakeClip, "SetClipProperty", named):
            result = self.run_op("stage", items=items)
        self.assertEqual([row["state"] for row in result["items"]], ["staged", "import_failed"])
        self.assertEqual([Path(clip.path).name for clip in self.folder.clips], ["1.mp4"])
        self.assertEqual(result["import_records"], [])

    def test_stage_batch_never_touches_clips_it_did_not_get_back(self):
        items = self.videos("1")
        human = FakeClip(items[0]["path"])  # 사람이 그사이 같은 파일을 가져왔고 우리 ImportMedia 는 아무것도 돌려주지 않음
        def import_media(paths):
            self.folder.clips.append(human)
            return []
        with mock.patch.object(self.pool, "ImportMedia", side_effect=import_media):
            result = self.run_op("stage", items=items)
        self.assertEqual((result["items"][0]["state"], result["unexpected_imports"], result["import_records"]), ("import_failed", 0, []))
        self.assertIn(human, self.folder.clips)
        self.assertEqual((human.third_party_metadata, human.name), ({}, "1.mp4"))

    def test_stage_batch_bin_switched_during_import_keeps_clips_and_records_unowned(self):
        items = self.videos("1", "2")
        other = self.pool.AddSubFolder(self.pool.root, "Human")
        real = FakeMediaPool.ImportMedia
        def switch_then_import(paths):
            self.pool.current = other  # 확인과 가져오기 사이에 사람이 다른 빈으로
            return real(self.pool, paths)
        with mock.patch.object(self.pool, "ImportMedia", side_effect=switch_then_import), mock.patch.object(self.pool, "DeleteClips") as delete:
            result = self.run_op("stage", items=items)
        self.assertEqual([row["state"] for row in result["items"]], ["import_failed"] * 2)
        delete.assert_not_called()  # 리졸브가 사람 클립을 돌려줬을 수 있어 지우지 않는다
        self.assertEqual((len(other.clips), self.folder.clips), (2, []))
        self.assertEqual([clip.third_party_metadata for clip in other.clips], [{}, {}])
        records = result["import_records"]
        self.assertEqual(sorted(row["gen_id"] for row in records), ["g1", "g2"])
        self.assertEqual({(row["bin_id"], row["owned"]) for row in records}, {(other.unique_id, False)})
        # 그 기록만으로는 다음 띄움이 이어받지 않는다 — 클립이 목적 빈에 와도 사람 클립 취급
        self.folder.clips.append(other.clips.pop(0))
        self.pool.current = self.folder
        again = self.run_op("stage", items=items[:1], import_records=records)
        self.assertEqual(again["items"][0]["state"], "same_file_exists")
        self.assertEqual(self.folder.clips[0].third_party_metadata, {})

    def test_stage_batch_owned_record_wins_over_unowned_for_same_generation(self):
        items = self.videos("1")
        with mock.patch.object(FakeClip, "SetThirdPartyMetadata", return_value=False), mock.patch.object(self.pool, "DeleteClips", return_value=False):
            failed = self.run_op("stage", items=items)
        owned = failed["import_records"][0]
        unowned = {**owned, "item_id": "clip-other", "owned": False}
        result = self.run_op("stage", items=items, import_records=[unowned, owned])
        self.assertEqual(result["items"][0]["state"], "staged")  # owned:false 를 먼저 걸러 보통 기록으로 이어받는다

    def test_stage_batch_rechecks_bin_between_stills(self):
        stills = []
        for name in ("a", "b"):
            path = self.media / f"{name}.png"
            path.write_bytes(b"image")
            stills.append({"gen_id": name, "path": str(path), "label": name})
        other = self.pool.AddSubFolder(self.pool.root, "Human")
        real = FakeMediaPool.ImportMedia
        def import_then_switch(paths):
            clips = real(self.pool, paths)
            self.pool.current = other  # 첫 스틸 뒤 사람이 다른 빈으로
            return clips
        with mock.patch.object(self.pool, "ImportMedia", side_effect=import_then_switch):
            result = self.run_op("stage", items=stills)
        self.assertEqual(([row["state"] for row in result["items"]], result["deferred"]), (["staged", "deferred"], 1))
        self.assertEqual((self.pool.import_calls, other.clips), ([[stills[0]["path"]]], []))

    def test_stage_batch_error_before_stamps_records_new_clips(self):
        items = self.videos("1", "2")
        with mock.patch.object(resolve_bridge, "_panel_stamp", side_effect=resolve_bridge.ResolveBridgeError("바뀜", code="project_changed")):
            result = self.run_op("stage", items=items)
        self.assertEqual((result["state"], result["code"]), ("unavailable", "project_changed"))
        self.assertEqual(sorted(row["gen_id"] for row in result["import_records"]), ["g1", "g2"])
        self.assertEqual({row["item_id"] for row in result["import_records"]}, {clip.unique_id for clip in self.folder.clips})
        self.assertNotIn("owned", result["import_records"][0])  # 짝짓기·목적 빈 확인을 끝낸 것 — 다음 띄움이 이어받는다
        self.assertEqual([row["state"] for row in self.run_op("stage", items=items, import_records=result["import_records"])["items"]], ["staged"] * 2)
        # 표식 안의 일반 오류는 지금처럼 '표식 실패 → 그 클립 지우기'(일반 예외의 leftover 는 짝짓기 전 실패 시험이 본다)
        self.folder.clips.clear()
        with mock.patch.object(resolve_bridge, "_panel_stamp", side_effect=resolve_bridge._Unknown("읽기 실패")):
            swallowed = self.run_op("stage", items=items)
        self.assertEqual(([row["state"] for row in swallowed["items"]], self.folder.clips), (["import_failed"] * 2, []))

    def test_stage_batch_error_before_matching_records_unowned(self):
        items = self.videos("1", "2")
        reads = []
        real = FakeFolder.GetClipList
        def flaky(folder):
            reads.append(folder)
            if len(self.pool.import_calls) and folder is self.folder:
                raise RuntimeError("목록 읽기 실패")
            return real(folder)
        with mock.patch.object(FakeFolder, "GetClipList", flaky):
            result = self.run_op("stage", items=items)
        self.assertEqual(result["state"], "unavailable")
        records = result["import_records"]
        self.assertEqual((len(records), {row["owned"] for row in records}, {row["gen_id"] for row in records}), (2, {False}, {""}))
        for key in ("account", "hub_key", "resolve_project_id", "project_id", "gen_id", "item_id"):
            self.assertIn(key, records[0])  # 저장·정리가 바로 읽는 칸은 늘 있다
        again = self.run_op("stage", items=items, import_records=records)
        self.assertEqual([row["state"] for row in again["items"]], ["same_file_exists"] * 2)  # 소유 미확인은 이어받지 않는다
        self.assertEqual([clip.third_party_metadata for clip in self.folder.clips], [{}, {}])

    def test_stage_batch_unreadable_id_does_not_block_other_clips(self):
        items = self.videos("1", "2")
        real = FakeMediaPool.ImportMedia
        def import_media(paths):
            clips = real(self.pool, paths)
            clips[0].GetUniqueId = mock.Mock(side_effect=RuntimeError("ID 읽기 실패"))  # 첫 클립 ID 만 못 읽는다
            return clips
        with mock.patch.object(self.pool, "ImportMedia", side_effect=import_media):
            result = self.run_op("stage", items=items)
        self.assertEqual(result["state"], "ok")
        self.assertEqual(([row["state"] for row in result["items"]], result["unexpected_imports"]), (["import_failed", "staged"], 1))
        with mock.patch.object(self.pool, "ImportMedia", side_effect=import_media), \
                mock.patch.object(resolve_bridge, "_panel_stamp", side_effect=resolve_bridge.ResolveBridgeError("바뀜", code="project_changed")):
            self.folder.clips.clear()
            broke = self.run_op("stage", items=items)
        self.assertEqual([row["gen_id"] for row in broke["import_records"]], ["g2"])  # 읽힌 클립은 기록이 남는다

    def test_stage_batch_unreadable_id_before_import_stops_without_touching_human_clip(self):
        items = self.videos("1")
        human = FakeClip(items[0]["path"])  # 처음 목록 뒤에 사람이 같은 파일을 넣었고, 가져오기 직전 ID 읽기만 한 번 실패
        human.GetUniqueId = mock.Mock(side_effect=[RuntimeError("잠깐 실패"), "human-id", "human-id", "human-id"])
        real_current = FakeMediaPool.GetCurrentFolder
        def current():
            if human not in self.folder.clips:
                self.folder.clips.append(human)
            return real_current(self.pool)
        with mock.patch.object(self.pool, "GetCurrentFolder", side_effect=current), \
                mock.patch.object(self.pool, "ImportMedia", return_value=[human]) as imports, mock.patch.object(self.pool, "DeleteClips") as delete:
            result = self.run_op("stage", items=items)
        self.assertEqual(result["state"], "unavailable")
        imports.assert_not_called(); delete.assert_not_called()
        self.assertEqual((human.third_party_metadata, human.name), ({}, "1.mp4"))

    def test_stage_batch_twin_follows_record_resume_leader(self):
        items = self.videos("1")
        with mock.patch.object(FakeClip, "SetThirdPartyMetadata", return_value=False), mock.patch.object(self.pool, "DeleteClips", return_value=False):
            record = self.run_op("stage", items=items)["import_records"][0]  # 이어받을 클립이 빈에 남음
        twin = {**items[0], "gen_id": "twin", "label": "twin"}
        with mock.patch.object(FakeClip, "SetThirdPartyMetadata", return_value=False):
            failed = self.run_op("stage", items=[twin, items[0]], import_records=[record])
        self.assertEqual([row["state"] for row in failed["items"]], ["import_failed", "import_failed"])  # 대표(이어받기)가 지워졌으면 둘째도
        self.folder.clips.clear()
        with mock.patch.object(FakeClip, "SetThirdPartyMetadata", return_value=False), mock.patch.object(self.pool, "DeleteClips", return_value=False):
            record = self.run_op("stage", items=items)["import_records"][0]
        ok = self.run_op("stage", items=[twin, items[0]], import_records=[record])
        self.assertEqual([row["state"] for row in ok["items"]], ["same_file_exists", "staged"])

    # ── 미리 띄우기·이름 뒤따르기·[저장]·묶음 지우기(11-12) ──
    def episode_bins(self):
        made = self.run_op("target", folder_path="E1", episode_path="E1", create_paths=["E1/C10", "E1/C20"])
        return made["episode_bin_id"], made["bins"]

    def test_prestage_via_episode_bin_direct_and_deferred(self):
        ep, bins = self.episode_bins()  # 지금 빈 = 에피소드 빈
        cuts = [{"folder_path": "E1/C10", "bin_id": bins["E1/C10"], "items": self.videos("1", "2")},
                {"folder_path": "E1/C20", "bin_id": bins["E1/C20"], "items": self.videos("3")}]
        with mock.patch.object(FakeClip, "SetClipProperty", side_effect=AssertionError("이름은 뒤따르기가")):
            done = self.run_op("prestage", folder_path="E1", episode_bin_id=ep, cuts=cuts)
        self.assertEqual({path: [row["state"] for row in cut["items"]] for path, cut in done["cuts"].items()},
                         {"E1/C10": ["staged", "staged"], "E1/C20": ["staged"]})
        self.assertEqual((self.bin("E1").clips, len(self.bin("E1", "C10").clips), len(self.bin("E1", "C20").clips)), ([], 2, 1))
        self.assertTrue(all(resolve_bridge._panel_owned(clip, self.payload) for clip in self.bin("E1", "C10").clips))
        # 사람이 C20 안에 있으면 — C20 은 바로, C10 은 건너뜀(사람이 보는 빈에 남의 클립을 넣지 않는다)
        for folder in (self.bin("E1", "C10"), self.bin("E1", "C20")):
            folder.clips.clear()
        self.pool.current = self.bin("E1", "C20")
        calls = len(self.pool.import_calls)
        done = self.run_op("prestage", folder_path="E1", episode_bin_id=ep, cuts=cuts)
        self.assertEqual((done["cuts"]["E1/C10"]["deferred"], [row["state"] for row in done["cuts"]["E1/C20"]["items"]]), (2, ["staged"]))
        self.assertEqual((len(self.pool.import_calls) - calls, self.bin("E1", "C10").clips), (1, []))

    def test_prestage_move_failure_deletes_only_confirmed_clips(self):
        ep, bins = self.episode_bins()
        cuts = [{"folder_path": "E1/C10", "bin_id": bins["E1/C10"], "items": self.videos("1")}]
        with mock.patch.object(self.pool, "MoveClips", return_value=False):
            failed = self.run_op("prestage", folder_path="E1", episode_bin_id=ep, cuts=cuts)
        self.assertEqual(([row["state"] for row in failed["cuts"]["E1/C10"]["items"]], self.bin("E1").clips), (["import_failed"], []))
        with mock.patch.object(self.pool, "MoveClips", return_value=False), mock.patch.object(self.pool, "DeleteClips", return_value=False):
            kept = self.run_op("prestage", folder_path="E1", episode_bin_id=ep, cuts=cuts)
        self.assertEqual({row["bin_id"] for row in kept["cuts"]["E1/C10"]["import_records"]}, {ep})  # 못 지우면 복구 기록
        # 가져오는 사이 사람이 다른 빈으로 — 에피소드 빈 밖으로 간 클립은 옮기지도 지우지도 않고 owned:false 만
        other = self.pool.AddSubFolder(self.pool.root, "Human")
        self.pool.current = self.bin("E1")
        self.bin("E1").clips.clear()
        real = FakeMediaPool.ImportMedia
        def switch(paths):
            self.pool.current = other
            return real(self.pool, paths)
        with mock.patch.object(self.pool, "ImportMedia", side_effect=switch), mock.patch.object(self.pool, "MoveClips") as move:
            stray = self.run_op("prestage", folder_path="E1", episode_bin_id=ep, cuts=cuts)
        move.assert_not_called()
        self.assertEqual((len(other.clips), stray["cuts"]["E1/C10"]["import_records"][0]["owned"]), (1, False))

    def test_rename_only_default_file_names(self):
        ep, bins = self.episode_bins()
        items = self.videos("1", "2", "3")
        self.run_op("prestage", folder_path="E1", episode_bin_id=ep, cuts=[{"folder_path": "E1/C10", "bin_id": bins["E1/C10"], "items": items}])
        first, second, third = self.bin("E1", "C10").clips
        second.name = "사람이 바꾼 이름"
        labels = {row["gen_id"]: row["label"] for row in items}
        step = self.run_op("rename", folder_path="E1", bin_ids=[bins["E1/C10"]], labels=labels, limit=1)
        self.assertEqual((step["named"], step["remaining"]), (1, 1))
        step = self.run_op("rename", folder_path="E1", bin_ids=[bins["E1/C10"]], labels=labels, limit=10)
        self.assertEqual((step["named"], step["remaining"]), (1, 0))
        self.assertEqual([clip.name for clip in (first, second, third)], ["Jay · 1", "사람이 바꾼 이름", "Jay · 3"])

    def test_prestage_error_in_later_cut_keeps_earlier_records(self):
        ep, bins = self.episode_bins()
        cuts = [{"folder_path": "E1/C10", "bin_id": bins["E1/C10"], "items": self.videos("1")},
                {"folder_path": "E1/C20", "bin_id": bins["E1/C20"], "items": self.videos("2")}]
        real = resolve_bridge._panel_stage_finish
        calls = []
        def stage(*args, **kwargs):
            calls.append(1)
            if len(calls) == 2:
                raise resolve_bridge.ResolveBridgeError("바뀜", code="project_changed")
            return real(*args, **kwargs)
        with mock.patch.object(self.pool, "MoveClips", return_value=False), mock.patch.object(self.pool, "DeleteClips", return_value=False), \
                mock.patch.object(resolve_bridge, "_panel_stage_finish", side_effect=stage):
            result = self.run_op("prestage", folder_path="E1", episode_bin_id=ep, cuts=cuts)
        self.assertEqual((result["state"], [row["gen_id"] for row in result["import_records"]]), ("unavailable", ["g1", "g2"]))  # 앞 컷 기록을 잃지 않는다

    def borrow_fixture(self):
        ep, bins = self.episode_bins()
        human = self.pool.AddSubFolder(self.pool.root, "Human")
        self.pool.current = human
        cuts = [{"folder_path": path, "bin_id": bins[path], "items": self.videos(str(index))}
                for index, path in enumerate(bins, 1)]
        return human, {"folder_path": "E1", "episode_bin_id": ep, "borrow": True,
                       "borrow_bin_id": human.unique_id, "cuts": cuts}

    def stills(self, count):
        items = []
        for n in range(count):
            path = self.media / f"still-{n}.png"
            path.write_bytes(b"image")
            items.append({"gen_id": f"still-{n}", "path": str(path), "label": f"Still {n}"})
        return items

    def test_episode_batch_mixed_sources_matches_before_any_move_and_omits_drag(self):
        _human, request = self.borrow_fixture()
        self.pool.current = self.bin("E1")
        request["borrow"] = False
        request["cuts"][0]["items"] += self.stills(2)
        matched = []
        original_match, original_move, original_import = resolve_bridge._panel_stage_match, self.pool.MoveClips, self.pool.ImportMedia
        def match(work):
            original_match(work)
            if work["payload"]["items"][0]["gen_id"] not in matched:
                matched.append(work["payload"]["items"][0]["gen_id"])
        def move(clips, target):
            self.assertEqual(matched, ["g1", "g2"])
            return original_move(clips, target)
        with mock.patch.object(resolve_bridge, "_panel_stage_match", side_effect=match), \
                mock.patch.object(self.pool, "ImportMedia", side_effect=lambda paths: list(reversed(original_import(paths)))), \
                mock.patch.object(self.pool, "MoveClips", side_effect=move) as moves, \
                mock.patch.object(self.pool, "SetCurrentFolder") as select, \
                mock.patch.object(resolve_bridge, "quote", side_effect=AssertionError("no drag scan")):
            result = self.run_op("prestage", **request)
        select.assert_not_called()
        self.assertEqual([len(group) for group in self.pool.import_calls], [2, 1, 1])
        self.assertEqual(moves.call_count, 2)
        self.assertTrue(all(row["state"] == "staged" for cut in result["cuts"].values() for row in cut["items"]))
        self.assertTrue(all("drag_items" not in cut for cut in result["cuts"].values()))
        for cut in request["cuts"]:
            folder = resolve_bridge._panel_bin_by_id(self.pool.root, cut["bin_id"])
            self.assertEqual({clip.path for clip in folder.clips}, {item["path"] for item in cut["items"]})

    def test_batch_stills_cap_is_per_borrow_not_per_cut_and_present_does_not_use_budget(self):
        human, request = self.borrow_fixture()
        items = self.stills(31)
        request["cuts"][0]["items"] = items[:6]
        request["cuts"][1]["items"] = items[6:]
        for expected, deferred in ((10, 21), (20, 11), (30, 1), (31, 0)):
            with mock.patch.object(self.pool, "SetCurrentFolder", wraps=self.pool.SetCurrentFolder) as select:
                result = self.run_op("prestage", **request)
            self.assertEqual(select.call_count, 2)
            self.assertIs(self.pool.current, human)
            self.assertEqual(len(self.pool.import_calls), expected)
            self.assertTrue(all(len(group) == 1 for group in self.pool.import_calls))
            self.assertEqual(sum(cut["deferred"] for cut in result["cuts"].values()), deferred)
        # 같은 31장도 에피소드 빈 안에서는 상한이 없다.
        for cut in request["cuts"]:
            resolve_bridge._panel_bin_by_id(self.pool.root, cut["bin_id"]).clips.clear()
        self.pool.import_calls.clear()
        self.pool.current = self.bin("E1")
        result = self.run_op("prestage", **request)
        self.assertEqual(len(self.pool.import_calls), 31)
        self.assertEqual(sum(cut["deferred"] for cut in result["cuts"].values()), 0)

    def test_batch_same_normalized_path_defers_only_new_candidates_across_cuts(self):
        _human, request = self.borrow_fixture()
        first, second = request["cuts"]
        shared = first["items"][0]["path"]
        second["items"][0]["path"] = str(Path(shared).parent) + "/./" + Path(shared).name
        third = self.pool.AddSubFolder(self.bin("E1"), "C30")
        request["cuts"].append({"folder_path": "E1/C30", "bin_id": third.unique_id,
                                "items": [{**first["items"][0], "gen_id": "g3"}]})
        for count in (1, 2, 3):
            result = self.run_op("prestage", **request)
            self.assertEqual(len(self.pool.import_calls), count)
            states = [cut["items"][0]["state"] for cut in result["cuts"].values()]
            self.assertEqual(states, ["present"] * (count - 1) + ["staged"] + ["deferred"] * (3 - count))

    def test_batch_distribution_exception_preserves_all_returned_ids_once(self):
        _human, request = self.borrow_fixture()
        request["cuts"][1]["items"] = self.stills(1)  # 영상 배분 뒤 스틸 배분에서 끊긴다.
        original = resolve_bridge._clip_file_path
        def path(clip):
            if self.pool.import_calls and clip.path.endswith("still-0.png"):
                raise RuntimeError("distribution failed")
            return original(clip)
        with mock.patch.object(resolve_bridge, "_clip_file_path", side_effect=path), \
                mock.patch.object(self.pool, "MoveClips") as move:
            result = self.run_op("prestage", **request)
        move.assert_not_called()
        records = result["import_records"]
        self.assertEqual(len(records), 2)
        self.assertEqual({row["item_id"] for row in records}, {clip.unique_id for clip in self.bin("E1").clips})
        self.assertTrue(all(row["owned"] is False for row in records))

    def test_batch_rechecks_membership_before_each_cut_move(self):
        _human, request = self.borrow_fixture()
        other = self.pool.AddSubFolder(self.pool.root, "Other")
        original = self.pool.MoveClips
        def move(clips, target):
            result = original(clips, target)
            # 첫 컷을 옮기는 사이 사람이 둘째 컷의 클립을 다른 빈으로 옮겼다.
            original(list(self.bin("E1").clips), other)
            return result
        with mock.patch.object(self.pool, "MoveClips", side_effect=move) as moves, \
                mock.patch.object(self.pool, "DeleteClips") as delete:
            result = self.run_op("prestage", **request)
        self.assertEqual(moves.call_count, 1)
        delete.assert_not_called()
        self.assertEqual(len(other.clips), 1)
        second = result["cuts"]["E1/C20"]
        self.assertEqual(second["items"][0]["state"], "import_failed")
        self.assertFalse(second["import_records"][0]["owned"])

    def test_borrow_imports_only_then_restores_before_properties_and_moves(self):
        human, request = self.borrow_fixture()
        still = self.media / "still.png"
        still.write_bytes(b"image")
        request["cuts"][0]["items"] += [{"gen_id": "still", "path": str(still), "label": "Still"}]
        real_property, real_move = FakeClip.GetClipProperty, self.pool.MoveClips
        def prop(clip, key=None):
            if self.pool.import_calls:
                self.assertIs(self.pool.current, human)
            return real_property(clip, key)
        def move(clips, target):
            self.assertIs(self.pool.current, human)
            return real_move(clips, target)
        with mock.patch.object(FakeClip, "GetClipProperty", prop), \
                mock.patch.object(self.pool, "MoveClips", side_effect=move), \
                mock.patch.object(self.pool, "SetCurrentFolder", wraps=self.pool.SetCurrentFolder) as select, \
                mock.patch.object(FakeClip, "SetClipProperty", side_effect=AssertionError("rename is separate")):
            result = self.run_op("prestage", **request)
        self.assertEqual(result["state"], "ok")
        self.assertTrue(result["restored"])
        self.assertNotIn("restore_failed", result)
        self.assertEqual([args.args[0].unique_id for args in select.call_args_list], [request["episode_bin_id"], human.unique_id])
        self.assertEqual(len(self.pool.import_calls), 2)  # 두 컷 영상 한 묶음 + 스틸 한 장
        self.assertTrue(all(row["state"] == "staged" for cut in result["cuts"].values() for row in cut["items"]))
        with mock.patch.object(self.pool, "SetCurrentFolder", side_effect=AssertionError("nothing new")):
            again = self.run_op("prestage", **request)
        self.assertTrue(all(row["state"] == "present" for cut in again["cuts"].values() for row in cut["items"]))

    def test_borrow_stable_id_is_checked_again_after_preparation(self):
        human, request = self.borrow_fixture()
        other = self.pool.AddSubFolder(self.pool.root, "Other")
        real = resolve_bridge._panel_stage_prepare
        def prepare(*args, **kwargs):
            work = real(*args, **kwargs)
            self.pool.current = other
            return work
        with mock.patch.object(resolve_bridge, "_panel_stage_prepare", side_effect=prepare), \
                mock.patch.object(self.pool, "SetCurrentFolder") as select:
            result = self.run_op("prestage", **request)
        select.assert_not_called()
        self.assertEqual(self.pool.import_calls, [])
        self.assertIs(self.pool.current, other)
        self.assertTrue(all(row["state"] == "deferred" for cut in result["cuts"].values() for row in cut["items"]))

    def test_redecide_before_import_back_on_episode_bin_imports_without_borrowing(self):
        _human, request = self.borrow_fixture()
        request["cuts"][1]["items"] += self.stills(12)  # 빌리지 않으면 스틸 상한도 없다
        real = resolve_bridge._panel_stage_prepare
        def prepare(*args, **kwargs):
            work = real(*args, **kwargs)
            self.pool.current = self.bin("E1")  # 준비하는 사이 사람이 에피소드 빈으로 돌아왔다
            return work
        with mock.patch.object(resolve_bridge, "_panel_stage_prepare", side_effect=prepare), \
                mock.patch.object(self.pool, "SetCurrentFolder", side_effect=AssertionError("no borrow")):
            result = self.run_op("prestage", **request)
        self.assertEqual(len(self.pool.import_calls), 1 + 12)  # 두 컷 영상 한 묶음 + 스틸 12장 모두
        self.assertTrue(all(row["state"] == "staged" for cut in result["cuts"].values() for row in cut["items"]))
        self.assertNotIn("restored", result)
        self.assertNotIn("restore_failed", result)

    def test_redecide_before_import_left_episode_bin_borrows_only_from_stable_bin(self):
        human, request = self.borrow_fixture()
        request["cuts"][1]["items"] += self.stills(12)
        real = resolve_bridge._panel_stage_prepare
        calls = []
        def prepare(*args, **kwargs):
            work = real(*args, **kwargs)
            calls.append(1)
            if len(calls) % len(request["cuts"]) == 0:  # 마지막 컷 준비가 끝난 뒤에만 — 컷별 판단은 모두 '에피소드 빈'이었다
                self.pool.current = human  # 그 뒤 가져오기 전에 안정된 빈으로 떠났다
            return work
        self.pool.current = self.bin("E1")
        with mock.patch.object(resolve_bridge, "_panel_stage_prepare", side_effect=prepare), \
                mock.patch.object(self.pool, "SetCurrentFolder", wraps=self.pool.SetCurrentFolder) as select:
            result = self.run_op("prestage", **request)
        self.assertEqual([call.args[0].unique_id for call in select.call_args_list], [request["episode_bin_id"], human.unique_id])
        self.assertIs(self.pool.current, human)
        self.assertTrue(result["restored"])
        self.assertEqual(len(self.pool.import_calls), 1 + 10)  # 빌린 창은 스틸 10장까지
        self.assertEqual(sum(cut["deferred"] for cut in result["cuts"].values()), 2)
        # borrow 가 꺼져 있으면 같은 상황에서 가져오지도 전환하지도 않는다
        for cut in request["cuts"]:
            resolve_bridge._panel_bin_by_id(self.pool.root, cut["bin_id"]).clips.clear()
        self.pool.import_calls.clear()
        self.pool.current = self.bin("E1")
        with mock.patch.object(resolve_bridge, "_panel_stage_prepare", side_effect=prepare), \
                mock.patch.object(self.pool, "SetCurrentFolder", side_effect=AssertionError("no borrow")):
            result = self.run_op("prestage", **{**request, "borrow": False})
        self.assertEqual(self.pool.import_calls, [])
        self.assertTrue(all(row["state"] == "deferred" for cut in result["cuts"].values() for row in cut["items"]))

    def test_borrow_disabled_missing_episode_or_unreadable_current_never_switches(self):
        _human, request = self.borrow_fixture()
        for patch in ({"borrow": False}, {"episode_bin_id": "missing"}, {"borrow_bin_id": "stale"}):
            with self.subTest(patch=patch), mock.patch.object(self.pool, "SetCurrentFolder") as select:
                result = self.run_op("prestage", **{**request, **patch})
                select.assert_not_called()
                self.assertTrue(all(cut["deferred"] for cut in result["cuts"].values()))
        with mock.patch.object(self.pool, "GetCurrentFolder", side_effect=RuntimeError("read")), \
                mock.patch.object(self.pool, "SetCurrentFolder") as select:
            result = self.run_op("prestage", **request)
        select.assert_not_called()
        self.assertEqual(result["state"], "ok")

    def test_borrow_user_switch_during_import_preserves_unowned_and_stops_remaining(self):
        _human, request = self.borrow_fixture()
        other = self.pool.AddSubFolder(self.pool.root, "Other")
        original = self.pool.ImportMedia
        def moved(paths):
            self.pool.current = other
            return original(paths)
        with mock.patch.object(self.pool, "ImportMedia", side_effect=moved), \
                mock.patch.object(self.pool, "SetCurrentFolder", wraps=self.pool.SetCurrentFolder) as select, \
                mock.patch.object(self.pool, "MoveClips") as move, mock.patch.object(self.pool, "DeleteClips") as delete:
            result = self.run_op("prestage", **request)
        self.assertEqual(select.call_count, 1)
        move.assert_not_called(); delete.assert_not_called()
        self.assertIs(self.pool.current, other)
        self.assertFalse(result["restored"])
        first, second = result["cuts"].values()
        self.assertEqual(first["items"][0]["state"], "import_failed")
        self.assertFalse(first["import_records"][0]["owned"])
        self.assertEqual(second["items"][0]["state"], "import_failed")
        self.assertFalse(second["import_records"][0]["owned"])

    def test_borrow_restore_failures_report_but_finish_clips(self):
        human, request = self.borrow_fixture()
        request["cuts"] = request["cuts"][:1]
        other = self.pool.AddSubFolder(self.pool.root, "Other")
        original_select = self.pool.SetCurrentFolder
        for failure in ("false", "mismatch", "raise", "read"):
            with self.subTest(failure=failure):
                self.pool.current = human
                self.bin("E1", "C10").clips.clear()
                self.bin("E1").clips.clear()
                self.pool.import_calls.clear()
                read_failed = False
                def current():
                    nonlocal read_failed
                    if failure == "read" and self.pool.import_calls and not read_failed:
                        read_failed = True
                        raise RuntimeError("restore read")
                    return self.pool.current
                def select(folder):
                    if folder is human:
                        if failure == "false": return False
                        if failure == "raise": raise RuntimeError("restore")
                        if failure == "mismatch": return original_select(other)
                    return original_select(folder)
                with mock.patch.object(self.pool, "SetCurrentFolder", side_effect=select), \
                        mock.patch.object(self.pool, "GetCurrentFolder", side_effect=current):
                    result = self.run_op("prestage", **request)
                self.assertEqual(result["state"], "ok")
                self.assertTrue(result["restore_failed"])
                self.assertFalse(result["restored"])
                self.assertEqual(result["cuts"]["E1/C10"]["items"][0]["state"], "staged")

    def test_borrow_later_finish_error_keeps_all_unprocessed_returned_ids(self):
        human, request = self.borrow_fixture()
        original = resolve_bridge._panel_stage_match
        def finish(work):
            if work["payload"]["items"][0]["gen_id"] == "g1":
                raise RuntimeError("before first matching")
            return original(work)
        with mock.patch.object(resolve_bridge, "_panel_stage_match", side_effect=finish):
            result = self.run_op("prestage", **request)
        self.assertIs(self.pool.current, human)
        records = result["import_records"]
        self.assertEqual({row["item_id"] for row in records}, {clip.unique_id for clip in self.bin("E1").clips})
        self.assertEqual(len(records), 2)
        self.assertTrue(all(row["owned"] is False for row in records))

    def test_borrow_import_error_and_restore_error_keep_original_error_and_leftover(self):
        human, request = self.borrow_fixture()
        still = self.media / "after.png"
        still.write_bytes(b"image")
        request["cuts"][1]["items"][0]["path"] = str(still)
        original_import, original_select = self.pool.ImportMedia, self.pool.SetCurrentFolder
        def imports(paths):
            if self.pool.import_calls:
                raise resolve_bridge.ResolveBridgeError("original import error", code="original")
            return original_import(paths)
        def select(folder):
            if folder is human: raise RuntimeError("restore error")
            return original_select(folder)
        with mock.patch.object(self.pool, "ImportMedia", side_effect=imports), mock.patch.object(self.pool, "SetCurrentFolder", side_effect=select):
            result = self.run_op("prestage", **request)
        self.assertEqual((result["code"], result["details"]), ("original", "original import error"))
        self.assertTrue(result["restore_failed"])
        self.assertEqual(len(result["import_records"]), 1)
        self.assertFalse(result["import_records"][0]["owned"])

    def test_borrow_project_switch_never_restores_into_changed_project(self):
        _human, request = self.borrow_fixture()
        original = self.pool.ImportMedia
        def imports(paths):
            clips = original(paths)
            self.manager.project = FakeProject(FakeMediaPool())
            self.manager.project.unique_id = "different-project"
            return clips
        with mock.patch.object(self.pool, "ImportMedia", side_effect=imports), \
                mock.patch.object(self.pool, "SetCurrentFolder", wraps=self.pool.SetCurrentFolder) as select:
            result = self.run_op("prestage", **request)
        self.assertEqual(select.call_count, 1)
        self.assertEqual(result["code"], "project_changed")
        self.assertEqual(len(result["import_records"]), 2)

    def test_borrow_middle_finish_error_keeps_matched_and_unmatched_records(self):
        human, request = self.borrow_fixture()
        third = self.pool.AddSubFolder(self.bin("E1"), "C30")
        request["cuts"].append({"folder_path": "E1/C30", "bin_id": third.unique_id, "items": self.videos("3")})
        original = resolve_bridge._panel_stamp
        def stamp(clip, gen, *args, **kwargs):
            if gen == "g2":
                raise resolve_bridge.ResolveBridgeError("stamp interrupted", code="project_changed")
            return original(clip, gen, *args, **kwargs)
        with mock.patch.object(resolve_bridge, "_panel_stamp", side_effect=stamp):
            result = self.run_op("prestage", **request)
        self.assertIs(self.pool.current, human)
        records = result["import_records"]
        self.assertEqual(len(records), 2)
        self.assertEqual({row["item_id"] for row in records},
                         {clip.unique_id for folder in (self.bin("E1", "C20"), self.bin("E1")) for clip in folder.clips})
        self.assertEqual(sorted(row.get("owned", True) for row in records), [True, True])

    def test_borrow_existing_return_and_unreturned_human_clip_are_untouched(self):
        _human, request = self.borrow_fixture()
        episode = self.bin("E1")
        existing = FakeClip(request["cuts"][0]["items"][0]["path"])
        episode.clips.append(existing)
        inserted = FakeClip(request["cuts"][1]["items"][0]["path"])
        def imports(paths):
            episode.clips.append(inserted)
            return [existing]
        with mock.patch.object(self.pool, "ImportMedia", side_effect=imports), \
                mock.patch.object(self.pool, "MoveClips") as move, mock.patch.object(self.pool, "DeleteClips") as delete:
            result = self.run_op("prestage", **request)
        move.assert_not_called(); delete.assert_not_called()
        self.assertEqual((existing.third_party_metadata, inserted.third_party_metadata), ({}, {}))
        self.assertTrue(all(row["state"] == "import_failed" for cut in result["cuts"].values() for row in cut["items"]))

    def test_borrow_strict_before_id_failure_restores_without_import(self):
        human, request = self.borrow_fixture()
        clip = FakeClip(str(self.path))
        clip.GetUniqueId = mock.Mock(side_effect=RuntimeError("ID unavailable"))
        self.bin("E1").clips.append(clip)
        result = self.run_op("prestage", **request)
        self.assertEqual(result["state"], "unavailable")
        self.assertIs(self.pool.current, human)
        self.assertEqual(self.pool.import_calls, [])

    def test_borrow_move_read_failure_records_last_confirmed_bin(self):
        _human, request = self.borrow_fixture()
        target = self.bin("E1", "C10")
        original = target.GetClipList
        def clips():
            if self.pool.import_calls:
                raise RuntimeError("cannot confirm move")
            return original()
        with mock.patch.object(self.pool, "MoveClips", return_value=False), \
                mock.patch.object(target, "GetClipList", side_effect=clips):
            result = self.run_op("prestage", **request)
        matched = next(row for row in result["import_records"] if row["gen_id"] == "g1")
        self.assertEqual(matched["bin_id"], request["episode_bin_id"])
        self.assertTrue(matched.get("owned", True))

    def test_borrow_path_twins_capped_and_used_failed_moves(self):
        _human, request = self.borrow_fixture()
        item = request["cuts"][0]["items"][0]
        request["cuts"][0]["items"].append({**item, "gen_id": "twin"})
        request["cuts"][0]["capped"] = True
        old = FakeClip(str(self.path))
        resolve_bridge._panel_stamp(old, "old", "p", lambda: None, hub_key="hub")
        self.bin("E1", "C10").clips.append(old)
        def move(clips, target):
            for clip in clips: clip.usage = "1"
            return False
        with mock.patch.object(self.pool, "MoveClips", side_effect=move), mock.patch.object(self.pool, "DeleteClips") as delete:
            result = self.run_op("prestage", **request)
        delete.assert_not_called()
        self.assertIn(old, self.bin("E1", "C10").clips)
        self.assertEqual(len(self.pool.import_calls), 1)
        self.assertEqual([row["state"] for row in result["cuts"]["E1/C10"]["items"]], ["import_failed", "import_failed"])
        self.assertEqual(len(self.bin("E1").clips), 2)
        self.assertEqual(len(result["cuts"]["E1/C10"]["import_records"]), 1)

    def test_rename_rechecks_before_write_and_resumes_from_cursor(self):
        ep, bins = self.episode_bins()
        items = self.videos("1", "2", "3")
        self.run_op("prestage", folder_path="E1", episode_bin_id=ep, cuts=[{"folder_path": "E1/C10", "bin_id": bins["E1/C10"], "items": items}])
        first, second, third = self.bin("E1", "C10").clips
        labels = {row["gen_id"]: row["label"] for row in items}
        real = FakeClip.SetClipProperty
        def human(clip, key, value):
            if clip is first:
                second.name = "그사이 사람이"  # 우리 첫 쓰기와 둘째 쓰기 사이에 사람이 이름을 바꿨다
            return real(clip, key, value)
        with mock.patch.object(FakeClip, "SetClipProperty", human):
            step = self.run_op("rename", folder_path="E1", bin_ids=[bins["E1/C10"]], labels=labels, limit=2)
        self.assertEqual((step["named"], step["after"], second.name), (1, [0, 2], "그사이 사람이"))  # 덮지 않고, 두 개를 모으면 훑기를 멈춤
        step = self.run_op("rename", folder_path="E1", bin_ids=[bins["E1/C10"]], labels=labels, limit=2, after=step["after"])
        self.assertEqual((step["named"], step["after"], step["remaining"], third.name), (1, None, 0, "Jay · 3"))
        # 이미 바꾼 클립뿐이어도 한 번에 limit×4 개만 읽고 자리를 돌려준다
        for name in "4567":
            extra = FakeClip(str(self.media / f"{name}.mp4"))
            extra.name = "사람 이름 " + name
            self.bin("E1", "C10").clips.append(extra)
        cursors = []
        step = {"after": None}
        for _ in range(5):
            step = self.run_op("rename", folder_path="E1", bin_ids=[bins["E1/C10"]], labels=labels, limit=1, **({"after": step["after"]} if step["after"] else {}))
            cursors.append(step["after"])
            if not step["after"]:
                break
        self.assertEqual(cursors, [[0, 3], [0, 6], None])  # 빈 방문 1 + 클립 3 = 4 읽기씩
        # 빈 컷 빈뿐이어도 빈 방문을 세어 한 번에 4개 빈까지만
        empties = [FakeMediaPool.AddSubFolder(self.pool, self.bin("E1"), f"빈{n}").unique_id for n in range(6)]
        step = self.run_op("rename", folder_path="E1", bin_ids=empties, labels=labels, limit=1)
        self.assertEqual(step["after"], [4, 0])
        step = self.run_op("rename", folder_path="E1", bin_ids=empties, labels=labels, limit=1, after=step["after"])
        self.assertEqual(step["after"], None)

    def test_unstage_deletes_in_batches_with_last_usage_check(self):
        items = self.videos("1", "2", "3")
        self.run_op("stage", items=items)
        clips = list(self.folder.clips)
        calls = []
        real = FakeMediaPool.DeleteClips
        def delete(batch):
            calls.append(len(batch))
            return real(self.pool, batch)
        reads = {"n": 0}
        original = FakeClip.GetClipProperty
        def usage(clip, key=None):
            if key == "Usage":
                reads["n"] += 1
                if clip is clips[2] and reads["n"] > 3:  # 후보로 고른 뒤 지우기 바로 전에 사람이 타임라인에 넣었다
                    return "1"
            return original(clip, key)
        with mock.patch.object(self.pool, "DeleteClips", side_effect=delete), mock.patch.object(FakeClip, "GetClipProperty", usage):
            result = self.run_op("unstage", items=[], bin_id=self.folder.unique_id)
        self.assertEqual((calls, result["removed"], self.folder.clips), ([2], 2, [clips[2]]))

    def test_save_scans_whole_pool_strictly(self):
        save = lambda **kw: self.run_op("save", expect_project=self.project.unique_id, **kw)
        self.assertEqual((save()["state"], self.manager.saved), ("ok", 1))
        self.assertEqual(self.run_op("save")["state"], "project_changed")  # 고정 ID 없이 저장하지 않는다
        mine = self.staged()
        blocked = save()
        self.assertEqual((blocked["state"], blocked["not_clean"]["mine"], blocked["not_clean"]["bins"][0]["path"]), ("not_clean", 1, "MV Hub/Film/S/C1"))
        self.folder.clips.remove(mine)
        strays = [FakeClip(f"Z:/동료 PC/clip{n}.mp4") for n in range(3)]  # 다른 허브 표식 — 파일이 이 PC 에 없어도 막는다
        for stray in strays:
            resolve_bridge._panel_stamp(stray, "g", "p", lambda: None, hub_key="colleague")
        self.folder.clips.extend(strays)
        blocked = save()
        self.assertEqual((blocked["state"], blocked["not_clean"]["other"]), ("not_clean", 3))
        self.assertEqual(blocked["not_clean"]["bins"], [{"path": "MV Hub/Film/S/C1", "count": 3, "in_use": False, "mine": False}])  # 빈마다 한 줄
        for stray in strays:
            self.folder.clips.remove(stray)
        marked = FakeClip("")
        resolve_bridge.stamp_and_verify(marked, "g", "p")  # 표식은 있는데 경로가 빈 값 = 읽기 실패로 본다
        self.folder.clips.append(marked)
        self.assertEqual(save()["state"], "scan_failed")
        self.folder.clips.remove(marked)
        with mock.patch.object(self.folder, "GetClipList", return_value=None):
            self.assertEqual(save()["state"], "scan_failed")
        self.folder.clips.append(FakeClip(str(Path(self.tmp.name) / "nas.mp4")))
        with mock.patch.object(FakeClip, "GetClipProperty", return_value="dict 아님"):
            self.assertEqual(save()["state"], "scan_failed")
        other_project = FakeProject(self.pool)
        other_project.unique_id = "resolve-project-2"
        def switch(_root, _payload):
            self.manager.project = other_project  # 훑는 사이 사람이 프로젝트를 바꿨다
            return {"state": "clean"}
        saved = self.manager.saved
        with mock.patch.object(resolve_bridge, "_panel_save_scan", side_effect=switch):
            self.assertEqual(save()["state"], "project_changed")
        self.assertEqual(self.manager.saved, saved)

    def test_failure_inside_bins_helper_with_keep_current_is_not_ok(self):
        self.run_op("target", folder_path="S/C3")
        real = resolve_bridge._panel_walk
        def walk(folder, parts=()):
            if folder is not self.pool.root and len(parts) == 0 and self.bin("S", "C2") is not None:
                raise RuntimeError("트리 읽기 실패")
            return real(folder, parts)
        with mock.patch.object(resolve_bridge, "_panel_walk", side_effect=walk):
            result = self.run_op("target", folder_path="S", episode_path="S", create_paths=["S/C1", "S/C2", "S/C3"], keep_current=True)
        self.assertEqual((result["state"], result["ids_changed"]), ("unavailable", True))  # 트리 기록 리뷰 P3

    def test_stage_batch_same_path_imports_once_and_follows_leader(self):
        first, = self.videos("1")
        still = self.media / "s.png"
        still.write_bytes(b"image")
        middle = {"gen_id": "still", "path": str(still), "label": "still"}
        twin = {**first, "gen_id": "twin", "label": "twin"}
        result = self.run_op("stage", items=[first, middle, twin])  # 영상·스틸·영상 — 묶음이 달라도 같은 경로는 한 번
        self.assertEqual([row["state"] for row in result["items"]], ["staged", "staged", "same_file_exists"])
        self.assertEqual(self.pool.import_calls, [[first["path"]], [str(still)]])
        self.folder.clips.clear()
        with mock.patch.object(FakeClip, "SetThirdPartyMetadata", return_value=False):
            failed = self.run_op("stage", items=[first, twin])
        self.assertEqual([row["state"] for row in failed["items"]], ["import_failed", "import_failed"])  # 대표가 지워졌으면 둘째도 성공 아님
        self.pool.current = self.pool.root
        held = self.run_op("stage", items=[first, twin])
        self.assertEqual(([row["state"] for row in held["items"]], held["deferred"]), (["deferred", "deferred"], 2))


class FakeFolder:
    _next_id = 0

    def __init__(self, name: str):
        type(self)._next_id += 1
        self.unique_id = f"folder-{type(self)._next_id}"
        self.name = name
        self.children = []
        self.clips = []

    def GetName(self):
        return self.name

    def GetUniqueId(self):
        return self.unique_id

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

    def SetCurrentFolder(self, folder):
        self.current = folder
        return True

    def AddSubFolder(self, parent, name):
        folder = FakeFolder(name)
        parent.children.append(folder)
        return folder

    def _parent_of(self, target, parent=None):
        parent = parent or self.root
        if target in parent.children:
            return parent
        for child in parent.children:
            found = self._parent_of(target, child)
            if found:
                return found
        return None

    def MoveFolders(self, folders, target):
        raise AssertionError("안전한 정렬은 MoveFolders를 호출하면 안 됩니다")

    def MoveClips(self, clips, target):
        for clip in clips:
            source = self._folder_containing_clip(clip)
            if source is None:
                return False
            source.clips.remove(clip)
            target.clips.append(clip)
        return True

    def _folder_containing_clip(self, target, folder=None):
        folder = folder or self.root
        if target in folder.clips:
            return folder
        for child in folder.children:
            found = self._folder_containing_clip(target, child)
            if found:
                return found
        return None

    def DeleteFolders(self, folders):
        for folder in folders:
            parent = self._parent_of(folder)
            if parent is None or folder.children or folder.clips:
                return False
            parent.children.remove(folder)
        return True

    def DeleteClips(self, clips):
        for clip in clips:
            folder = self._folder_containing_clip(clip)
            if folder:
                folder.clips.remove(clip)
        return True

    def RefreshFolders(self):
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


class FakeProject:
    def __init__(self, media_pool):
        self.media_pool = media_pool
        self.unique_id = "resolve-project-1"

    def GetName(self):
        return "임시 테스트"

    def GetUniqueId(self):
        return self.unique_id

    def GetMediaPool(self):
        return self.media_pool


class FakeProjectManager:
    def __init__(self, project):
        self.project = project
        self.saved = 0
        self.save_result = True

    def GetCurrentProject(self):
        return self.project

    def SaveProject(self):
        self.saved += 1
        return self.save_result

    def ExportProject(self, _project_name, path, _with_stills):
        Path(path).parent.mkdir(parents=True, exist_ok=True)
        Path(path).write_bytes(b"fake resolve backup")
        return True


class FakeResolve:
    def __init__(self, project_manager):
        self.project_manager = project_manager
        self.page = "media"
        self.opened_pages = []

    def GetProjectManager(self):
        return self.project_manager

    def GetCurrentPage(self):
        return self.page

    def OpenPage(self, page):
        self.page = page
        self.opened_pages.append(page)
        return True


class NormalPathUncTests(unittest.TestCase):
    """Z:↔UNC 표기 통일 — Resolve 가 UNC 로 기록한 클립과 Z: 로 보낸 원본이 같은 정규형이어야
    dedupe 가 맞고, 성공한 가져오기가 실패·중복으로 보고되지 않는다."""

    def setUp(self):
        resolve_bridge._DRIVE_UNC_CACHE.clear()

    def tearDown(self):
        resolve_bridge._DRIVE_UNC_CACHE.clear()

    def test_mapped_drive_and_unc_normalize_to_same_path(self):
        # 실제 매핑이 있을 수 없는 드라이브 문자(Q:)를 쓴다 — 실존 매핑(Z: 등)은
        # Path.resolve 가 환경에 따라 먼저 실제 UNC 로 바꿔버려 테스트가 기계 의존이 된다.
        with mock.patch.object(
            resolve_bridge, "_drive_unc",
            side_effect=lambda d: r"\\nas\share" if d.lower() == "q:" else None,
        ):
            a = resolve_bridge._normal_path(r"Q:\renders\ep01\cut01.mp4")
            b = resolve_bridge._normal_path(r"\\NAS\share\renders\ep01\cut01.mp4")
        self.assertEqual(a, b)

    def test_local_drive_is_left_alone(self):
        with mock.patch.object(resolve_bridge, "_drive_unc", return_value=None):
            p = resolve_bridge._normal_path(r"D:\media\cut01.mp4")
        self.assertTrue(p.lower().startswith("d:"))


class ResolveBridgeTests(unittest.TestCase):
    def test_project_bin_selection_table(self):
        cases = [
            ("B", ["A"], [], None, False),
            ("B", ["A"], ["A"], "A", False),
            ("B", ["A"], ["B", "A"], "B", True),
            ("B", ["A", "C"], ["A", "C"], "ambiguous", False),
            ("A", ["A", "B"], ["A"], "A", False),
            ("한글/X", ["한글_x", "한글\\X"], ["한글_x"], "한글_x", False),
            ("B", ["A"], ["B", "b"], "ambiguous", False),
            ("B", ["A"], ["A", "a"], "ambiguous", False),
        ]
        for current, aliases, existing, expected, warned in cases:
            with self.subTest(current=current, existing=existing):
                root, hub = FakeFolder("Master"), FakeFolder("MV Hub")
                root.children = [hub]
                hub.children = [FakeFolder(name) for name in existing]
                manifest = {"project_name": current, "project_former_names": aliases}
                if expected == "ambiguous":
                    with self.assertRaises(resolve_bridge.ResolveBridgeError) as raised:
                        resolve_bridge._select_project_bin(root, manifest)
                    self.assertEqual(raised.exception.code, "project_bin_ambiguous")
                else:
                    folder, label, warnings = resolve_bridge._select_project_bin(root, manifest)
                    self.assertEqual(folder.name if folder else None, expected)
                    self.assertEqual(bool(warnings), warned)
                    if folder:
                        self.assertEqual(label, folder.name)

    def test_renamed_project_reuses_original_bin_and_clips(self):
        manifest = self._manifest()
        original = import_manifest_to_current_project(manifest, resolve=self.resolve)
        old_bin = self.pool.root.children[0].children[0]
        manifest.update(project_name="새 이름", project_former_names=[manifest["project_name"]])
        with mock.patch.object(self.pool, "AddSubFolder", side_effect=AssertionError("new bin")), \
                mock.patch.object(resolve_bridge, "_reconcile_folder_tree", wraps=resolve_bridge._reconcile_folder_tree) as reorder:
            again = import_manifest_to_current_project(manifest, resolve=self.resolve)
        self.assertEqual(reorder.call_args.kwargs["project_label"], old_bin.name)
        self.assertIs(reorder.call_args.args[5], old_bin)
        self.assertEqual((again["status"], again["imported"], again["skipped"]), ("complete", 0, 2))
        self.assertEqual(again["project_bin_id"], original["project_bin_id"])
        self.assertEqual(again["target_root"], "MV Hub/" + old_bin.name)
        self.assertIs(self.pool.root.children[0].children[0], old_bin)

    def test_ambiguous_or_unreadable_project_bins_never_mutate(self):
        manifest = self._manifest()
        manifest.update(project_name="New", project_former_names=["Old", "Older"])
        hub = self.pool.AddSubFolder(self.pool.root, "MV Hub")
        hub.children = [FakeFolder("Old"), FakeFolder("Older")]
        for read in (None, mock.Mock(side_effect=RuntimeError("offline")), mock.Mock(return_value=None)):
            with self.subTest(read=read), mock.patch.object(self.pool, "SetCurrentFolder") as select, \
                    mock.patch.object(self.pool, "AddSubFolder") as add, mock.patch.object(self.pool, "ImportMedia") as imports, \
                    mock.patch.object(resolve_bridge, "_settle_recovery_record") as recovery:
                with mock.patch.object(hub, "GetSubFolderList", read or hub.GetSubFolderList):
                    result = import_manifest_to_current_project(manifest, resolve=self.resolve)
                self.assertEqual(result["status"], "unavailable")
                if read is None:
                    self.assertEqual(result["error_code"], "project_bin_ambiguous")
                for call in (select, add, imports, recovery):
                    call.assert_not_called()

    def test_old_recovery_record_blocks_before_any_resolve_mutation(self):
        manifest = self._manifest()
        manifest.update(project_name="New", project_former_names=["Old"])
        folder = Path(manifest["manifest_root"]) / ".mvhub" / "resolve-recovery"
        folder.mkdir(parents=True)
        record = resolve_bridge._recovery_record_path(folder, self.manager.project.unique_id, ("mv hub", "old"))
        record.write_text("{}")
        for existing in ([], ["Old"], ["New", "Old"]):
            with self.subTest(existing=existing):
                hub = FakeFolder("MV Hub")
                hub.children = [FakeFolder(name) for name in existing]
                self.pool.root.children = [hub]
                with mock.patch.object(self.pool, "SetCurrentFolder") as select, mock.patch.object(self.pool, "AddSubFolder") as add, \
                        mock.patch.object(resolve_bridge.os, "scandir", wraps=os.scandir) as scan:
                    result = import_manifest_to_current_project(manifest, resolve=self.resolve)
                self.assertEqual(result["error_code"], "rebuild_recovery_pending")
                self.assertEqual(scan.call_count, 1)
                select.assert_not_called()
                add.assert_not_called()
                self.assertEqual(record.read_text(), "{}")

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.pool = FakeMediaPool()
        self.original_folder = FakeFolder("사용자 폴더")
        self.pool.current = self.original_folder
        self.manager = FakeProjectManager(FakeProject(self.pool))
        self.resolve = FakeResolve(self.manager)

    def tearDown(self):
        self.tmp.cleanup()

    def _manifest(self):
        items = []
        for index, folder in enumerate(("ep001/c0010", "ep001/c0020"), 1):
            source = self.root / f"source-{index}.mp4"
            source.write_bytes(f"video-{index}".encode())
            items.append(
                {
                    "generation_id": f"g{index}",
                    "folder_path": folder,
                    "local_path": str(source),
                    "status": "downloaded",
                }
            )
        return {
            "project_id": "p1",
            "project_name": "프로젝트/테스트",
            "manifest_root": str(self.root / "@davinci"),
            "folder_catalog_path": str(
                self.root / "@davinci" / ".mvhub" / "folder-catalog.json"
            ),
            "folder_paths": [item["folder_path"] for item in items],
            "items": items,
        }

    @staticmethod
    def _child(folder, name):
        return next(child for child in folder.children if child.name == name)

    def _asset_manifest(self, *folders):
        items = []
        for index, folder in enumerate(folders or ("",)):
            path = self.root / f"asset-{index}.png"
            path.write_bytes(b"image")
            items.append({"generation_id": "", "folder_path": folder, "local_path": str(path), "status": "skipped"})
        return {
            "format": "mvhub.resolve-asset-transfer", "version": 1, "project_id": "",
            "project_name": "소스", "project_former_names": [],
            "manifest_root": str(self.root / "data" / "resolve-asset-transfers"),
            "resolve_target": {"project_id": "resolve-project-1", "project_name": "임시 테스트"},
            "items": items,
        }

    def test_asset_folder_aliases_stop_before_mutation(self):
        for pair in ((".ref", "ref"), (".ref/a", "ref/b"), ("A", "a"), ("é", "e\u0301")):
            result = import_manifest_to_current_project(self._asset_manifest(*pair), resolve=self.resolve)
            self.assertEqual(result["error_code"], "asset_bin_collision")
            self.assertFalse(self.pool.root.children)
        result = import_manifest_to_current_project(self._asset_manifest(".ref", ".ref"), resolve=self.resolve)
        self.assertEqual([row["media_pool_path"] for row in result["items"]], ["MV Hub 어셋/소스/ref"] * 2)

    def _asset_source_manifest(self, folder, name, root=None):
        path = (root or self.root) / folder / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(b"image")
        manifest = self._asset_manifest(folder)
        manifest["items"][0]["local_path"] = str(path)
        return manifest

    def test_asset_existing_bin_rejects_different_source_folder(self):
        for first, second in (("ref", ".ref"), (".art/ref", "art/ref"),
                              (".photos", "photos/sub"), ("a/.more", "a/more/sub/deep"),
                              (".ref/sub", "ref"), ("ref", ".ref/sub"), (".ref/x/y", "ref"),
                              ("top/.ref/x/y", "top/ref/other")):
            with self.subTest(first=first):
                pool = FakeMediaPool()
                resolve = FakeResolve(FakeProjectManager(FakeProject(pool)))

                def send(folder, name):
                    return import_manifest_to_current_project(self._asset_source_manifest(folder, name), resolve=resolve)

                self.assertEqual(send(first, "a.png")["status"], "complete")
                self.assertEqual(send(first, "again.png")["status"], "complete")
                with mock.patch.object(pool, "ImportMedia", wraps=pool.ImportMedia) as send_media, \
                        mock.patch.object(pool, "AddSubFolder", wraps=pool.AddSubFolder) as add:
                    result = send(second, "b.png")
                self.assertEqual(result["error_code"], "asset_bin_collision")
                send_media.assert_not_called()
                add.assert_not_called()

    def test_asset_descendant_identity_allows_same_folder_and_none_lists(self):
        first = self._asset_source_manifest(".ref/sub", "a.png")
        self.assertEqual(import_manifest_to_current_project(first, resolve=self.resolve)["status"], "complete")
        second = self._asset_source_manifest(".ref", "b.png")
        with mock.patch.object(FakeFolder, "GetSubFolderList", lambda folder: folder.children or None), \
                mock.patch.object(FakeFolder, "GetClipList", lambda folder: folder.clips or None), \
                mock.patch.object(self.pool, "AddSubFolder") as add:
            result = import_manifest_to_current_project(second, resolve=self.resolve)
        self.assertEqual((result["status"], result["imported"]), ("complete", 1))
        add.assert_not_called()

    def test_asset_descendant_from_another_project_is_not_collision_evidence(self):
        first = self._asset_source_manifest(".ref/sub", "a.png", self.root / "other")
        self.assertEqual(import_manifest_to_current_project(first, resolve=self.resolve)["status"], "complete")
        second = self._asset_source_manifest("ref", "b.png")
        self.assertEqual(import_manifest_to_current_project(second, resolve=self.resolve)["status"], "complete")

    def test_asset_duplicate_siblings_stop_before_mutation_even_if_order_scan_misses_them(self):
        manifest = self._asset_source_manifest("top/ref", "a.png")
        hub = self.pool.AddSubFolder(self.pool.root, "MV Hub 어셋")
        project = self.pool.AddSubFolder(hub, "소스")
        top = self.pool.AddSubFolder(project, "top")
        first = self.pool.AddSubFolder(top, "Ref")
        self.pool.AddSubFolder(top, "ref")
        first.clips.append(FakeClip(manifest["items"][0]["local_path"]))
        self.pool.current = self.pool.root

        # 사전 검사와 대상 선택은 두 빈을 보고, 그 사이 정렬 검사만 빈 목록을 받는다.
        reads = iter([top.children, None])
        with mock.patch.object(top, "GetSubFolderList", side_effect=lambda: next(reads, top.children)), \
                mock.patch.object(self.pool, "AddSubFolder", wraps=self.pool.AddSubFolder) as add, \
                mock.patch.object(self.pool, "SetCurrentFolder", wraps=self.pool.SetCurrentFolder) as select:
            result = import_manifest_to_current_project(manifest, resolve=self.resolve)
        self.assertEqual(self.pool.import_calls, [])
        self.assertEqual((result["status"], result["error_code"]), ("unavailable", "asset_bin_collision"))
        add.assert_not_called()
        select.assert_not_called()
        self.assertEqual(self.manager.saved, 0)

    def test_asset_preflight_reuses_clip_paths_across_parent_and_child_targets(self):
        manifest = self._asset_manifest("ref", "ref/sub", "ref/other")
        self.assertEqual(import_manifest_to_current_project(manifest, resolve=self.resolve)["imported"], 3)
        project = self._child(self._child(self.pool.root, "MV Hub 어셋"), "소스")
        parent = self._child(project, "ref")
        existing = [folder.clips[0] for folder in (parent, *parent.children)]
        new = self._asset_source_manifest("ref/sub", "new.png")
        new["items"].extend(manifest["items"][:2])
        with mock.patch.object(FakeClip, "GetClipProperty", autospec=True, side_effect=FakeClip.GetClipProperty) as read:
            result = import_manifest_to_current_project(new, resolve=self.resolve)
        self.assertEqual((result["status"], result["imported"], result["skipped"]), ("complete", 1, 2))
        self.assertCountEqual([call.args[0] for call in read.call_args_list],
                              [*existing, self._child(parent, "sub").clips[-1]])

    def test_asset_descendant_scan_limits_stop_before_mutation(self):
        first = self._asset_source_manifest("ref/sub", "a.png")
        self.assertEqual(import_manifest_to_current_project(first, resolve=self.resolve)["status"], "complete")
        second = self._asset_source_manifest("ref/new", "b.png")
        for limit, value in (("_ASSET_SCAN_MAX_DEPTH", 1), ("_ASSET_SCAN_MAX_ITEMS", 2)):
            with self.subTest(limit=limit), mock.patch.object(resolve_bridge, limit, value), \
                    mock.patch.object(self.pool, "AddSubFolder") as add, mock.patch.object(self.pool, "ImportMedia") as send:
                result = import_manifest_to_current_project(second, resolve=self.resolve)
                self.assertEqual(result["error_code"], "api_unavailable")
                add.assert_not_called()
                send.assert_not_called()

    def test_existing_asset_collision_precedes_reordering_other_folders(self):
        first = self._asset_manifest("ref")
        second = self._asset_manifest(".ref", "a")
        for item in (first["items"][0], second["items"][0]):
            path = self.root / item["folder_path"] / "one.png"
            path.parent.mkdir()
            path.write_bytes(b"image")
            item["local_path"] = str(path)
        self.assertEqual(import_manifest_to_current_project(first, resolve=self.resolve)["status"], "complete")
        with mock.patch.object(self.pool, "AddSubFolder", wraps=self.pool.AddSubFolder) as add:
            result = import_manifest_to_current_project(second, resolve=self.resolve)
        self.assertEqual(result["error_code"], "asset_bin_collision")
        add.assert_not_called()

    def test_import_accepts_none_for_empty_bin_lists(self):
        unrelated = self.pool.AddSubFolder(self.pool.root, "other")
        self.pool.current = self.pool.AddSubFolder(self.pool.root, "selected")
        with mock.patch.object(FakeFolder, "GetSubFolderList", lambda folder: folder.children or None), \
                mock.patch.object(FakeFolder, "GetClipList", lambda folder: folder.clips or None):
            result = import_manifest_to_current_project(self._manifest(), resolve=self.resolve)
        self.assertEqual((result["status"], result["imported"]), ("complete", 2))
        self.assertFalse(unrelated.children)
        self.assertEqual(self.pool.current.name, "selected")

    def test_unknown_after_rebuild_keeps_backup_path(self):
        first, second = self._reorder_manifests()
        import_manifest_to_current_project(first, resolve=self.resolve)
        with mock.patch.object(resolve_bridge, "_clips_by_path", side_effect=resolve_bridge._Unknown("offline")):
            result = import_manifest_to_current_project(second, resolve=self.resolve)
        self.assertEqual(result["error_code"], "api_unavailable")
        self.assertTrue(Path(result["folder_order_backup"]).is_file())

    def test_asset_long_path_checks_only_use_extended_form(self):
        if os.name != "nt":
            self.skipTest("Windows")
        for prefix in ("D:\\", "\\\\host.invalid\\share\\"):
            manifest = self._asset_manifest("a")
            source = prefix + "deep\\" * 58 + "image.png"
            manifest["items"][0]["local_path"] = source
            seen = []
            stat = Path.stat
            info = stat(self.root / "asset-0.png")
            def checked(path, *args, **kwargs):
                if str(path).endswith("image.png"):
                    seen.append(str(path))
                    return info
                return stat(path, *args, **kwargs)
            with mock.patch.object(Path, "stat", checked), mock.patch.object(resolve_bridge, "_normal_path", str):
                result = import_manifest_to_current_project(manifest, resolve=self.resolve)
            self.assertEqual(result["imported"], 1)
            from app.services.path_safety import extended_path
            self.assertEqual(seen, [str(extended_path(Path(source)))] * 2)
            self.assertEqual(result["items"][0]["local_path"], source)
            self.assertIn(source, str(self.pool.import_calls[-1]).replace("\\\\", "\\"))

    def test_asset_bins_are_separate_reused_and_never_stamped(self):
        for name in ("소스", "어셋"):
            generated = {**self._manifest(), "project_name": name}
            result = import_manifest_to_current_project(generated, resolve=self.resolve)
            self.assertEqual(result["target_root"], f"MV Hub/{name}")
        manifest = self._asset_manifest("", "폴더/컷")
        with mock.patch.object(FakeClip, "SetThirdPartyMetadata") as stamp:
            first = import_manifest_to_current_project(manifest, resolve=self.resolve)
            self.assertEqual((first["status"], first["imported"]), ("complete", 2))
            self.assertEqual(first["target_root"], "MV Hub 어셋/소스")
            self.assertEqual(first["items"][1]["media_pool_path"], "MV Hub 어셋/소스/폴더/컷")
            saved = self.manager.saved
            with mock.patch.object(self.pool, "AddSubFolder") as add, mock.patch.object(self.pool, "ImportMedia") as send:
                again = import_manifest_to_current_project(manifest, resolve=self.resolve)
            self.assertEqual((again["project_bin_id"], again["skipped"]), (first["project_bin_id"], 2))
            self.assertEqual(saved + 1, self.manager.saved)
            stamp.assert_not_called()
            add.assert_not_called()
            send.assert_not_called()
        self.assertEqual([f.name for f in self.pool.root.children], ["MV Hub", "MV Hub 어셋"])
        self.assertEqual([f.name for f in self._child(self.pool.root, "MV Hub").children], ["소스", "어셋"])

    def test_asset_reorder_backup_and_pending_record_use_asset_root(self):
        self.pool = MovingMediaPool()
        self.manager.project.media_pool = self.pool
        self.resolve.GetVersion = lambda: [21, 1, 1, 10, ""]
        manifest = self._asset_manifest("c20", "c10")
        first, second = ({**manifest, "items": [item]} for item in manifest["items"])
        self.assertEqual(import_manifest_to_current_project(first, resolve=self.resolve)["status"], "complete")

        def crash(folders, target):
            self.pool.do_move(folders, target)
            raise Crash()

        self.pool.fail[1] = crash
        with self.assertRaises(Crash):
            import_manifest_to_current_project(second, resolve=self.resolve)
        local = Path(manifest["manifest_root"]) / ".mvhub"
        backup, = self.root.rglob("*.drp")
        self.assertEqual(backup.parent, local / "resolve-backups")
        record, = self.root.rglob("*.json")
        self.assertEqual(record.parent, local / "resolve-recovery")
        self.assertEqual(json.loads(record.read_text(encoding="utf-8"))["managed_identity"], ["mv hub 어셋", "소스"])
        with mock.patch.object(self.pool, "SetCurrentFolder") as select:
            result = import_manifest_to_current_project(second, resolve=self.resolve)
        self.assertEqual(result["error_code"], "rebuild_recovery_pending")
        self.assertEqual(len(self.pool.import_calls), 1)
        select.assert_not_called()

    def test_asset_backup_failure_keeps_existing_partial_or_failed_verdict(self):
        manifest = self._asset_manifest("c30", "c20", "c10")
        first, second, third = ({**manifest, "items": [item]} for item in manifest["items"])
        import_manifest_to_current_project(first, resolve=self.resolve)
        with mock.patch.object(self.manager, "ExportProject", return_value=False):
            partial = import_manifest_to_current_project(second, resolve=self.resolve)
            with mock.patch.object(self.pool, "ImportMedia", return_value=[]), \
                    mock.patch.object(resolve_bridge, "_MEDIA_IMPORT_RETRY_DELAY_SECONDS", 0):
                failed = import_manifest_to_current_project(third, resolve=self.resolve)
        self.assertEqual((partial["status"], partial["imported"]), ("partial", 1))
        self.assertEqual((failed["status"], failed["error_count"]), ("failed", 1))
        for result in (partial, failed):
            self.assertIn("백업", result["error"])

    def test_asset_changed_before_start_never_selects_or_writes(self):
        manifest = self._asset_manifest()
        manifest["resolve_target"]["project_id"] = "elsewhere"
        with mock.patch.object(self.pool, "SetCurrentFolder") as select:
            result = import_manifest_to_current_project(manifest, resolve=self.resolve)
        self.assertEqual(result["error_code"], "project_changed")
        self.assertEqual((self.pool.root.children, self.pool.import_calls, self.manager.saved), ([], [], 0))
        select.assert_not_called()

    def test_asset_id_only_requires_readable_current_id(self):
        manifest = self._asset_manifest()
        manifest["resolve_target"]["project_name"] = ""
        self.manager.project.unique_id = ""
        result = import_manifest_to_current_project(manifest, resolve=self.resolve)
        self.assertEqual(result["error_code"], "project_changed")
        self.assertEqual((self.pool.root.children, self.manager.saved), ([], 0))

    def test_asset_switch_during_subfolder_lookup_never_creates_it(self):
        with mock.patch.object(resolve_bridge, "_find_subfolder", wraps=resolve_bridge._find_subfolder):
            other = self._switch_after(resolve_bridge, "_find_subfolder", nth=3)
            result = import_manifest_to_current_project(self._asset_manifest("컷"), resolve=self.resolve)
        self._assert_stopped_without_touching(result, other, saved=0)
        project = self._child(self._child(self.pool.root, "MV Hub 어셋"), "소스")
        self.assertEqual(project.children, [])

    def test_asset_switch_after_first_hub_stops_before_project_bin(self):
        other = self._switch_after(self.pool, "AddSubFolder")
        with mock.patch.object(self.pool, "SetCurrentFolder") as select:
            result = import_manifest_to_current_project(self._asset_manifest(), resolve=self.resolve)
        self._assert_stopped_without_touching(result, other, saved=0)
        self.assertEqual(self.calls, ["AddSubFolder"])
        self.assertEqual(self._child(self.pool.root, "MV Hub 어셋").children, [])
        select.assert_not_called()

    def test_asset_switch_after_select_stops_before_import(self):
        other = self._switch_after(self.pool, "SetCurrentFolder")
        result = import_manifest_to_current_project(self._asset_manifest(), resolve=self.resolve)
        self._assert_stopped_without_touching(result, other, saved=0)
        self.assertEqual(self.calls, ["SetCurrentFolder"])
        self.assertEqual(self.pool.import_calls, [])

    def test_asset_switch_between_stills_in_one_batch(self):
        other = self._switch_after(self.pool, "ImportMedia")
        result = import_manifest_to_current_project(self._asset_manifest("", ""), resolve=self.resolve)
        self._assert_stopped_without_touching(result, other, saved=0)
        self.assertEqual(len(self.pool.import_calls), 1)

    def test_asset_switch_before_retry_does_not_select_or_import_again(self):
        with mock.patch.object(self.pool, "ImportMedia", return_value=[]) as send, \
                mock.patch.object(self.pool, "SetCurrentFolder", wraps=self.pool.SetCurrentFolder) as select, \
                mock.patch.object(resolve_bridge.time, "sleep", return_value=None):
            other = self._switch_after(resolve_bridge.time, "sleep")
            result = import_manifest_to_current_project(self._asset_manifest(), resolve=self.resolve)
        self._assert_stopped_without_touching(result, other, saved=0)
        self.assertEqual((select.call_count, send.call_count), (1, 1))

    def test_import_creates_hierarchy_saves_and_restores_current_folder(self):
        result = import_manifest_to_current_project(
            self._manifest(), resolve=self.resolve
        )

        self.assertEqual(result["status"], "complete")
        self.assertEqual((result["imported"], result["skipped"]), (2, 0))
        managed = self._child(self.pool.root, "MV Hub")
        project = self._child(managed, "프로젝트_테스트")
        episode = self._child(project, "ep001")
        self.assertEqual(len(self._child(episode, "c0010").clips), 1)
        self.assertEqual(len(self._child(episode, "c0020").clips), 1)
        first_clip = self._child(episode, "c0010").clips[0]
        self.assertEqual(
            resolve_bridge.parse_mvhub_clip_metadata(
                first_clip.GetThirdPartyMetadata(resolve_bridge.MVHUB_METADATA_KEY)
            ),
            {"generation_id": "g1", "project_id": "p1"},
        )
        self.assertIs(self.pool.current, self.original_folder)
        self.assertEqual(self.manager.saved, 1)

    def test_new_and_reused_stamps_update_but_never_erase_job(self):
        manifest = self._manifest()
        manifest["items"][0]["job_id"] = "job"
        import_manifest_to_current_project(manifest, resolve=self.resolve)
        project = self._child(self._child(self.pool.root, "MV Hub"), "프로젝트_테스트")
        clip = self._child(self._child(project, "ep001"), "c0010").clips[0]
        self.assertEqual(resolve_bridge._panel_raw_mark(clip)["job_id"], "job")
        manifest["items"][0]["job_id"] = "new"
        import_manifest_to_current_project(manifest, resolve=self.resolve)
        del manifest["items"][0]["job_id"]
        import_manifest_to_current_project(manifest, resolve=self.resolve)
        self.assertEqual(resolve_bridge.parse_mvhub_clip_metadata(clip.GetThirdPartyMetadata(
            resolve_bridge.MVHUB_METADATA_KEY))["job_id"], "new")
        self.assertEqual(self.manager.saved, 3)

    def test_repeated_import_skips_existing_file_and_saves_again(self):
        manifest = self._manifest()
        first = import_manifest_to_current_project(manifest, resolve=self.resolve)
        second = import_manifest_to_current_project(manifest, resolve=self.resolve)

        self.assertEqual(first["imported"], 2)
        self.assertEqual((second["imported"], second["skipped"]), (0, 2))
        self.assertEqual(self.manager.saved, 2)

    def test_skipped_retry_checks_current_project_before_saving(self):
        manifest = self._manifest()
        import_manifest_to_current_project(manifest, resolve=self.resolve)
        project = self._child(self._child(self.pool.root, "MV Hub"), "프로젝트_테스트")
        clip = self._child(self._child(project, "ep001"), "c0020").clips[0]
        other = self._switch_after(clip, "GetThirdPartyMetadata")
        retry = import_manifest_to_current_project(manifest, resolve=self.resolve)
        self._assert_stopped_without_touching(retry, other, saved=1)

    def test_unconfirmed_save_stays_partial_on_skipped_retry_until_saved(self):
        manifest = self._manifest()
        with mock.patch.object(self.manager, "SaveProject", side_effect=[False, RuntimeError("save"), True]) as save:
            first = import_manifest_to_current_project(manifest, resolve=self.resolve)
            self.assertEqual((first["status"], first["error_code"]), ("partial", "api_unavailable"))
            self.assertIs(first.get("save_unconfirmed"), True)
            manifest["resolve_import"] = dict(first, error="changed text")
            retry = import_manifest_to_current_project(manifest, resolve=self.resolve)
            self.assertEqual((retry["status"], retry["skipped"], retry["error_code"]), ("partial", 2, "api_unavailable"))
            self.assertIs(retry.get("save_unconfirmed"), True)
            manifest["resolve_import"] = retry
            final = import_manifest_to_current_project(manifest, resolve=self.resolve)
            self.assertEqual((final["status"], final["skipped"]), ("complete", 2))
            self.assertFalse(final.get("save_unconfirmed"))
            self.assertEqual(save.call_count, 3)

    def test_skipped_retry_distinguishes_menu_save_failure_from_other_api_errors(self):
        manifest = self._manifest()
        import_manifest_to_current_project(manifest, resolve=self.resolve)
        self.manager.save_result = False
        manifest["resolve_import"] = {"status": "failed", "error_code": "save_failed"}
        retry = import_manifest_to_current_project(manifest, resolve=self.resolve)
        self.assertEqual(retry["status"], "partial")
        manifest["resolve_import"] = {"status": "partial", "error_code": "api_unavailable", "error": retry["error"]}
        result = import_manifest_to_current_project(manifest, resolve=self.resolve)
        self.assertEqual((result["status"], result["warnings"]), ("complete", ["Resolve 프로젝트 저장 확인 실패"]))

    def test_save_warning_on_existing_assets_and_timeline_does_not_block(self):
        from app.services import resolve_timeline_worker

        assets, manifest = self._asset_manifest(), self._manifest()
        for source in (assets, manifest):
            self.assertEqual(import_manifest_to_current_project(source, resolve=self.resolve)["status"], "complete")
        with (
            mock.patch.object(self.manager, "SaveProject", side_effect=[False, RuntimeError("save")]) as save,
            mock.patch.object(resolve_bridge, "_connect_resolve", return_value=self.resolve),
            mock.patch.object(resolve_timeline_worker, "transfer_lease"),
            mock.patch.object(resolve_timeline_worker, "build_timeline", return_value={"status": "complete"}) as build,
        ):
            asset_result = import_manifest_to_current_project(assets, resolve=self.resolve)
            timeline = resolve_timeline_worker.run({"manifest": manifest, "timeline": {}})
        for result in (asset_result, timeline["import"]):
            self.assertEqual((result["status"], result["imported"]), ("complete", 0))
            self.assertEqual(result["warnings"], ["Resolve 프로젝트 저장 확인 실패"])
        self.assertEqual(save.call_count, 2)
        build.assert_called_once()
        self.assertEqual(timeline["timeline"]["status"], "complete")

    def test_repeated_import_backfills_missing_metadata_and_saves_once(self):
        manifest = self._manifest()
        import_manifest_to_current_project(manifest, resolve=self.resolve)
        managed = self._child(self.pool.root, "MV Hub")
        project = self._child(managed, "프로젝트_테스트")
        episode = self._child(project, "ep001")
        self._child(episode, "c0010").clips[0].third_party_metadata.clear()

        result = import_manifest_to_current_project(manifest, resolve=self.resolve)

        self.assertEqual((result["imported"], result["skipped"]), (0, 2))
        self.assertEqual(self.manager.saved, 2)

    def test_metadata_only_save_failure_does_not_fail_import(self):
        manifest = self._manifest()
        import_manifest_to_current_project(manifest, resolve=self.resolve)
        managed = self._child(self.pool.root, "MV Hub")
        project = self._child(managed, "프로젝트_테스트")
        episode = self._child(project, "ep001")
        self._child(episode, "c0010").clips[0].third_party_metadata.clear()
        self.manager.save_result = False

        result = import_manifest_to_current_project(manifest, resolve=self.resolve)

        self.assertEqual(result["status"], "complete")
        self.assertEqual(result["error_count"], 0)
        self.assertTrue(result.get("warnings"))

    def test_same_bin_files_are_imported_in_one_batch(self):
        manifest = self._manifest()
        manifest["items"][1]["folder_path"] = "ep001/c0010"

        result = import_manifest_to_current_project(manifest, resolve=self.resolve)

        self.assertEqual(result["status"], "complete")
        self.assertEqual(len(self.pool.import_calls), 1)
        self.assertEqual(len(self.pool.import_calls[0]), 2)

    def test_still_images_are_imported_one_path_per_call(self):
        """스틸은 한 호출에 하나씩 — 번호만 다른 이미지를 함께 넣으면 Resolve 가
        이미지 시퀀스로 합쳐 클립 하나([00-01])로 만든다.
        (가짜 Resolve 엔 시퀀스 인식이 없으니 여기서 보는 건 호출 쪼개기뿐이다.)"""
        manifest = self._manifest()
        manifest["items"][1]["folder_path"] = "ep001/c0010"
        for index, item in enumerate(manifest["items"], 1):
            still = self.root / f"still-{index}.png"
            still.write_bytes(f"png-{index}".encode())
            item["local_path"] = str(still)

        result = import_manifest_to_current_project(manifest, resolve=self.resolve)

        self.assertEqual(result["imported"], 2)
        self.assertEqual([len(call) for call in self.pool.import_calls], [1, 1])

    def test_one_failing_still_does_not_block_the_rest(self):
        """스틸 한 건이 예외를 내도 뒤 항목은 계속 넣는다 — 루프를 끊으면 호출조차
        안 된 채 전부 실패로 집계된다(코덱스 리뷰)."""
        manifest = self._manifest()
        manifest["items"][1]["folder_path"] = "ep001/c0010"
        stills = []
        for index, item in enumerate(manifest["items"], 1):
            still = self.root / f"still-{index}.png"
            still.write_bytes(f"png-{index}".encode())
            item["local_path"] = str(still)
            stills.append(str(still))

        original = self.pool.ImportMedia

        def fail_first(paths):
            if str(paths[0]) == stills[0]:
                raise RuntimeError("Resolve 일시 오류")
            return original(paths)

        self.pool.ImportMedia = fail_first
        result = import_manifest_to_current_project(manifest, resolve=self.resolve)

        # 두 번째 스틸은 들어갔고, 첫 번째만 실패로 남는다(재시도 포함).
        self.assertEqual(result["imported"], 1)
        self.assertEqual(result["error_count"], 1)
        self.assertEqual(result["status"], "partial")

    def test_videos_are_still_imported_in_one_call(self):
        """영상은 시퀀스로 합쳐질 일이 없어 종전대로 묶어 넣는다(대량 전송 성능)."""
        manifest = self._manifest()  # 원본은 .mp4 다
        manifest["items"][1]["folder_path"] = "ep001/c0010"

        result = import_manifest_to_current_project(manifest, resolve=self.resolve)

        self.assertEqual(result["imported"], 2)
        self.assertEqual([len(call) for call in self.pool.import_calls], [2])

    def test_large_same_bin_import_is_chunked(self):
        manifest = self._manifest()
        template = manifest["items"][0]
        items = []
        for index in range(105):
            source = self.root / f"bulk-{index}.mp4"
            source.write_bytes(f"video-{index}".encode())
            items.append(
                {
                    **template,
                    "generation_id": f"bulk-{index}",
                    "folder_path": "ep001/c0010",
                    "local_path": str(source),
                }
            )
        manifest["items"] = items

        with mock.patch.object(resolve_bridge, "_MEDIA_IMPORT_BATCH_SIZE", 50):
            result = import_manifest_to_current_project(manifest, resolve=self.resolve)

        self.assertEqual(result["imported"], 105)
        self.assertEqual([len(call) for call in self.pool.import_calls], [50, 50, 5])

    def test_returned_clips_survive_unreadable_bin_and_only_missing_items_retry(self):
        manifest = self._manifest()
        first, second = manifest["items"]
        second["folder_path"] = first["folder_path"]
        original = self.pool.ImportMedia
        returned = []

        def import_one(paths):
            clips = original(paths[:1])
            returned.extend(clips)
            return clips

        with mock.patch.object(self.pool, "ImportMedia", side_effect=import_one) as send, \
                mock.patch.object(FakeFolder, "GetClipList", return_value=None), \
                mock.patch.object(resolve_bridge, "_MEDIA_IMPORT_RETRY_DELAY_SECONDS", 0):
            result = import_manifest_to_current_project(manifest, resolve=self.resolve)

        self.assertEqual(send.call_args_list, [mock.call([first["local_path"], second["local_path"]]),
                                              mock.call([second["local_path"]])])
        self.assertEqual((result["status"], result["imported"], result["error_count"]), ("complete", 2, 0))
        self.assertEqual([resolve_bridge.parse_mvhub_clip_metadata(
            clip.GetThirdPartyMetadata(resolve_bridge.MVHUB_METADATA_KEY)
        )["generation_id"] for clip in returned], ["g1", "g2"])

    def test_missing_batch_items_are_retried_once(self):
        manifest = self._manifest()
        manifest["items"][1]["folder_path"] = "ep001/c0010"
        original_import = self.pool.ImportMedia
        attempts = 0

        def flaky_import(paths):
            nonlocal attempts
            attempts += 1
            if attempts == 1:
                self.pool.import_calls.append(list(paths))
                return []
            return original_import(paths)

        self.pool.ImportMedia = flaky_import
        with mock.patch.object(resolve_bridge, "_MEDIA_IMPORT_RETRY_DELAY_SECONDS", 0):
            result = import_manifest_to_current_project(manifest, resolve=self.resolve)

        self.assertEqual(result["status"], "complete")
        self.assertEqual((result["imported"], attempts), (2, 2))

    def test_connect_retries_transient_script_server_failure(self):
        expected = object()

        class FakeModule:
            def __init__(self):
                self.calls = 0

            def scriptapp(self, _name):
                self.calls += 1
                return expected if self.calls == 2 else None

        module = FakeModule()
        with (
            mock.patch.object(resolve_bridge.importlib, "import_module", return_value=module),
            mock.patch.object(resolve_bridge, "_CONNECT_ATTEMPTS", 3),
            mock.patch.object(resolve_bridge, "_CONNECT_RETRY_DELAY_SECONDS", 0),
        ):
            connected = resolve_bridge._connect_resolve()

        self.assertIs(connected, expected)
        self.assertEqual(module.calls, 2)

    def test_api_path_accepts_official_root_or_modules_directory(self):
        api_root = self.root / "Developer" / "Scripting"
        modules = api_root / "Modules"
        modules.mkdir(parents=True)
        (modules / "DaVinciResolveScript.py").write_text("# api", encoding="utf-8")

        with mock.patch.dict(
            resolve_bridge.os.environ,
            {"CONTENT_HUB_RESOLVE_SCRIPT_API": str(api_root)},
            clear=False,
        ):
            found, _library = resolve_bridge._prepare_resolve_api()

        self.assertIn(modules, found)

    def test_running_resolve_connection_failure_explains_local_setting(self):
        class DisconnectedModule:
            @staticmethod
            def scriptapp(_name):
                return None

        with (
            mock.patch.object(
                resolve_bridge.importlib,
                "import_module",
                return_value=DisconnectedModule(),
            ),
            mock.patch.object(resolve_bridge, "_resolve_process_running", return_value=True),
            mock.patch.object(resolve_bridge, "_CONNECT_ATTEMPTS", 1),
        ):
            with self.assertRaises(resolve_bridge.ResolveBridgeError) as raised:
                resolve_bridge._connect_resolve()

        self.assertEqual(raised.exception.code, "api_unavailable")
        self.assertIn("External scripting using", str(raised.exception))
        self.assertIn("Local", str(raised.exception))

    def test_fusionscript_init_failure_explains_python_incompatibility(self):
        # DaVinciResolveScript 임포트 중 fusionscript.dll(C 확장) 초기화가 SystemError로
        # 실패하면(파이썬 버전 비호환), 날것의 영어 대신 원인·해결을 한국어로 안내해야 한다.
        def raise_system_error(_name):
            raise SystemError(
                "initialization of fusionscript failed without raising an exception"
            )

        with mock.patch.object(
            resolve_bridge.importlib, "import_module", side_effect=raise_system_error
        ):
            with self.assertRaises(resolve_bridge.ResolveBridgeError) as raised:
                resolve_bridge._connect_resolve()

        self.assertEqual(raised.exception.code, "python_incompatible")
        self.assertIn("파이썬", str(raised.exception))
        self.assertIn("fusionscript", str(raised.exception))
        self.assertIn("자동 재시도", str(raised.exception))

    def test_fusionscript_dll_load_failure_is_python_incompatibility_not_missing_module(self):
        # 비호환 조합은 SystemError 대신 "DLL load failed while importing fusionscript"
        # ImportError로도 나타난다. 이걸 모듈 부재(복구 설치 안내)로 오진하면 안 된다.
        def raise_dll_import_error(_name):
            error = ImportError(
                "DLL load failed while importing fusionscript: "
                "지정된 모듈을 찾을 수 없습니다."
            )
            error.name = "fusionscript"
            raise error

        with mock.patch.object(
            resolve_bridge.importlib, "import_module", side_effect=raise_dll_import_error
        ):
            with self.assertRaises(resolve_bridge.ResolveBridgeError) as raised:
                resolve_bridge._connect_resolve()

        self.assertEqual(raised.exception.code, "python_incompatible")

    def test_missing_script_module_still_reports_repair_install(self):
        def raise_missing_module(_name):
            raise ModuleNotFoundError(
                "No module named 'DaVinciResolveScript'", name="DaVinciResolveScript"
            )

        with mock.patch.object(
            resolve_bridge.importlib, "import_module", side_effect=raise_missing_module
        ):
            with self.assertRaises(resolve_bridge.ResolveBridgeError) as raised:
                resolve_bridge._connect_resolve()

        self.assertEqual(raised.exception.code, "module_unavailable")
        self.assertIn("복구 설치", str(raised.exception))

    def test_new_bins_are_created_in_natural_folder_name_order(self):
        manifest = self._manifest()
        manifest["items"][0]["folder_path"] = "ep001/c10"
        manifest["items"][1]["folder_path"] = "ep001/c2"
        manifest["folder_paths"] = ["ep001/c10", "ep001/c2"]

        result = import_manifest_to_current_project(manifest, resolve=self.resolve)

        self.assertEqual(result["status"], "complete")
        managed = self._child(self.pool.root, "MV Hub")
        project = self._child(managed, "프로젝트_테스트")
        episode = self._child(project, "ep001")
        self.assertEqual([folder.name for folder in episode.children], ["c2", "c10"])
        self.assertEqual(
            [item["generation_id"] for item in result["items"]], ["g1", "g2"]
        )

    def _episode(self):
        return self._child(self._child(self._child(self.pool.root, "MV Hub"), "프로젝트_테스트"), "ep001")

    def _send_one(self, folder_path, name="extra"):
        source = self.root / f"{name}.mp4"
        source.write_bytes(name.encode())
        item = {"generation_id": name, "folder_path": folder_path, "local_path": str(source), "status": "downloaded"}
        return import_manifest_to_current_project(
            {**self._manifest(), "folder_paths": [folder_path], "items": [item]}, resolve=self.resolve
        )

    def test_sending_into_an_existing_bin_does_not_look_up_every_sibling_again(self):
        # 실제 Resolve 21.1.1(시험 프로젝트): 형제 300 이면 클립 1개 보내기 9.5초 — 그중 8.8~9.0초가 이미 있는 Bin 을 모두 다시 찾는 데 갔다.
        # 선택한 프로젝트 객체를 재사용한다. 하위 경로 조회 수는 형제 수와 무관하다(에피소드·컷 각 1번).
        import_manifest_to_current_project(self._manifest(), resolve=self.resolve)
        counts = []
        for siblings in (10, 60):
            episode = self._episode()
            while len(episode.children) < siblings:
                episode.children.append(FakeFolder(f"c{len(episode.children) + 1:04d}0"))
            with mock.patch.object(resolve_bridge, "_subfolder", wraps=resolve_bridge._subfolder) as lookups:
                result = self._send_one("ep001/c0010", f"one-{siblings}")
            counts.append((result["status"], result["imported"], lookups.call_count, len(episode.children)))
        self.assertEqual(counts, [("complete", 1, 2, 10), ("complete", 1, 2, 60)])

    def test_case_and_korean_normalization_differences_reuse_the_existing_bin(self):
        import unicodedata
        nfc = "컷0010"
        self._send_one(f"ep001/{nfc}", "first")
        self._send_one(f"EP001/{unicodedata.normalize('NFD', nfc)}", "second")  # 대소문자·자모 분리만 다르다
        project = self._child(self._child(self.pool.root, "MV Hub"), "프로젝트_테스트")
        self.assertEqual([folder.name for folder in project.children], ["ep001"])
        self.assertEqual([(folder.name, len(folder.clips)) for folder in self._episode().children], [(nfc, 2)])

    def test_a_missing_bin_is_still_created_after_the_existing_ones(self):
        import_manifest_to_current_project(self._manifest(), resolve=self.resolve)
        result = self._send_one("ep001/c0030", "third")
        self.assertEqual((result["status"], result["imported"]), ("complete", 1))
        self.assertEqual([folder.name for folder in self._episode().children], ["c0010", "c0020", "c0030"])
        self.assertEqual(self.manager.saved, 2)  # 새 Bin·클립이 들었으니 저장한다

    def test_previous_folder_catalog_does_not_create_unselected_bins(self):
        manifest = self._manifest()
        manifest["items"] = [manifest["items"][0]]
        manifest["folder_paths"] = ["ep001/c0010", "ep999/c9999"]
        catalog_path = Path(manifest["folder_catalog_path"])
        catalog_path.parent.mkdir(parents=True)
        catalog_path.write_text(
            '{"format":"mvhub.resolve-folder-catalog","paths":["ep999/c9999"]}',
            encoding="utf-8",
        )

        result = import_manifest_to_current_project(manifest, resolve=self.resolve)

        self.assertEqual(result["status"], "complete")
        managed = self._child(self.pool.root, "MV Hub")
        project = self._child(managed, "프로젝트_테스트")
        self.assertEqual([folder.name for folder in project.children], ["ep001"])
        episode = self._child(project, "ep001")
        self.assertEqual([folder.name for folder in episode.children], ["c0010"])

    def test_separate_imports_reorder_existing_bins_without_copy_suffixes(self):
        manifest = self._manifest()
        first_item = manifest["items"][0]
        second_item = manifest["items"][1]
        first_item["folder_path"] = "ep001/c0015"
        second_item["folder_path"] = "ep001/c0010"

        first = import_manifest_to_current_project(
            {
                **manifest,
                "folder_paths": ["ep001/c0015"],
                "items": [first_item],
            },
            resolve=self.resolve,
        )
        managed = self._child(self.pool.root, "MV Hub")
        project = self._child(managed, "프로젝트_테스트")
        episode = self._child(project, "ep001")
        old_c0015 = self._child(episode, "c0015")
        self.pool.current = old_c0015
        second = import_manifest_to_current_project(
            {
                **manifest,
                "folder_paths": ["ep001/c0010"],
                "items": [second_item],
            },
            resolve=self.resolve,
        )

        self.assertEqual(
            (first["status"], second["status"]), ("complete", "complete")
        )
        episode = self._child(project, "ep001")
        self.assertEqual([folder.name for folder in episode.children], ["c0010", "c0015"])
        self.assertFalse(any(folder.name.endswith(" copy") for folder in episode.children))
        self.assertEqual(len(self._child(episode, "c0015").clips), 1)
        self.assertEqual(len(self._child(episode, "c0010").clips), 1)
        self.assertTrue(Path(second["folder_order_backup"]).is_file())
        self.assertEqual(self.resolve.opened_pages, [])
        self.assertIs(self.pool.current, self._child(episode, "c0015"))
        self.assertIsNot(self.pool.current, old_c0015)

    def test_missing_current_project_is_reported_as_unavailable(self):
        resolve = FakeResolve(FakeProjectManager(None))
        result = import_manifest_to_current_project(self._manifest(), resolve=resolve)

        self.assertEqual(result["status"], "unavailable")
        self.assertIn("현재 열려 있는", result["error"])

    def test_connection_status_reports_current_project_identity(self):
        with mock.patch.object(resolve_bridge, "_connect_resolve", return_value=self.resolve):
            result = resolve_bridge.resolve_connection_status()

        self.assertEqual(result["status"], "ready")
        self.assertEqual(result["project_id"], "resolve-project-1")
        self.assertEqual(result["project_name"], "임시 테스트")

    def test_connection_status_names_the_current_library_without_switching(self):
        # Assets 의 Resolve 화면이 '열려 있음'을 판정할 때 쓴다 — 같은 이름이 다른 라이브러리에도 있을 수 있다.
        manager = self.resolve.GetProjectManager()
        manager.GetCurrentDatabase = mock.Mock(return_value={"DbType": "Disk", "DbName": "MVHub - 뻘뻘뻘"})
        manager.SetCurrentDatabase = mock.Mock()
        with mock.patch.object(resolve_bridge, "_connect_resolve", return_value=self.resolve):
            result = resolve_bridge.resolve_connection_status()

        self.assertEqual(result["database_name"], "MVHub - 뻘뻘뻘")
        manager.SetCurrentDatabase.assert_not_called()

        manager.GetCurrentDatabase = mock.Mock(side_effect=RuntimeError("API 멈춤"))
        with mock.patch.object(resolve_bridge, "_connect_resolve", return_value=self.resolve):
            result = resolve_bridge.resolve_connection_status()
        self.assertEqual(result["status"], "ready")  # 라이브러리 이름을 못 읽어도 상태는 그대로
        self.assertEqual(result["database_name"], "")

    def test_changed_project_is_rejected_before_media_pool_changes(self):
        manifest = self._manifest()
        manifest["resolve_target"] = {
            "project_id": "different-project",
            "project_name": "원래 프로젝트",
        }

        result = import_manifest_to_current_project(manifest, resolve=self.resolve)

        self.assertEqual(result["status"], "unavailable")
        self.assertIn("전송 시작 때와 달라졌습니다", result["error"])
        self.assertEqual(self.pool.root.children, [])

    # ── 가져오는 도중 Resolve 에서 다른 프로젝트를 열었다 ─────────────────────────────────────────────
    # SaveProject 는 '지금 열린' 프로젝트를 저장한다 — 시작한 프로젝트가 아니면 멈추고 저장하지 않는다.
    # 대역(가짜 Resolve)으로만 본다: 바뀐 뒤 옛 Media Pool 객체가 실제로 어떻게 구는지는 재지 않았다.
    def _switch_after(self, owner, method, nth=1):
        """owner.method 가 nth 번째로 돈 직후 다른 프로젝트가 열린 것으로 만든다 — 그 다른 프로젝트를 돌려준다.
        self.calls 에 그 method 가 불린 횟수가 쌓인다(바뀐 뒤에 더 불렸는지 본다)."""
        other = FakeProject(FakeMediaPool())
        other.unique_id = "resolve-project-2"
        real = getattr(owner, method)
        self.calls = []

        def then_switch(*args, **kwargs):
            done = real(*args, **kwargs)
            self.calls.append(method)
            if len(self.calls) >= nth:
                self.manager.project = other
            return done

        setattr(owner, method, then_switch)
        return other

    def _assert_stopped_without_touching(self, result, other, saved):
        self.assertEqual((result["status"], result["error_code"]), ("unavailable", "project_changed"))
        self.assertIn("저장하지 않았습니다", result["error"])
        self.assertEqual(self.manager.saved, saved)
        self.assertEqual((other.media_pool.root.children, other.media_pool.import_calls), ([], []))

    def test_switching_projects_mid_import_stops_before_the_next_batch_and_never_saves(self):
        other = self._switch_after(self.pool, "ImportMedia")  # 첫 묶음을 가져오는 사이에 바꿨다
        result = import_manifest_to_current_project(self._manifest(), resolve=self.resolve)

        self._assert_stopped_without_touching(result, other, saved=0)
        self.assertEqual(len(self.pool.import_calls), 1)  # 둘째 묶음은 부르지 않았다

    def test_switching_projects_during_the_last_batch_skips_the_save(self):
        manifest = self._manifest()
        manifest["items"] = manifest["items"][:1]  # 묶음 하나 — 다음 묶음의 확인이 없어도 저장 직전에 걸린다
        other = self._switch_after(self.pool, "ImportMedia")
        result = import_manifest_to_current_project(manifest, resolve=self.resolve)

        self._assert_stopped_without_touching(result, other, saved=0)

    def test_switching_projects_right_after_the_start_creates_no_more_bins(self):
        other = self._switch_after(self.pool, "AddSubFolder")  # 첫 Bin('MV Hub')을 만드는 사이에 바꿨다
        result = import_manifest_to_current_project(self._manifest(), resolve=self.resolve)

        self._assert_stopped_without_touching(result, other, saved=0)
        project = self._child(self._child(self.pool.root, "MV Hub"), "프로젝트_테스트")
        self.assertEqual((project.children, self.pool.import_calls), ([], []))  # 폴더 구조를 맞추러 들어가지 않았다

    def _reorder_manifests(self):
        """둘째를 가져오면 Bin 순서가 깨져 '백업 → 임시 Bin → 다시 짓기'가 도는 두 manifest."""
        manifest = self._manifest()
        first_item, second_item = manifest["items"]
        first_item["folder_path"], second_item["folder_path"] = "ep001/c0015", "ep001/c0010"
        return (
            {**manifest, "folder_paths": ["ep001/c0015"], "items": [first_item]},
            {**manifest, "folder_paths": ["ep001/c0010"], "items": [second_item]},
        )

    def test_unreadable_rebuild_lists_stop_all_later_writes(self):
        for phase in ("tree", "snapshot", "before_delete", "staging", "recovery"):
            for raises in (False, True):
                with self.subTest(phase=phase, raises=raises):
                    self.pool = FakeMediaPool()
                    self.manager.project.media_pool = self.pool
                    first, second = self._reorder_manifests()
                    import_manifest_to_current_project(first, resolve=self.resolve)
                    leaf = self.pool.root.children[0].children[0].children[0].children[0]
                    failed = []
                    def fail():
                        failed.append((self.manager.saved, len(self.pool.import_calls), delete.call_count))
                        if raises:
                            raise RuntimeError("unavailable")
                        return None
                    add = self.pool.AddSubFolder
                    def create(parent, name):
                        child = add(parent, name)
                        if name == "c0015" and phase in ("staging", "recovery"):
                            child.GetClipList = fail
                        return child
                    self.pool.AddSubFolder = create
                    if phase == "recovery":
                        self.pool.MoveClips = lambda *args: False
                    if phase == "tree":
                        leaf.GetSubFolderList = fail
                    if phase in ("snapshot", "before_delete"):
                        read = leaf.GetClipList
                        leaf.GetClipList = lambda: fail() if phase == "snapshot" or not leaf.clips else read()
                    with mock.patch.object(self.pool, "DeleteFolders", wraps=self.pool.DeleteFolders) as delete:
                        result = import_manifest_to_current_project(second, resolve=self.resolve)
                    self.assertTrue(failed)
                    self.assertEqual(failed[0], (self.manager.saved, len(self.pool.import_calls), delete.call_count))
                    self.assertEqual(result["error_code"], "rebuild_recovery_needed")
                    if phase != "tree":
                        self.assertTrue(result["folder_order_backup"])
                    if phase not in ("tree", "snapshot"):
                        self.assertTrue(result["rebuild_staging_bin"])

    def test_switching_projects_during_the_reorder_backup_stops_before_moving_clips(self):
        first, second = self._reorder_manifests()
        import_manifest_to_current_project(first, resolve=self.resolve)
        other = self._switch_after(self.manager, "ExportProject")  # 백업을 내보내는 사이에 바꿨다
        result = import_manifest_to_current_project(second, resolve=self.resolve)

        # 저장 2번 = 첫 가져오기 + 백업 직전(그때는 아직 시작한 프로젝트였다). 그 뒤로는 저장하지 않는다.
        self._assert_stopped_without_touching(result, other, saved=2)
        self.assertEqual([folder.name for folder in self.pool.root.children], ["MV Hub"])  # 임시 Bin 을 만들지 않았다
        episode = self._child(self._child(self._child(self.pool.root, "MV Hub"), "프로젝트_테스트"), "ep001")
        self.assertEqual([folder.name for folder in episode.children], ["c0015"])  # 새 컷의 Bin 도 만들지 않았다
        self.assertEqual(len(self.pool.import_calls), 1)

    def test_switching_projects_mid_reorder_skips_the_recovery_and_its_save(self):
        first, second = self._reorder_manifests()
        import_manifest_to_current_project(first, resolve=self.resolve)
        other = self._switch_after(self.pool, "MoveClips")  # 클립을 임시 Bin 으로 옮기는 사이에 바꿨다
        result = import_manifest_to_current_project(second, resolve=self.resolve)

        # 다시 짓기(Bin 지우기)도, 되돌리기(클립을 다시 옮기고 저장)도 하지 않는다 — 지금 열린 프로젝트에 하는 일이 된다.
        # 옮기다 만 상태(임시 Bin)는 시작한 프로젝트에 저장되지 않은 채 남고, 백업(.drp)이 있다.
        self._assert_stopped_without_touching(result, other, saved=2)
        self.assertEqual(len(self.pool.import_calls), 1)
        staging = next(folder.name for folder in self.pool.root.children if folder.name.startswith("__MVHUB_REBUILD_"))
        # 남은 임시 Bin 과 백업 자리를 결과가 알려 준다 — '다시 가져오기'만 안내하면 임시 Bin 의 클립을 못 되살린다(Codex 재검토 P1).
        self.assertEqual(result["rebuild_staging_bin"], staging)
        self.assertTrue(Path(result["folder_order_backup"]).is_file())
        for needed in (staging, result["folder_order_backup"], "다시 가져오기 **전에**"):
            self.assertIn(needed, result["error"])

    def _assert_plain_stop(self, result):
        """남긴 것이 없는 멈춤 — 복구 안내가 아니라 보통의 '다시 가져오기' 안내다."""
        self.assertNotIn("rebuild_staging_bin", result)
        self.assertIn("준비된 원본 다시 가져오기를 실행하세요", result["error"])

    def test_switching_projects_while_reading_the_bins_creates_no_new_bin(self):
        manifest = self._manifest()
        import_manifest_to_current_project(manifest, resolve=self.resolve)
        extra = self.root / "source-3.mp4"
        extra.write_bytes(b"video-3")
        third = {"generation_id": "g3", "folder_path": "ep001/c0030", "local_path": str(extra), "status": "downloaded"}
        with mock.patch.object(resolve_bridge, "_scan_actual_tree", wraps=resolve_bridge._scan_actual_tree):
            other = self._switch_after(resolve_bridge, "_scan_actual_tree")  # 순서는 안 깨진다(다시 짓지 않는다) — 구조를 읽는 사이에 바꿨다
            result = import_manifest_to_current_project(
                {**manifest, "folder_paths": ["ep001/c0030"], "items": [third]}, resolve=self.resolve
            )

        self._assert_stopped_without_touching(result, other, saved=1)
        self._assert_plain_stop(result)
        episode = self._child(self._child(self._child(self.pool.root, "MV Hub"), "프로젝트_테스트"), "ep001")
        self.assertEqual([folder.name for folder in episode.children], ["c0010", "c0020"])  # 긴 조회 뒤의 첫 쓰기 앞에서 멈췄다

    def test_switching_projects_between_bins_stops_creating(self):
        other = self._switch_after(self.pool, "AddSubFolder", nth=3)  # MV Hub · 프로젝트 · ep001 까지 만든 뒤에 바꿨다
        result = import_manifest_to_current_project(self._manifest(), resolve=self.resolve)

        self._assert_stopped_without_touching(result, other, saved=0)
        self._assert_plain_stop(result)
        episode = self._child(self._child(self._child(self.pool.root, "MV Hub"), "프로젝트_테스트"), "ep001")
        self.assertEqual((episode.children, len(self.calls)), ([], 3))  # 그 아래 컷 Bin 은 만들지 않았다

    def test_switching_projects_between_bin_preparations_stops(self):
        with mock.patch.object(resolve_bridge, "_destination_folder", wraps=resolve_bridge._destination_folder):
            other = self._switch_after(resolve_bridge, "_destination_folder", nth=2)  # 첫 컷의 Bin 을 준비한 뒤에 바꿨다
            result = import_manifest_to_current_project(self._manifest(), resolve=self.resolve)

        self._assert_stopped_without_touching(result, other, saved=0)
        self.assertEqual(len(self.calls), 2)  # 둘째 컷의 Bin 은 준비하지 않았다(= 관리 뿌리 1 + 첫 컷 1)

    def _two_bin_reorder(self):
        """클립이 든 Bin 둘(c0015·c0020)을 먼저 가져오고, 순서를 깨는 셋째(c0010)의 manifest 를 돌려준다 —
        다시 지을 때 클립 옮기기가 Bin 마다 한 번씩(임시 Bin 으로 2번, 되돌아오며 2번) 돈다."""
        manifest = self._manifest()
        first_item, second_item = manifest["items"]
        first_item["folder_path"], second_item["folder_path"] = "ep001/c0015", "ep001/c0020"
        import_manifest_to_current_project({**manifest, "folder_paths": ["ep001/c0015", "ep001/c0020"]}, resolve=self.resolve)
        extra = self.root / "source-3.mp4"
        extra.write_bytes(b"video-3")
        third = {"generation_id": "g3", "folder_path": "ep001/c0010", "local_path": str(extra), "status": "downloaded"}
        return {**manifest, "folder_paths": ["ep001/c0010"], "items": [third]}

    def _switch_between_clip_moves(self, moves_before_the_switch):
        second = self._two_bin_reorder()
        other = self._switch_after(self.pool, "MoveClips", nth=moves_before_the_switch)
        result = import_manifest_to_current_project(second, resolve=self.resolve)

        self._assert_stopped_without_touching(result, other, saved=2)
        self.assertEqual(len(self.calls), moves_before_the_switch)  # 그다음 Bin 의 클립은 옮기지 않았다
        self.assertIn(result["rebuild_staging_bin"], result["error"])

    def test_switching_projects_between_moves_to_staging_stops_moving(self):
        self._switch_between_clip_moves(1)  # 첫 Bin 의 클립을 임시 Bin 으로 옮긴 뒤

    def test_switching_projects_between_moves_back_stops_moving(self):
        self._switch_between_clip_moves(3)  # 다시 지은 첫 Bin 으로 되돌린 뒤(임시 Bin 으로 2번 + 되돌리기 1번)

    def test_switching_projects_during_the_recovery_stops_moving_clips_back(self):
        second = self._two_bin_reorder()
        self.pool.DeleteFolders = lambda folders: False  # 옛 Bin 을 못 지워 다시 짓기가 실패한다 — 임시 Bin 의 클립 둘을 되돌려야 한다
        other = self._switch_after(self.pool, "MoveClips", nth=3)  # 첫 Bin 의 클립을 되돌린 뒤에 바꿨다
        result = import_manifest_to_current_project(second, resolve=self.resolve)

        self._assert_stopped_without_touching(result, other, saved=2)
        self.assertEqual(len(self.calls), 3)  # 둘째 Bin 의 클립은 되돌리지 않았다(임시 Bin 에 남아 있다 — 결과가 알린다)
        self.assertIn(result["rebuild_staging_bin"], result["error"])

    def test_switching_projects_between_deletes_stops_deleting(self):
        first, second = self._reorder_manifests()
        import_manifest_to_current_project(first, resolve=self.resolve)
        other = self._switch_after(self.pool, "DeleteFolders")  # 옛 Bin 하나를 지운 뒤에 바꿨다
        result = import_manifest_to_current_project(second, resolve=self.resolve)

        self._assert_stopped_without_touching(result, other, saved=2)
        self.assertEqual(len(self.calls), 1)  # 그 위의 Bin 들은 지우지 않았다
        project = self._child(self._child(self.pool.root, "MV Hub"), "프로젝트_테스트")
        self.assertEqual([folder.name for folder in project.children], ["ep001"])
        self.assertIn(result["rebuild_staging_bin"], result["error"])

    def test_switching_projects_before_the_staging_bin_is_deleted_keeps_it(self):
        # 다시 짓기가 끝나 임시 Bin 을 치우는 중 — 지우기 4번(옛 Bin 2 + 임시 Bin 아래 2) 뒤에 바꿨다. 임시 Bin 자체(5번째)는 안 지운다.
        first, second = self._reorder_manifests()
        import_manifest_to_current_project(first, resolve=self.resolve)
        other = self._switch_after(self.pool, "DeleteFolders", nth=4)
        result = import_manifest_to_current_project(second, resolve=self.resolve)

        self._assert_stopped_without_touching(result, other, saved=2)
        self.assertEqual(len(self.calls), 4)
        self.assertTrue(any(folder.name == result["rebuild_staging_bin"] for folder in self.pool.root.children))

    def test_switching_projects_before_the_reorder_backup_skips_its_save(self):
        first, second = self._reorder_manifests()
        import_manifest_to_current_project(first, resolve=self.resolve)
        with mock.patch.object(resolve_bridge, "_scan_actual_tree", wraps=resolve_bridge._scan_actual_tree):
            other = self._switch_after(resolve_bridge, "_scan_actual_tree")  # 지금 Bin 구조를 읽는 사이에 바꿨다
            result = import_manifest_to_current_project(second, resolve=self.resolve)

        self._assert_stopped_without_touching(result, other, saved=1)  # 백업 직전의 저장도 하지 않는다

    def _switch_during_the_recovery(self, deletes_before_the_switch):
        """다시 짓기가 프로젝트와 무관한 까닭으로 실패해 되돌리기가 돈다. 되돌리기의 지우기는 세 번이다
        (임시 Bin 아래의 컷·에피소드 Bin, 그리고 임시 Bin 자체) — 그 가운데 몇 번째 뒤에 프로젝트를 바꿀지."""
        first, second = self._reorder_manifests()
        import_manifest_to_current_project(first, resolve=self.resolve)
        self.pool.MoveClips = lambda clips, target: False
        other = self._switch_after(self.pool, "DeleteFolders", nth=deletes_before_the_switch)
        result = import_manifest_to_current_project(second, resolve=self.resolve)

        self._assert_stopped_without_touching(result, other, saved=2)  # 되돌린 뒤의 저장은 어느 쪽이든 하지 않는다
        self.assertEqual(len(self.calls), deletes_before_the_switch)
        self.assertIn("처음 실패: 클립을 정렬용 공간으로 옮기지 못했습니다", result["error"])  # 왜 되돌리게 됐는지도 남긴다

    def test_switching_projects_during_the_recovery_skips_its_save(self):
        self._switch_during_the_recovery(3)  # 다 지운 뒤에 바꿨다 — 남은 것은 저장뿐이다

    def test_switching_projects_during_the_recovery_keeps_the_staging_bin(self):
        self._switch_during_the_recovery(2)  # 임시 Bin 자체를 지우기 전에 바꿨다 — 그것은 지우지 않는다

    def test_still_current_compares_names_when_ids_are_unreadable(self):
        self.manager.project.unique_id = ""
        resolve_bridge._assert_still_current(self.manager, ("", "임시 테스트"))  # 같은 이름 — 통과
        resolve_bridge._assert_still_current(self.manager, ("resolve-project-1", "임시 테스트"))  # 한쪽 ID 만 없어도 이름으로
        for started in (("", "다른 프로젝트"), ("resolve-project-1", "다른 프로젝트")):
            with self.assertRaises(resolve_bridge.ResolveBridgeError) as ctx:
                resolve_bridge._assert_still_current(self.manager, started)
            self.assertEqual(ctx.exception.code, "project_changed")
        self.manager.project = None  # 프로젝트가 닫혔다
        with self.assertRaises(resolve_bridge.ResolveBridgeError) as ctx:
            resolve_bridge._assert_still_current(self.manager, ("resolve-project-1", "임시 테스트"))
        self.assertEqual(ctx.exception.code, "project_changed")

    def test_unexpected_resolve_api_error_does_not_escape(self):
        class BrokenResolve:
            def GetProjectManager(self):
                raise RuntimeError("API disconnected")

        result = import_manifest_to_current_project(
            self._manifest(), resolve=BrokenResolve()
        )

        self.assertEqual(result["status"], "unavailable")
        self.assertIn("API disconnected", result["error"])


# ── 빠른 Bin 정렬(MoveFolders) — 꼬리만 옮기기·고유 ID 검증·되돌리기·복구 기록 (Codex 설계 v3 승인 2026-10-16) ─────────────


class Crash(BaseException):
    """프로세스가 그 자리에서 죽은 것 — 같은 실행의 되돌리기 코드가 돌지 않는다."""


class MovingMediaPool(FakeMediaPool):
    """MoveFolders 를 흉내 낸다 — 목록 순서대로 대상의 끝에 붙인다. fail[n] 이 있으면 n 번째(1부터) 호출을 그 함수로 바꾼다."""

    def __init__(self):
        super().__init__()
        self.move_calls: list[list[str]] = []
        self.fail = {}

    def do_move(self, folders, target):
        for folder in folders:
            self._parent_of(folder).children.remove(folder)
            target.children.append(folder)
        return True

    def MoveFolders(self, folders, target):
        self.move_calls.append([folder.name for folder in folders])
        hook = self.fail.get(len(self.move_calls))
        return hook(list(folders), target) if hook else self.do_move(folders, target)


class FastBinSortTests(unittest.TestCase):
    VERSION = [21, 1, 1, 8, ""]

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.pool = MovingMediaPool()
        self.manager = FakeProjectManager(FakeProject(self.pool))
        self.resolve = FakeResolve(self.manager)
        self.resolve.GetVersion = lambda: list(self.VERSION)
        patcher = mock.patch.object(
            resolve_bridge, "_MOVE_FOLDERS_TESTED", frozenset({tuple(str(part) for part in self.VERSION)})
        )
        patcher.start()
        self.addCleanup(patcher.stop)
        project = self._add(self._add(self.pool.root, "MV Hub"), "프로젝트_테스트")
        self.episode = self._add(project, "ep001")
        self.episode.clips.append(self._clip("ep-direct"))
        self.existing = {name: self._add(self.episode, name) for name in ("c0020", "c0030", "c0040")}
        self.existing["c0020"].clips.append(self._clip("a"))
        self._add(self.existing["c0030"], "sub").clips.append(self._clip("b"))
        self.saved_before = self.manager.saved
        self.clip_ids_before = self._clip_ids()

    def _clip_ids(self):
        return ([c.unique_id for c in self.existing["c0020"].clips], [c.unique_id for c in self.existing["c0030"].children[0].clips],
                [c.unique_id for c in self.episode.clips])

    @staticmethod
    def _add(parent, name):
        folder = FakeFolder(name)
        parent.children.append(folder)
        return folder

    def _clip(self, name):
        return FakeClip(str(self.root / f"{name}.mp4"))

    def _send(self, *folders):
        items = []
        for index, folder in enumerate(folders or ("ep001/c0010",), 1):
            source = self.root / f"new-{index}-{folder.replace('/', '_')}.mp4"
            source.write_bytes(b"x")
            items.append({"generation_id": f"g{index}", "folder_path": folder, "local_path": str(source), "status": "downloaded"})
        manifest = {
            "project_id": "p1",
            "project_name": "프로젝트/테스트",
            "manifest_root": str(self.root / "@davinci"),
            "folder_paths": [item["folder_path"] for item in items],
            "items": items,
        }
        return import_manifest_to_current_project(manifest, resolve=self.resolve)

    def _current_episode(self):
        # 기존 다시 짓기는 Bin 을 지우고 새로 만든다 — 이름으로 다시 찾는다
        folder = self.pool.root
        for name in ("MV Hub", "프로젝트_테스트", "ep001"):
            folder = next(child for child in folder.children if child.name == name)
        return folder

    def _names(self, folder=None):
        return [child.name for child in (folder or self._current_episode()).children]

    def _records(self):
        return sorted((self.root / "@davinci" / ".mvhub" / "resolve-recovery").glob("*.json"))

    def _staging(self):
        return [folder for folder in self.pool.root.children if folder.name.startswith("__MVHUB_SORT_")]

    def _assert_old_bins_kept(self):
        for name, folder in self.existing.items():
            self.assertIs(next(child for child in self.episode.children if child.name == name), folder)
        self.assertEqual(self._clip_ids(), self.clip_ids_before)  # 같은 클립(고유 ID)이 같은 Bin 에

    def _assert_sorted_and_clean(self, result):
        self.assertEqual(result["status"], "complete")
        self.assertEqual(self._names(), ["c0010", "c0020", "c0030", "c0040"])
        self.assertEqual((self._staging(), self._records()), ([], []))

    # 정상
    def test_front_insert_moves_only_the_tail_and_keeps_the_same_bins_and_clips(self):
        with mock.patch.object(self.pool, "MoveClips", wraps=self.pool.MoveClips) as move_clips:
            result = self._send()
        self._assert_sorted_and_clean(result)
        self._assert_old_bins_kept()
        self.assertEqual(self.pool.move_calls, [["c0020", "c0030", "c0040"], ["c0010", "c0020", "c0030", "c0040"]])
        move_clips.assert_not_called()  # 클립을 옮겨 다시 짓지 않았다
        self.assertTrue(Path(result["folder_order_backup"]).is_file())
        self.assertEqual(len(next(c for c in self.episode.children if c.name == "c0010").clips), 1)

    def test_middle_insert_moves_only_the_bins_after_it(self):
        result = self._send("ep001/c0035")
        self.assertEqual(result["status"], "complete")
        self.assertEqual(self._names(), ["c0020", "c0030", "c0035", "c0040"])
        self.assertEqual(self.pool.move_calls, [["c0040"], ["c0035", "c0040"]])
        self._assert_old_bins_kept()

    def test_two_broken_parents_are_sorted_one_after_another(self):
        other = self._add(self.pool._parent_of(self.episode), "ep002")
        self._add(other, "c0020")
        result = self._send("ep001/c0010", "ep002/c0010")
        self.assertEqual(result["status"], "complete")
        self.assertEqual((self._names(), self._names(other)), (["c0010", "c0020", "c0030", "c0040"], ["c0010", "c0020"]))
        self.assertEqual(len(self.pool.move_calls), 4)
        self.assertEqual((self._staging(), self._records()), ([], []))

    # 자격 없음 — 옮기지 않고 기존 다시 짓기
    def _assert_old_rebuild(self, result):
        self.assertEqual(result["status"], "complete")
        self.assertEqual(self._names(), ["c0010", "c0020", "c0030", "c0040"])
        self.assertEqual((self._staging(), self._records()), ([], []))
        episode = self._current_episode()
        self.assertEqual(sum(len(c.clips) for c in episode.children), 2)  # c0020 의 클립 + 새로 가져온 것
        self.assertEqual((len(episode.clips), len(next(c for c in episode.children if c.name == "c0030").children[0].clips)), (1, 1))

    def test_untested_build_of_the_same_minor_version_uses_the_old_rebuild(self):
        self.resolve.GetVersion = lambda: [21, 1, 1, 9, ""]
        self._assert_old_rebuild(self._send())
        self.assertEqual(self.pool.move_calls, [])

    def test_empty_allow_list_or_unreadable_version_uses_the_old_rebuild(self):
        with mock.patch.object(resolve_bridge, "_MOVE_FOLDERS_TESTED", frozenset()):
            self._assert_old_rebuild(self._send())
        self.assertEqual(self.pool.move_calls, [])

    def test_unreadable_clip_id_or_folder_list_uses_the_old_rebuild(self):
        self.existing["c0020"].clips[0].unique_id = ""
        self._assert_old_rebuild(self._send())
        self.assertEqual(self.pool.move_calls, [])

    def test_folder_list_that_answers_none_is_not_treated_as_empty(self):
        self.existing["c0040"].GetSubFolderList = lambda: None
        self.assertEqual(self._send()["error_code"], "rebuild_recovery_needed")
        self.assertEqual(self.pool.move_calls, [])

    # 실패 → 처음 상태로 돌아간 것을 확인 → 기존 다시 짓기
    def test_first_move_refused_without_moving_falls_back(self):
        self.pool.fail[1] = lambda folders, target: False
        self._assert_old_rebuild(self._send())
        self.assertEqual(len(self.pool.move_calls), 1)

    def test_first_move_partly_done_is_moved_back_then_falls_back(self):
        self.pool.fail[1] = lambda folders, target: (self.pool.do_move(folders[:1], target), False)[1]
        self._assert_old_rebuild(self._send())
        self.assertEqual(self.pool.move_calls[1], ["c0020"])  # 되돌리기

    def test_second_move_in_the_wrong_order_is_undone_then_falls_back(self):
        self.pool.fail[2] = lambda folders, target: self.pool.do_move(list(reversed(folders)), target)
        self._assert_old_rebuild(self._send())

    def test_second_move_partly_done_then_error_is_undone_then_falls_back(self):
        def half(folders, target):
            self.pool.do_move(folders[:2], target)
            raise RuntimeError("API 끊김")
        self.pool.fail[2] = half
        self._assert_old_rebuild(self._send())

    def test_staging_call_failed_without_making_anything_falls_back(self):
        real = self.pool.AddSubFolder

        def add(parent, name):
            if name.startswith("__MVHUB_SORT_"):
                raise RuntimeError("API 끊김")  # 아무것도 만들지 않고 실패
            return real(parent, name)

        self.pool.AddSubFolder = add
        self._assert_old_rebuild(self._send())
        self.assertEqual(self.pool.move_calls, [])

    def test_staging_bin_made_but_the_call_failed_stops_without_guessing(self):
        # 설계 D — 부수효과가 남았으면 추측으로 지우지 않고 멈춘다(Codex 구현 리뷰 P1)
        real = self.pool.AddSubFolder

        def add(parent, name):
            folder = real(parent, name)
            if name.startswith("__MVHUB_SORT_"):
                raise RuntimeError("API 끊김")
            return folder

        self.pool.AddSubFolder = add
        result = self._send()
        self.assertEqual(result["error_code"], "rebuild_recovery_needed")
        self.assertEqual((self.pool.move_calls, self.pool.import_calls, len(self._staging())), ([], [], 1))

    def test_name_read_error_after_making_the_staging_bin_stops(self):
        # Codex 재확인 P1 — 이름 읽기의 일반 예외가 정렬 오류로 삼켜져 가져오기·저장이 이어졌다
        real = self.pool.AddSubFolder

        def add(parent, name):
            folder = real(parent, name)
            if name.startswith("__MVHUB_SORT_"):
                folder.GetName = mock.Mock(side_effect=RuntimeError("API 끊김"))
            return folder

        self.pool.AddSubFolder = add
        result = self._send()
        self.assertEqual(result["error_code"], "rebuild_recovery_needed")
        self.assertEqual((self.pool.import_calls, self.manager.saved), ([], self.saved_before + 1))

    def test_stop_at_the_first_check_leaves_a_record_the_next_send_settles(self):
        other = FakeProject(FakeMediaPool())
        other.unique_id = "resolve-project-2"
        started = self.manager.project
        real = resolve_bridge._write_recovery_record

        def write_then_switch(path, record):
            real(path, record)
            if record["stage"] == "planned":
                self.manager.project = other  # 첫 쓰기 직전 확인에서 멈춘다

        with mock.patch.object(resolve_bridge, "_write_recovery_record", side_effect=write_then_switch):
            result = self._send()
        self.assertEqual(result["error_code"], "project_changed")
        self.assertEqual((len(self._records()), self._staging(), self.pool.move_calls), (1, [], []))
        self.manager.project = started
        self._assert_sorted_and_clean(self._send())  # (가) 처음 상태 — 풀고 이어 간다

    def test_new_bin_whose_id_cannot_be_read_is_kept_and_stops(self):
        real = self.pool.AddSubFolder

        def add(parent, name):
            folder = real(parent, name)
            if name == "c0010":
                folder.GetUniqueId = mock.Mock(side_effect=RuntimeError("API 끊김"))  # 만들었지만 기록할 고유 ID 가 없다
            return folder

        self.pool.AddSubFolder = add
        result = self._send()
        self.assertEqual(result["error_code"], "rebuild_recovery_needed")
        self.assertIn("c0010", [folder.name for folder in self._staging()[0].children])  # 모르는 Bin 은 지우지 않았다
        self.assertEqual(self.pool.import_calls, [])

    @unittest.skipUnless(os.name == "nt", "Windows junction")
    def test_record_behind_a_junction_still_blocks(self):
        import _winapi

        outside = self.root / "elsewhere"
        outside.mkdir()
        key = resolve_bridge._recovery_record_path(
            outside, "resolve-project-1", resolve_bridge._path_identity(("MV Hub", "프로젝트_테스트"))
        )
        key.write_text("{not json", encoding="utf-8")
        mvhub = self.root / "@davinci" / ".mvhub"
        mvhub.mkdir(parents=True)
        link = mvhub / "resolve-recovery"
        _winapi.CreateJunction(str(outside), str(link))
        self.addCleanup(os.rmdir, link)  # junction 은 지우기 전에 뗀다(안의 것을 따라 지우지 않게)
        self.assertEqual(self._send()["error_code"], "rebuild_recovery_pending")
        self.assertEqual(self.pool.import_calls, [])

    def test_record_update_failure_mid_way_stops_and_keeps_the_last_record(self):
        real, calls = resolve_bridge._write_recovery_record, []

        def flaky(path, record):
            calls.append(record["stage"])
            if len(calls) == 3:  # planned · staging_created · (moved_out 에서 실패)
                raise OSError("디스크 가득")
            return real(path, record)

        with mock.patch.object(resolve_bridge, "_write_recovery_record", side_effect=flaky):
            result = self._send()
        self.assertEqual(result["error_code"], "rebuild_recovery_needed")
        self.assertEqual((len(self.pool.move_calls), self.pool.import_calls), (1, []))  # 되돌리지 않았다
        self.assertEqual(json.loads(self._records()[0].read_text(encoding="utf-8"))["stage"], "staging_created")
        self.assertEqual(self._send()["error_code"], "rebuild_recovery_pending")

    def test_restore_never_deletes_a_bin_it_did_not_make(self):
        def half_then_user_bin(folders, target):
            self.pool.do_move(folders[:2], target)
            self._add(self.episode, "사람이 만든 Bin")  # 비어 있지만 이번에 만든 것이 아니다
            return False

        self.pool.fail[2] = half_then_user_bin
        result = self._send()
        self.assertEqual(result["error_code"], "rebuild_recovery_needed")
        self.assertIn("사람이 만든 Bin", self._names())

    def test_duplicate_clip_ids_are_not_trusted(self):
        self.existing["c0030"].children[0].clips[0].unique_id = self.existing["c0020"].clips[0].unique_id
        self._assert_old_rebuild(self._send())
        self.assertEqual(self.pool.move_calls, [])

    def test_second_parent_failure_keeps_the_first_parent_sorted(self):
        other = self._add(self.pool._parent_of(self.episode), "ep002")
        self._add(other, "c0020")
        self.pool.fail[3] = lambda folders, target: (self.pool.do_move(folders, target), False)[1]  # ep002 빼기: 다 옮기고 거짓
        self.pool.fail[4] = lambda folders, target: False  # 되돌리기 거절
        result = self._send("ep001/c0010", "ep002/c0010")
        self.assertEqual(result["error_code"], "rebuild_recovery_needed")
        self.assertEqual(self._names(), ["c0010", "c0020", "c0030", "c0040"])  # 앞 부모는 끝난 그대로
        self._assert_old_bins_kept()

    def test_unreadable_state_during_restore_stops(self):
        def half_then_unreadable(folders, target):
            self.pool.do_move(folders[:2], target)
            self.existing["c0040"].GetClipList = lambda: None
            return False

        self.pool.fail[2] = half_then_unreadable
        self.assertEqual(self._send()["error_code"], "rebuild_recovery_needed")

    def test_record_that_cannot_be_removed_after_sorting_stops(self):
        real_unlink = Path.unlink

        def unlink(path, *args, **kwargs):
            if path.parent.name == "resolve-recovery":
                raise OSError("잠김")
            return real_unlink(path, *args, **kwargs)

        with mock.patch.object(Path, "unlink", autospec=True, side_effect=unlink):
            result = self._send()
        self.assertEqual(result["error_code"], "rebuild_recovery_needed")
        self.assertEqual(self.pool.import_calls, [])
        self._assert_settles_now_that_the_record_can_be_removed()

    def _assert_settles_now_that_the_record_can_be_removed(self):
        self._assert_sorted_and_clean(self._send())  # (나) 끝난 상태 — 다음 보내기가 풀고 이어 간다

    # 확인이 안 되면 멈춘다 — 가져오기·추가 저장 없음, 기록은 남는다
    def _stop_with_tails_in_staging(self):
        self.pool.fail[1] = lambda folders, target: (self.pool.do_move(folders, target), False)[1]
        self.pool.fail[2] = lambda folders, target: False  # 되돌리기도 거절
        return self._send()

    def test_unconfirmed_restore_stops_everything_and_keeps_the_record(self):
        result = self._stop_with_tails_in_staging()
        self.assertEqual((result["status"], result["error_code"]), ("unavailable", "rebuild_recovery_needed"))
        self.assertTrue(result["rebuild_staging_bin"].startswith("__MVHUB_SORT_"))
        self.assertTrue(Path(result["rebuild_recovery_record"]).is_file())
        self.assertTrue(Path(result["folder_order_backup"]).is_file())
        self.assertEqual(self.pool.import_calls, [])
        self.assertEqual(self.manager.saved, self.saved_before + 1)  # 백업 직전 저장 하나뿐 — 실패 뒤 추가 저장 없음
        self.assertEqual([f.name for f in self._staging()[0].children], ["c0020", "c0030", "c0040"])

    def test_next_send_is_blocked_until_the_bins_are_back_then_continues(self):
        self._stop_with_tails_in_staging()
        self.pool.fail.clear()
        blocked = self._send("ep001/c0050")  # 정렬이 필요 없는 보내기도 막힌다
        self.assertEqual(blocked["error_code"], "rebuild_recovery_pending")
        self.assertRegex(blocked["error"], rf"{self._staging()[0].name}' 안의 Bin 을 '[^']+ / {self.episode.name}' 안으로 옮기고")
        self.assertNotIn("c0050", self._names())
        self.assertEqual(self.pool.import_calls, [])

        staging = self._staging()[0]  # 사람이 원래 자리로 옮기고 빈 임시 Bin 을 지웠다
        for name in ("c0020", "c0030", "c0040"):
            self.pool.do_move([self.existing[name]], self.episode)
        self.pool.root.children.remove(staging)
        self._assert_sorted_and_clean(self._send())

    def test_unreadable_or_foreign_record_blocks(self):
        self._stop_with_tails_in_staging()
        record = self._records()[0]
        record.write_text("{not json", encoding="utf-8")
        self.assertEqual(self._send()["error_code"], "rebuild_recovery_pending")
        self.manager.project.unique_id = ""  # 프로젝트 ID 를 못 읽으면 기록의 주인을 모른다
        self.assertEqual(self._send()["error_code"], "rebuild_recovery_pending")

    # 프로세스가 죽은 뒤의 다음 보내기 — (가) 처음 상태 · (나) 끝난 상태만 풀린다
    def _move_then_crash(self, folders, target):
        self.pool.do_move(folders, target)
        raise Crash()

    def test_crash_after_moving_out_blocks_until_restored(self):
        self.pool.fail[1] = self._move_then_crash
        with self.assertRaises(Crash):
            self._send()
        self.pool.fail.clear()
        self.assertEqual(self._send()["error_code"], "rebuild_recovery_pending")
        staging = self._staging()[0]
        self.pool.do_move([self.existing[name] for name in ("c0040", "c0020", "c0030")], self.episode)  # 순서는 달라도 된다
        self.pool.root.children.remove(staging)
        self._assert_sorted_and_clean(self._send())

    def test_crash_after_moving_back_settles_once_the_empty_staging_bin_is_gone(self):
        self.pool.fail[2] = self._move_then_crash
        with self.assertRaises(Crash):
            self._send()
        self.pool.fail.clear()
        left = self._send()
        self.assertEqual(left["error_code"], "rebuild_recovery_pending")  # 빈 임시 Bin 이 남았다
        self.assertIn("그 임시 Bin 을 지우고 다시 보내세요", left["error"])
        self.pool.root.children.remove(self._staging()[0])
        self._assert_sorted_and_clean(self._send())  # (나) — 정렬은 이미 끝나 있다
        self.assertEqual(len(self.pool.move_calls), 2)

    def test_crash_then_a_different_empty_bin_in_the_new_bins_place_does_not_settle(self):
        self.pool.fail[2] = self._move_then_crash
        with self.assertRaises(Crash):
            self._send()
        self.pool.fail.clear()
        self.pool.root.children.remove(self._staging()[0])
        index = self._names().index("c0010")
        self.episode.children[index] = FakeFolder("c0010")  # 이름은 같지만 이번에 만든 Bin 이 아니다
        self.assertEqual(self._send()["error_code"], "rebuild_recovery_pending")

    def test_crash_then_an_unexpected_root_bin_does_not_settle(self):
        self.pool.fail[2] = self._move_then_crash
        with self.assertRaises(Crash):
            self._send()
        self.pool.fail.clear()
        self._staging()[0].name = "이름이 바뀐 임시 Bin"  # 지운 줄 알았는데 남아 있다
        self.assertEqual(self._send()["error_code"], "rebuild_recovery_pending")

    def test_crash_after_moving_back_with_something_put_in_the_new_bin_does_not_settle(self):
        self.pool.fail[2] = self._move_then_crash
        with self.assertRaises(Crash):
            self._send()
        self.pool.fail.clear()
        self.pool.root.children.remove(self._staging()[0])
        next(c for c in self.episode.children if c.name == "c0010").clips.append(self._clip("manual"))  # 사람이 새 Bin 에 넣었다
        self.assertEqual(self._send()["error_code"], "rebuild_recovery_pending")

    def test_restore_that_cannot_bring_back_a_clip_stops_instead_of_rebuilding(self):
        def half_and_lose(folders, target):
            self.pool.do_move(folders[:2], target)
            self.existing["c0030"].children[0].clips.clear()  # 이동 중에 손자 Bin 의 클립이 사라졌다
            return False

        self.pool.fail[2] = half_and_lose
        result = self._send()
        self.assertEqual(result["error_code"], "rebuild_recovery_needed")  # 되돌리기 동작은 다 됐지만 처음 상태가 아니다
        self.assertEqual(self.pool.import_calls, [])

    def test_crash_with_a_missing_clip_does_not_settle(self):
        self.pool.fail[1] = self._move_then_crash
        with self.assertRaises(Crash):
            self._send()
        self.pool.fail.clear()
        staging = self._staging()[0]
        self.pool.do_move([self.existing[name] for name in ("c0020", "c0030", "c0040")], self.episode)
        self.pool.root.children.remove(staging)
        self.existing["c0030"].children[0].clips.clear()  # 손자 Bin 의 클립이 빠졌다
        self.assertEqual(self._send()["error_code"], "rebuild_recovery_pending")

    # 쓰기 경계
    def test_record_cannot_be_written_so_nothing_moves(self):
        with mock.patch.object(resolve_bridge, "_write_recovery_record", side_effect=OSError("디스크 가득")):
            result = self._send()
        self.assertEqual(result["error_code"], "rebuild_recovery_needed")
        self.assertEqual((self.pool.move_calls, self._staging(), self.pool.import_calls), ([], [], []))
        self.assertEqual(self._names(), ["c0020", "c0030", "c0040"])

    def test_switching_projects_mid_sort_stops_without_undoing_and_keeps_the_record(self):
        other = FakeProject(FakeMediaPool())
        other.unique_id = "resolve-project-2"

        def then_switch(folders, target):
            self.pool.do_move(folders, target)
            self.manager.project = other
            return True

        self.pool.fail[1] = then_switch
        result = self._send()
        self.assertEqual(result["error_code"], "project_changed")
        self.assertTrue(result["rebuild_staging_bin"].startswith("__MVHUB_SORT_"))
        self.assertTrue(Path(result["rebuild_recovery_record"]).is_file())
        self.assertEqual(len(self.pool.move_calls), 1)  # 되돌리기를 하지 않았다
        self.assertEqual(other.media_pool.root.children, [])

    # 첫 이동이 빈을 두 벌로 남긴 때(11-12 mv test 흔적) — 원본이 부모에 그대로면 임시 빈의 빈 빈 사본만 치우고 기존 다시 짓기로
    def _empty_tails(self):
        self.existing["c0020"].clips.clear()
        self.existing["c0030"].children.clear()

    def _copy_into(self, folders, target, keep_originals=True):
        for folder in folders:
            if not keep_originals:
                self.pool._parent_of(folder).children.remove(folder)
            target.children.append(FakeFolder(folder.name))  # 새 ID 사본
        return True

    def _send_watching_deletes(self):
        with mock.patch.object(self.pool, "DeleteFolders", wraps=self.pool.DeleteFolders) as delete:
            result = self._send()
        return result, delete

    def test_first_move_that_copies_empty_bins_cleans_the_copies_then_falls_back(self):
        self._empty_tails()
        self.pool.fail[1] = self._copy_into
        result = self._send()
        self.assertEqual(result["status"], "complete")
        self.assertEqual(self._names(), ["c0010", "c0020", "c0030", "c0040"])
        self.assertEqual((self._staging(), self._records()), ([], []))
        self.assertEqual(len(self.pool.move_calls), 1)  # 돌려놓을 꼬리가 없었다(사본만)

    def test_copy_with_a_clip_stops_without_deleting_any(self):
        self._empty_tails()

        def copy_last_with_clip(folders, target):
            self._copy_into(folders, target)
            target.children[-1].clips.append(self._clip("copied"))
            return True

        self.pool.fail[1] = copy_last_with_clip
        result, delete = self._send_watching_deletes()
        self.assertEqual(result["error_code"], "rebuild_recovery_needed")
        delete.assert_not_called()
        self.assertEqual([f.name for f in self._staging()[0].children], ["c0020", "c0030", "c0040"])
        self.assertIn("다른 곳에 없는 Bin 이나 영상이 있으면 원래 자리로 옮긴 뒤", result["error"])  # 영상이 든 임시 Bin 을 그냥 지우라고 하지 않는다

    def test_same_bins_in_both_places_with_copies_are_not_deleted(self):
        self._empty_tails()

        def both(folders, target):
            target.children.extend(folders)  # 같은 빈(같은 ID)이 두 곳에 보인다
            self._copy_into(folders, target)
            return True

        self.pool.fail[1] = both
        self.pool.fail[2] = lambda folders, target: True  # 되돌리기 이동은 아무것도 안 한다
        result, delete = self._send_watching_deletes()
        self.assertEqual(result["error_code"], "rebuild_recovery_needed")
        delete.assert_not_called()

    def test_bins_that_moved_with_new_ids_are_not_deleted(self):
        self._empty_tails()
        self.pool.fail[1] = lambda folders, target: self._copy_into(folders, target, keep_originals=False)
        result, delete = self._send_watching_deletes()
        self.assertEqual(result["error_code"], "rebuild_recovery_needed")
        delete.assert_not_called()  # 원본이 부모에 없다 — 남은 유일한 빈일 수 있다
        self.assertEqual([f.name for f in self._staging()[0].children], ["c0020", "c0030", "c0040"])

    def test_a_bin_that_existed_before_the_move_is_not_taken_for_a_copy(self):
        elsewhere = self._add(self._add(self.pool.root, "사람 빈"), "c0020")  # 다른 부모의 같은 이름 빈 빈
        self._empty_tails()

        def move_then_user_moves_in(folders, target):
            self.pool.do_move(folders, target)
            self.pool.do_move([elsewhere], target)  # 사람이 옮겨 넣음 — 첫 이동 전부터 있던 ID
            self._copy_into(folders[1:], target)  # 나머지 이름은 꼬리와 하나씩 맞게
            return False

        self.pool.fail[1] = move_then_user_moves_in
        result, delete = self._send_watching_deletes()
        self.assertEqual(result["error_code"], "rebuild_recovery_needed")
        delete.assert_not_called()
        self.assertIn(elsewhere, self._staging()[0].children)

    def test_names_that_do_not_match_the_tails_one_to_one_stop(self):
        self._empty_tails()
        self.pool.fail[1] = lambda folders, target: self._copy_into(folders[:2], target)  # 꼬리 셋 중 둘만 사본
        result, delete = self._send_watching_deletes()
        self.assertEqual(result["error_code"], "rebuild_recovery_needed")
        delete.assert_not_called()

    def test_an_empty_bin_not_named_like_a_tail_stops(self):
        def move_then_extra(folders, target):
            self.pool.do_move(folders, target)
            target.children.append(FakeFolder("사람이 만든 Bin"))
            return False

        self.pool.fail[1] = move_then_extra
        result, delete = self._send_watching_deletes()
        self.assertEqual(result["error_code"], "rebuild_recovery_needed")
        delete.assert_not_called()
        self.assertIn("사람이 만든 Bin", [f.name for f in self._staging()[0].children])

    def test_copies_left_by_the_second_move_are_not_deleted(self):
        self._empty_tails()

        def back_with_copies(folders, target):
            staging = self.pool._parent_of(folders[0])
            self.pool.do_move(folders, target)
            for folder in folders:
                staging.children.append(FakeFolder(folder.name))  # 원본은 부모로, 임시 빈에 새 ID 사본
            return False

        self.pool.fail[2] = back_with_copies
        result = self._send()
        self.assertEqual(result["error_code"], "rebuild_recovery_needed")  # 두 번째 이동 사본은 범위 밖 — 지금처럼 멈춤
        self.assertEqual(len(self._staging()[0].children), 4)

    def test_unreadable_bin_list_before_the_move_keeps_copies(self):
        self._empty_tails()
        self.pool.fail[1] = self._copy_into
        with mock.patch.object(resolve_bridge, "_folder_ids", side_effect=RuntimeError("API 끊김")):
            result, delete = self._send_watching_deletes()
        self.assertEqual(result["error_code"], "rebuild_recovery_needed")
        delete.assert_not_called()

    def test_slow_bin_list_turns_copy_cleanup_off_but_sorting_goes_on(self):
        with mock.patch.object(resolve_bridge, "_FOLDER_IDS_BUDGET", -1.0):  # 이미 상한을 넘김
            self._assert_sorted_and_clean(self._send())
        self._assert_old_bins_kept()  # 평소 빠른 길 그대로(옮기기만)

    def test_a_copy_that_fills_up_after_the_check_stops_further_deletes(self):
        self._empty_tails()
        self.pool.fail[1] = self._copy_into
        real, deleted = self.pool.DeleteFolders, []

        def delete_then_fill(folders):
            deleted.extend(folders)
            done = real(folders)
            if len(deleted) == 1:  # 첫 사본을 지운 뒤 다음 사본에 클립이 들어왔다
                self._staging()[0].children[0].clips.append(self._clip("late"))
            return done

        with mock.patch.object(self.pool, "DeleteFolders", side_effect=delete_then_fill):
            result = self._send()
        self.assertEqual(result["error_code"], "rebuild_recovery_needed")
        self.assertEqual(len(deleted), 1)
        self.assertEqual(self._names(), ["c0020", "c0030", "c0040"])  # 원본 그대로
        self.assertTrue(self._records())

    # 되돌리기가 멈추면 본 것을 기록에 남긴다(다음 실패의 원인을 가리려고)
    def test_stopped_restore_keeps_what_it_saw_in_the_record(self):
        self._stop_with_tails_in_staging()
        record = json.loads(self._records()[0].read_text(encoding="utf-8"))
        first = record["first_move"]
        self.assertIs(first["returned"], False)
        self.assertEqual(([name for _uid, name in first["staging"]], first["parent"]), (["c0020", "c0030", "c0040"], []))
        after = record["after_restore"]
        self.assertEqual([name for _uid, name in after["staging"]], ["c0020", "c0030", "c0040"])
        self.assertIn("되돌리지 못했습니다", after["recovery"])

    def _stop_without_notes(self, error):
        real = resolve_bridge._write_recovery_record

        def no_notes(path, record):
            if "after_restore" in record:
                raise error
            return real(path, record)

        with mock.patch.object(resolve_bridge, "_write_recovery_record", side_effect=no_notes):
            result = self._stop_with_tails_in_staging()
        self.assertEqual((result["error_code"], Path(result["rebuild_recovery_record"]).is_file()), ("rebuild_recovery_needed", True))
        self.assertNotIn("after_restore", json.loads(self._records()[0].read_text(encoding="utf-8")))

    def test_notes_that_cannot_be_written_keep_the_same_stop(self):
        self._stop_without_notes(OSError("디스크 가득"))

    def test_notes_that_cannot_be_serialized_keep_the_same_stop(self):
        self._stop_without_notes(TypeError("직렬화 실패"))

    def test_seen_writes_the_read_error_instead_of_failing(self):
        folder = FakeFolder("x")
        folder.GetSubFolderList = lambda: None
        self.assertIsInstance(resolve_bridge._seen(folder), str)


class FastBinSortContractTests(unittest.TestCase):
    def test_fast_sort_is_on_only_for_builds_that_passed_the_real_resolve_test(self):
        # 시험 프로젝트에서 실기기 시험을 통과한 판만 넣는다(Codex 설계 v3 C). 넣을 때 이 시험도 같은 커밋에서 고친다.
        self.assertEqual(resolve_bridge._MOVE_FOLDERS_TESTED, frozenset({("21", "1", "1", "10", "")}))  # 2026-10-16 통과
        self.assertNotIn(("21", "1", "1", "9", ""), resolve_bridge._MOVE_FOLDERS_TESTED)  # 같은 21.1.1 의 다른 빌드는 아니다


@unittest.skipUnless(os.name == "nt", "tasklist 확인은 Windows 전용")
class ProcessCheckEncodingTests(unittest.TestCase):
    def test_korean_not_running_message_in_utf8_mode_means_not_running(self):
        # 10-16 현장: 한국어 Windows 는 Resolve 가 꺼져 있으면 tasklist 가 '정보: …'를 CP949 로 낸다. 배치가 PYTHONUTF8=1 로
        #  허브를 띄우므로 엄격 UTF-8 해석이면 읽기 스레드가 죽고(0xc1) stdout=None → '꺼져 있음' 대신 예외로 끝났다.
        import subprocess
        import sys

        real_run = subprocess.run

        def run_like_utf8_mode(_args, **kwargs):
            kwargs.setdefault("encoding", "utf-8")  # PYTHONUTF8=1 에서 text=True 의 기본
            kwargs["timeout"] = 30  # 자식 파이썬 기동 — 2초 제한은 부하 중 시험만 흔든다
            child = "import sys; sys.stdout.buffer.write(b'\\xc1\\xa4\\xba\\xb8: \\xc1\\xf6\\xc1\\xa4')"  # '정보: 지정'(CP949)
            return real_run([sys.executable, "-c", child], **kwargs)

        with mock.patch("ctypes.WinDLL", side_effect=OSError("unavailable")), \
                mock.patch.object(resolve_bridge.subprocess, "run", run_like_utf8_mode):
            self.assertIs(resolve_bridge._resolve_process_running(), False)


@unittest.skipUnless(os.name == "nt", "Toolhelp32 구조체는 Windows 전용")
class ProcessSnapshotTests(unittest.TestCase):
    def kernel(self, names):
        import ctypes
        rows = iter(names)
        kernel = mock.Mock()
        kernel.CreateToolhelp32Snapshot.return_value = 0x123456789  # 64비트 핸들을 자르지 않는다.
        kernel.CloseHandle.return_value = True

        def walk(_handle, pointer):
            entry = pointer._obj
            self.assertEqual(entry.dwSize, ctypes.sizeof(entry))
            name = next(rows, None)
            if name is None:
                ctypes.set_last_error(18)
                return False
            entry.szExeFile = name
            return True

        kernel.Process32FirstW.side_effect = walk
        kernel.Process32NextW.side_effect = walk
        return kernel

    def test_names_end_of_list_signatures_and_handle_cleanup(self):
        import ctypes
        from ctypes import wintypes
        for names, expected in [(["rEsOlVe.ExE", "other.exe"], True),
                                (["other.exe", "Resolve.exe"], True),
                                (["resolve.exe.bak", "myresolve.exe"], False), ([], False)]:
            with self.subTest(names=names):
                kernel = self.kernel(names)
                with mock.patch("ctypes.WinDLL", return_value=kernel) as load, \
                        mock.patch.object(resolve_bridge.subprocess, "run") as tasklist:
                    self.assertIs(resolve_bridge._resolve_process_running(), expected)
                load.assert_called_once_with("kernel32", use_last_error=True)
                tasklist.assert_not_called()
                kernel.CreateToolhelp32Snapshot.assert_called_once_with(2, 0)
                kernel.CloseHandle.assert_called_once_with(0x123456789)
                self.assertEqual(kernel.CreateToolhelp32Snapshot.argtypes, [wintypes.DWORD, wintypes.DWORD])
                self.assertIs(kernel.CreateToolhelp32Snapshot.restype, wintypes.HANDLE)
                entry_type = kernel.Process32FirstW.argtypes[1]._type_
                self.assertEqual(kernel.Process32NextW.argtypes, [wintypes.HANDLE, ctypes.POINTER(entry_type)])
                self.assertIs(kernel.Process32FirstW.restype, wintypes.BOOL)
                self.assertIs(kernel.Process32NextW.restype, wintypes.BOOL)
                self.assertEqual(kernel.CloseHandle.argtypes, [wintypes.HANDLE])
                self.assertIs(kernel.CloseHandle.restype, wintypes.BOOL)
                if ctypes.sizeof(ctypes.c_void_p) == 8:
                    self.assertEqual(ctypes.sizeof(entry_type), 568)
                    self.assertEqual(entry_type.th32DefaultHeapID.offset, 16)
                    self.assertEqual(entry_type.szExeFile.offset, 44)

    def test_any_snapshot_failure_falls_back_and_preserves_tasklist_tristate(self):
        import ctypes
        for failure in ("load", "invalid", "null", "snapshot", "first", "next", "first_error", "next_error", "close"):
            for expected in (True, False, None):
                with self.subTest(failure=failure, expected=expected):
                    kernel = self.kernel(["other.exe"])
                    ctypes.set_last_error(5)
                    if failure == "invalid":
                        kernel.CreateToolhelp32Snapshot.return_value = ctypes.c_void_p(-1).value
                    elif failure == "null":
                        kernel.CreateToolhelp32Snapshot.return_value = None
                    elif failure == "snapshot":
                        kernel.CreateToolhelp32Snapshot.side_effect = RuntimeError("snapshot")
                    elif failure in {"first", "next"}:
                        getattr(kernel, "Process32FirstW" if failure == "first" else "Process32NextW").side_effect = RuntimeError("walk")
                    elif failure in {"first_error", "next_error"}:
                        walk = getattr(kernel, "Process32FirstW" if failure == "first_error" else "Process32NextW")
                        walk.side_effect = None
                        walk.return_value = False  # ERROR_ACCESS_DENIED는 '없음'이 아니다.
                    elif failure == "close":
                        kernel.CloseHandle.return_value = False
                    with mock.patch("ctypes.WinDLL", return_value=kernel, side_effect=OSError("load") if failure == "load" else None), \
                            mock.patch.object(resolve_bridge.subprocess, "run") as tasklist:
                        if expected is None:
                            tasklist.side_effect = OSError("tasklist")
                        else:
                            tasklist.return_value.stdout = '"Resolve.exe","123"' if expected else "no tasks"
                        self.assertIs(resolve_bridge._resolve_process_running(), expected)
                    tasklist.assert_called_once_with(
                        ["tasklist", "/FI", "IMAGENAME eq Resolve.exe", "/FO", "CSV", "/NH"],
                        check=False, capture_output=True, text=True, errors="replace", timeout=2,
                        creationflags=getattr(resolve_bridge.subprocess, "CREATE_NO_WINDOW", 0))
                    if failure in {"load", "invalid", "null", "snapshot"}:
                        kernel.CloseHandle.assert_not_called()
                    else:
                        kernel.CloseHandle.assert_called_once_with(0x123456789)


class ProcessCheckPlatformTests(unittest.TestCase):
    def test_non_windows_does_not_load_ctypes_or_run_tasklist(self):
        with mock.patch.object(resolve_bridge, "os") as platform, \
                mock.patch("ctypes.WinDLL", create=True) as load, \
                mock.patch.object(resolve_bridge.subprocess, "run") as tasklist:
            platform.name = "posix"
            self.assertIsNone(resolve_bridge._resolve_process_running())
            load.assert_not_called()
            tasklist.assert_not_called()


if __name__ == "__main__":
    unittest.main()
