"""에셋 트리 캐시와 동시 요청 합치기 회귀 테스트."""

import tempfile
import threading
import time
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

from fastapi import BackgroundTasks

from app.routers import assets
from app.services import asset_tree


class AssetTreeCacheTests(unittest.TestCase):
    def setUp(self):
        self.assets_root = Path("test-assets-root")
        self.folders = ("captures", "imports")
        self.project_root = Path("test-project-root")
        asset_tree.invalidate_combined_tree(self.assets_root, self.folders)
        asset_tree.invalidate_project_tree(self.project_root)

    def tearDown(self):
        asset_tree.invalidate_combined_tree(self.assets_root, self.folders)
        asset_tree.invalidate_project_tree(self.project_root)

    def test_combined_tree_concurrent_reads_scan_once(self):
        expected = [{"name": "captures", "type": "dir", "path": "captures", "children": []}]

        def slow_scan(_assets_root, _folders, **_kwargs):
            time.sleep(0.03)
            return expected

        with patch.object(asset_tree, "_scan_combined_internal_children", side_effect=slow_scan) as scan:
            with ThreadPoolExecutor(max_workers=5) as pool:
                results = list(
                    pool.map(
                        lambda _: asset_tree.read_combined_tree(
                            self.assets_root, self.folders
                        ),
                        range(5),
                    )
                )

        self.assertEqual(scan.call_count, 1)
        self.assertTrue(all(result is expected for result in results))

    def test_combined_tree_invalidation_forces_rescan(self):
        with patch.object(
            asset_tree,
            "_scan_combined_internal_children",
            side_effect=[[{"name": "first"}], [{"name": "second"}]],
        ) as scan:
            first = asset_tree.read_combined_tree(self.assets_root, self.folders)
            cached = asset_tree.read_combined_tree(self.assets_root, self.folders)
            asset_tree.invalidate_combined_tree(self.assets_root, self.folders)
            second = asset_tree.read_combined_tree(self.assets_root, self.folders)

        self.assertEqual(scan.call_count, 2)
        self.assertEqual(first, cached)
        self.assertNotEqual(first, second)

    def test_combined_invalidation_during_scan_does_not_restore_stale_cache(self):
        scan_started = threading.Event()
        release_stale_scan = threading.Event()
        stale = [{"name": "stale"}]
        current = [{"name": "current"}]
        calls = 0

        def controlled_scan(*_args, **_kwargs):
            nonlocal calls
            calls += 1
            if calls == 1:
                scan_started.set()
                self.assertTrue(release_stale_scan.wait(timeout=1.0))
                return stale
            return current

        with patch.object(
            asset_tree,
            "_scan_combined_internal_children",
            side_effect=controlled_scan,
        ):
            with ThreadPoolExecutor(max_workers=1) as pool:
                stale_read = pool.submit(
                    asset_tree.read_combined_tree,
                    self.assets_root,
                    self.folders,
                )
                self.assertTrue(scan_started.wait(timeout=1.0))
                asset_tree.invalidate_combined_tree(self.assets_root, self.folders)
                release_stale_scan.set()
                self.assertIs(stale_read.result(timeout=1.0), stale)

            refreshed = asset_tree.read_combined_tree(self.assets_root, self.folders)
            cached = asset_tree.read_combined_tree(self.assets_root, self.folders)

        self.assertIs(refreshed, current)
        self.assertIs(cached, current)
        self.assertEqual(calls, 2)

    def test_fresh_combined_read_scans_even_if_cache_appears_while_waiting(self):
        key = asset_tree._combined_key(self.assets_root, self.folders)
        scan_lock = asset_tree._tree_scan_lock(key)
        with asset_tree._TREE_CACHE_LOCK:
            before_epoch = asset_tree._TREE_INVALIDATION_EPOCHS.get(key, 0)
        scan_lock.acquire()
        try:
            with patch.object(
                asset_tree,
                "_scan_combined_internal_children",
                return_value=[{"name": "fresh"}],
            ) as scan:
                with ThreadPoolExecutor(max_workers=1) as pool:
                    future = pool.submit(
                        asset_tree.read_combined_tree,
                        self.assets_root,
                        self.folders,
                        fresh=True,
                    )
                    deadline = time.monotonic() + 1.0
                    epoch_advanced = False
                    while True:
                        with asset_tree._TREE_CACHE_LOCK:
                            epoch = asset_tree._TREE_INVALIDATION_EPOCHS.get(key, 0)
                        if epoch > before_epoch:
                            epoch_advanced = True
                            break
                        if time.monotonic() >= deadline:
                            break
                        time.sleep(0.001)
                    if epoch_advanced:
                        with asset_tree._TREE_CACHE_LOCK:
                            asset_tree._TREE_CACHE[key] = (
                                time.monotonic(),
                                asset_tree.AssetTreeSnapshot([{"name": "appeared"}], True),
                            )
                    scan_lock.release()
                    scan_lock = None
                    result = future.result(timeout=1.0)

            self.assertTrue(epoch_advanced)
            self.assertEqual(result, [{"name": "fresh"}])
            scan.assert_called_once()
        finally:
            if scan_lock is not None:
                scan_lock.release()

    def test_project_tree_concurrent_reads_scan_once(self):
        expected = [{"name": "one.png", "type": "image", "path": "one.png"}]

        def slow_scan(*_args, **_kwargs):
            time.sleep(0.03)
            return expected

        with patch.object(asset_tree, "build_tree", side_effect=slow_scan) as scan:
            with ThreadPoolExecutor(max_workers=5) as pool:
                reads = list(
                    pool.map(
                        lambda _: asset_tree.read_project_tree(self.project_root),
                        range(5),
                    )
                )

        self.assertEqual(scan.call_count, 1)
        self.assertTrue(all(read.children is expected for read in reads))
        self.assertEqual(sum(read.scanned for read in reads), 1)

    def test_matching_scan_preserves_other_policy_cache_and_epoch(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "one.png").write_bytes(b"image")
            hidden = asset_tree.read_project_tree(root, hidden_names={"render"})
            visible = asset_tree.read_project_tree(root)
            cached = dict(asset_tree._TREE_CACHE)
            epochs = dict(asset_tree._TREE_INVALIDATION_EPOCHS)
            (root / "two.png").write_bytes(b"image")
            with patch.object(assets, "_project_dir_info", return_value=(root, True, "test:matching")):
                _directory, snapshot = assets.project_tree_snapshot(SimpleNamespace(), "demo")
            self.assertEqual([node["name"] for node in snapshot.children], ["one.png", "two.png"])
            self.assertTrue(snapshot.complete)
            self.assertEqual(asset_tree._TREE_INVALIDATION_EPOCHS, epochs)
            self.assertEqual(asset_tree._TREE_CACHE.keys(), cached.keys())
            self.assertTrue(all(asset_tree._TREE_CACHE[key] is value for key, value in cached.items()))
            self.assertIs(asset_tree.read_project_tree(root, hidden_names={"render"}).children, hidden.children)
            self.assertIs(asset_tree.read_project_tree(root).children, visible.children)
            asset_tree.invalidate_project_tree(root)

    def test_matching_combined_scan_preserves_cache_and_epoch(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "imports").mkdir()
            (root / "imports" / "one.png").write_bytes(b"image")
            children = asset_tree.read_combined_tree(root, assets._INTERNAL_FOLDERS)
            cached = dict(asset_tree._TREE_CACHE)
            epochs = dict(asset_tree._TREE_INVALIDATION_EPOCHS)
            (root / "imports" / "two.png").write_bytes(b"image")
            with patch.object(assets, "ASSETS_ROOT", root):
                _directory, snapshot = assets.project_tree_snapshot(SimpleNamespace(), assets._COMBINED_INTERNAL)
            self.assertEqual(len(snapshot.children[0]["children"]), 2)
            self.assertTrue(snapshot.complete)
            self.assertEqual(asset_tree._TREE_INVALIDATION_EPOCHS, epochs)
            self.assertEqual(asset_tree._TREE_CACHE.keys(), cached.keys())
            self.assertTrue(all(asset_tree._TREE_CACHE[key] is value for key, value in cached.items()))
            self.assertIs(asset_tree.read_combined_tree(root, assets._INTERNAL_FOLDERS), children)
            asset_tree.invalidate_combined_tree(root, assets._INTERNAL_FOLDERS)

    def test_project_invalidation_during_scan_does_not_restore_stale_cache(self):
        scan_started = threading.Event()
        release_stale_scan = threading.Event()
        stale = [{"name": "stale"}]
        current = [{"name": "current"}]
        calls = 0

        def controlled_scan(*_args, **_kwargs):
            nonlocal calls
            calls += 1
            if calls == 1:
                scan_started.set()
                self.assertTrue(release_stale_scan.wait(timeout=1.0))
                return stale
            return current

        with patch.object(asset_tree, "build_tree", side_effect=controlled_scan):
            with ThreadPoolExecutor(max_workers=1) as pool:
                stale_read = pool.submit(
                    asset_tree.read_project_tree,
                    self.project_root,
                )
                self.assertTrue(scan_started.wait(timeout=1.0))
                asset_tree.invalidate_project_tree(self.project_root)
                release_stale_scan.set()
                self.assertIs(stale_read.result(timeout=1.0).children, stale)

            refreshed = asset_tree.read_project_tree(self.project_root)
            cached = asset_tree.read_project_tree(self.project_root)

        self.assertIs(refreshed.children, current)
        self.assertTrue(refreshed.scanned)
        self.assertIs(cached.children, current)
        self.assertFalse(cached.scanned)
        self.assertEqual(calls, 2)

    def test_fresh_policy_scan_invalidates_inflight_other_policy(self):
        hidden_started = threading.Event()
        release_hidden = threading.Event()
        hidden_calls = 0

        def controlled_scan(*_args, hidden_names=None, **_kwargs):
            nonlocal hidden_calls
            if hidden_names:
                hidden_calls += 1
                if hidden_calls == 1:
                    hidden_started.set()
                    self.assertTrue(release_hidden.wait(timeout=1.0))
                    return [{"name": "stale-hidden"}]
                return [{"name": "current-hidden"}]
            return [{"name": "fresh-visible"}]

        with patch.object(asset_tree, "build_tree", side_effect=controlled_scan):
            with ThreadPoolExecutor(max_workers=1) as pool:
                stale_hidden = pool.submit(
                    asset_tree.read_project_tree,
                    self.project_root,
                    hidden_names={"render"},
                )
                self.assertTrue(hidden_started.wait(timeout=1.0))
                visible = asset_tree.read_project_tree(self.project_root, fresh=True)
                release_hidden.set()
                self.assertEqual(
                    stale_hidden.result(timeout=1.0).children,
                    [{"name": "stale-hidden"}],
                )

            refreshed_hidden = asset_tree.read_project_tree(
                self.project_root,
                hidden_names={"render"},
            )

        self.assertEqual(visible.children, [{"name": "fresh-visible"}])
        self.assertEqual(refreshed_hidden.children, [{"name": "current-hidden"}])
        self.assertEqual(hidden_calls, 2)

    def test_fresh_project_read_scans_even_if_cache_appears_while_waiting(self):
        key = asset_tree._project_key(self.project_root, None)
        scan_lock = asset_tree._tree_scan_lock(key)
        with asset_tree._TREE_CACHE_LOCK:
            before_epoch = asset_tree._TREE_INVALIDATION_EPOCHS.get(
                asset_tree._epoch_key(key),
                0,
            )
        scan_lock.acquire()
        try:
            with patch.object(
                asset_tree,
                "build_tree",
                return_value=[{"name": "fresh"}],
            ) as scan:
                with ThreadPoolExecutor(max_workers=1) as pool:
                    future = pool.submit(
                        asset_tree.read_project_tree,
                        self.project_root,
                        fresh=True,
                    )
                    deadline = time.monotonic() + 1.0
                    epoch_advanced = False
                    while True:
                        with asset_tree._TREE_CACHE_LOCK:
                            epoch = asset_tree._TREE_INVALIDATION_EPOCHS.get(
                                asset_tree._epoch_key(key),
                                0,
                            )
                        if epoch > before_epoch:
                            epoch_advanced = True
                            break
                        if time.monotonic() >= deadline:
                            break
                        time.sleep(0.001)
                    if epoch_advanced:
                        with asset_tree._TREE_CACHE_LOCK:
                            asset_tree._TREE_CACHE[key] = (
                                time.monotonic(),
                                asset_tree.AssetTreeSnapshot([{"name": "appeared"}], True),
                            )
                    scan_lock.release()
                    scan_lock = None
                    result = future.result(timeout=1.0)

            self.assertTrue(epoch_advanced)
            self.assertEqual(result.children, [{"name": "fresh"}])
            self.assertTrue(result.scanned)
            scan.assert_called_once()
        finally:
            if scan_lock is not None:
                scan_lock.release()

    def test_project_tree_keeps_display_policies_in_separate_caches(self):
        def scan_for_policy(*_args, hidden_names=None, **_kwargs):
            policy = "hide-render" if hidden_names else "show-render"
            return [{"name": policy}]

        with patch.object(asset_tree, "build_tree", side_effect=scan_for_policy) as scan:
            hidden = asset_tree.read_project_tree(
                self.project_root, hidden_names={"render"}
            )
            visible = asset_tree.read_project_tree(self.project_root)
            hidden_cached = asset_tree.read_project_tree(
                self.project_root, hidden_names={"render"}
            )
            visible_cached = asset_tree.read_project_tree(self.project_root)
            asset_tree.invalidate_project_tree(self.project_root)
            asset_tree.read_project_tree(
                self.project_root, hidden_names={"render"}
            )
            asset_tree.read_project_tree(self.project_root)

        self.assertEqual(hidden.children, [{"name": "hide-render"}])
        self.assertEqual(visible.children, [{"name": "show-render"}])
        self.assertIs(hidden.children, hidden_cached.children)
        self.assertIs(visible.children, visible_cached.children)
        self.assertEqual(scan.call_count, 4)

    def test_reading_ahead_opens_folders_together_and_keeps_order_and_failures(self):
        """앞서 읽기(2026-12-24)는 시점만 바꾼다 — 형제 폴더를 함께 열어도 순서·실패 수는 그대로다."""
        real = asset_tree.os.scandir
        together = threading.Barrier(2)  # 하나씩 열면 짝이 안 맞아 깨진다

        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as tmp:
            root = Path(tmp)
            for i in range(6):
                for name in ("ok", "denied"):
                    (root / f"s{i}" / name).mkdir(parents=True)
                    (root / f"s{i}" / name / "a.png").write_bytes(b"x")
            (root / "_hidden" / "deep").mkdir(parents=True)

            def scandir(path):
                self.assertNotIn("_hidden", Path(path).parts)
                if Path(path).name == "denied":
                    raise PermissionError("isolated")
                if Path(path).parent == root:
                    together.wait(timeout=10)
                return real(path)

            status = [0, 0]
            with patch.object(asset_tree.os, "scandir", side_effect=scandir):
                tree = asset_tree.build_tree(root, "", _status=status)

        self.assertEqual(status, [0, 6])
        self.assertEqual([node["path"] for node in tree], [f"s{i}" for i in range(6)])
        self.assertEqual(
            [[(c["path"], [f["path"] for f in c["children"]]) for c in node["children"]] for node in tree],
            [[(f"s{i}/denied", []), (f"s{i}/ok", [f"s{i}/ok/a.png"])] for i in range(6)],
        )

    def test_interrupted_listing_counts_entry_and_listing_failures(self):
        broken = SimpleNamespace(name="broken", path="broken", is_symlink=Mock(side_effect=OSError("kind")))
        with patch.object(asset_tree.ScanAhead, "read", return_value=([broken], OSError("listing"))):
            status = [0, 0]
            self.assertEqual(asset_tree.build_tree(self.project_root, "", _status=status), [])
        self.assertEqual(status, [0, 2])

    def test_stuck_read_ahead_is_bounded_and_does_not_block_other_scans(self):
        """앞서 읽는 스레드가 모두 멈춘 NAS 에 붙잡혀도 8개로 끝나고, 다른 폴더는 직접 읽어 끝난다."""
        real = asset_tree.os.scandir
        release = threading.Event()
        entered = threading.Semaphore(0)

        def helpers():
            return [t for t in threading.enumerate() if t.name == "scan-ahead"]

        for thread in helpers():  # 앞 시험의 스레드가 자리를 비운 뒤 시작
            thread.join(10)
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as tmp:
            for i in range(20):
                (Path(tmp) / "nas" / f"s{i:02}").mkdir(parents=True)
            (Path(tmp) / "local" / "shots").mkdir(parents=True)
            (Path(tmp) / "local" / "shots" / "frame.png").write_bytes(b"image")

            def scandir(path):
                if Path(path).parent.name == "nas":
                    entered.release()
                    release.wait(30)
                return real(path)

            try:
                with patch.object(asset_tree.os, "scandir", side_effect=scandir):
                    with asset_tree.ScanAhead(lambda _entry: True) as ahead:
                        ahead.read(Path(tmp) / "nas")
                        for _ in range(8):
                            self.assertTrue(entered.acquire(timeout=10))
                    for _ in range(3):
                        tree = asset_tree.build_tree(Path(tmp) / "local", "")
                    self.assertEqual(len(helpers()), 8)
                    self.assertTrue(all(t.daemon for t in helpers()))  # 앱 종료를 붙잡지 않는다
                    release.set()
                    for thread in helpers():
                        thread.join(10)
            finally:
                release.set()
            self.assertEqual(helpers(), [])
            self.assertFalse(entered.acquire(blocking=False))  # 끝난 훑기의 남은 폴더는 읽지 않는다
        self.assertEqual(tree[0]["children"][0]["path"], "shots/frame.png")

    def test_tree_reply_does_not_wait_for_thumbnail_preparation(self):
        """대상 모으기는 응답 뒤 한 번 — 전엔 응답 전에 파일마다 NAS 에 다시 물어 4,552개에서 14초였다(2026-12-24)."""
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as tmp:
            root = Path(tmp)
            (root / "shots").mkdir()
            (root / "sound.wav").write_bytes(b"audio")
            background = BackgroundTasks()
            with (
                patch.object(assets, "_project_dir_info", return_value=(root, False, "test:demo")),
                patch("app.services.asset_watcher.watch"),
                patch.object(assets.thumbs, "_PREWARM_RECENT", {}),
                patch.object(assets.thumbs, "prewarm_asset_thumbs") as prewarm,
                patch.object(assets.asset_tree, "collect_media", wraps=asset_tree.collect_media) as collect,
            ):
                # 그림이 없는 폴더는 5분 제한을 차지하지 않는다 — 곧 들어온 첫 그림을 미리 굽게.
                assets.project_tree(SimpleNamespace(), background, project="demo", fresh=True)
                self.assertEqual(background.tasks, [])
                (root / "shots" / "frame.png").write_bytes(b"image")
                for _ in range(2):
                    assets.project_tree(SimpleNamespace(), background, project="demo", fresh=True)
                collect.assert_not_called()
                self.assertEqual(len(background.tasks), 1)
                background.tasks[0].func()
            asset_tree.invalidate_project_tree(root)
            prewarm.assert_called_once_with([(root.resolve() / "shots" / "frame.png", "image")])

    def test_build_tree_keeps_media_and_hides_internal_entries(self):
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as tmp:
            root = Path(tmp)
            (root / "shots").mkdir()
            (root / "shots" / "frame.png").write_bytes(b"image")
            (root / "clip.MP4").write_bytes(b"video")
            (root / "sound.wav").write_bytes(b"audio")
            (root / "notes.txt").write_text("ignore", encoding="utf-8")
            (root / "README.md").write_text("ignore", encoding="utf-8")
            (root / "_internal").mkdir()
            (root / "_internal" / "hidden.png").write_bytes(b"image")

            tree = asset_tree.build_tree(root, "")

        self.assertEqual(
            [(node["name"], node["type"]) for node in tree],
            [("shots", "dir"), ("clip.MP4", "video"), ("sound.wav", "audio")],
        )
        self.assertEqual(tree[0]["children"][0]["path"], "shots/frame.png")
        self.assertIn("version", tree[1])

    def test_build_tree_keeps_davinci_root_but_not_its_internal_database_folders(self):
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as tmp:
            root = Path(tmp)
            (root / "@davinci" / "Resolve Projects" / "Users").mkdir(parents=True)
            (root / "@davinci" / "Resolve Projects" / "Users" / "hidden.png").write_bytes(
                b"hidden"
            )
            (root / "shots").mkdir()
            (root / "shots" / "frame.png").write_bytes(b"visible")

            tree = asset_tree.build_tree(root, "")

        by_name = {node["name"]: node for node in tree}
        self.assertEqual(by_name["@davinci"]["children"], [])
        self.assertEqual(by_name["shots"]["children"][0]["name"], "frame.png")

    def test_build_tree_does_not_hide_nested_folder_with_davinci_name(self):
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as tmp:
            root = Path(tmp)
            nested = root / "shots" / "@davinci"
            nested.mkdir(parents=True)
            (nested / "frame.png").write_bytes(b"visible")

            tree = asset_tree.build_tree(root, "")

        self.assertEqual(
            tree[0]["children"][0]["children"][0]["path"],
            "shots/@davinci/frame.png",
        )

    def test_assets_router_uses_tree_service_without_changing_response(self):
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as tmp:
            root = Path(tmp)
            (root / "frame.png").write_bytes(b"image")
            asset_tree.invalidate_project_tree(root)
            with (
                patch.object(
                    assets,
                    "_project_dir_info",
                    return_value=(root, False, "test:demo"),
                ),
                patch("app.services.asset_watcher.watch") as watch,
                patch.object(assets.thumbs, "prewarm_recently", return_value=True),
            ):
                result = assets.project_tree(
                    SimpleNamespace(),
                    BackgroundTasks(),
                    project="demo",
                    fresh=True,
                )
            asset_tree.invalidate_project_tree(root)

        self.assertEqual(result["project"], "demo")
        self.assertEqual(result["name"], root.name)
        self.assertEqual(result["children"][0]["path"], "frame.png")
        watch.assert_called_once_with(
            root,
            "demo",
            hide_render=False,
            registration_id="test:demo",
        )

    def test_assets_router_hides_mosaic_only_for_target_project(self):
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as tmp:
            root = Path(tmp)
            (root / "MOSAIC").mkdir()
            (root / "MOSAIC" / "old.png").write_bytes(b"old")
            (root / "Reference").mkdir()
            (root / "Reference" / "new.png").write_bytes(b"new")
            with (
                patch.object(
                    assets,
                    "_project_dir_info",
                    return_value=(root, False, "test:project"),
                ),
                patch("app.services.asset_watcher.watch"),
                patch.object(assets.thumbs, "prewarm_recently", return_value=True),
            ):
                target = assets.project_tree(
                    SimpleNamespace(),
                    BackgroundTasks(),
                    project="뻘뻘뻘",
                    fresh=True,
                )
                other = assets.project_tree(
                    SimpleNamespace(),
                    BackgroundTasks(),
                    project="다른 프로젝트",
                    fresh=True,
                )
            asset_tree.invalidate_project_tree(root)

            self.assertEqual([node["name"] for node in target["children"]], [])
            self.assertEqual(
                [node["name"] for node in other["children"]],
                ["MOSAIC", "Reference"],
            )
            self.assertTrue((root / "MOSAIC" / "old.png").is_file())
            self.assertTrue((root / "Reference" / "new.png").is_file())

    def test_target_auto_project_keeps_render_hidden_too(self):
        self.assertEqual(
            assets._tree_hidden_names("뻘뻘뻘", auto_project=True),
            {"mosaic", "reference", "render", "imp_cap"},
        )

    def test_combined_assets_router_registers_internal_folder_watches(self):
        expected = [{"name": "captures", "type": "dir", "children": []}]
        with (
            patch("app.services.asset_watcher.watch_combined") as watch_combined,
            patch.object(asset_tree, "read_combined_tree_snapshot", return_value=asset_tree.AssetTreeSnapshot(expected, False)),
        ):
            result = assets.project_tree(
                SimpleNamespace(),
                BackgroundTasks(),
                project=assets._COMBINED_INTERNAL,
                fresh=False,
            )

        self.assertEqual(result["children"], expected)
        self.assertTrue(result["complete"])
        watch_combined.assert_called_once_with(
            assets.ASSETS_ROOT,
            assets._COMBINED_INTERNAL,
            tuple(assets._INTERNAL_FOLDERS),
        )

    def test_router_preserves_incomplete_tree_status_for_folder_counts(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            for snapshot in (asset_tree.AssetTreeSnapshot([], False, truncated=True),
                             asset_tree.AssetTreeSnapshot([], False, failures=1)):
                with (
                    patch.object(assets, "_project_dir_info", return_value=(root, False, None)),
                    patch("app.services.asset_watcher.watch"),
                    patch.object(asset_tree, "read_project_tree_snapshot", return_value=snapshot),
                    patch("app.services.asset_watcher.watch_combined"),
                    patch.object(asset_tree, "read_combined_tree_snapshot", return_value=snapshot),
                ):
                    for project in ("temporary", assets._COMBINED_INTERNAL):
                        result = assets.project_tree(SimpleNamespace(), BackgroundTasks(), project=project, fresh=False)
                        self.assertFalse(result["complete"])


if __name__ == "__main__":
    unittest.main()
