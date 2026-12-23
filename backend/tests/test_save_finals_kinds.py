"""완료 탭 '공유 저장 · 최종 저장'(설계: docs/EXPORT_SYNC_DESIGN.md).

여기서 고정하는 규칙:
- 종류는 final(최종) · shared(공유 중이지만 최종은 아님 — 보류 포함). 두 집합은 겹치지 않는다.
- 공유본은 컷 폴더 안의 `shared/` 에 저장한다. 최종본의 경로는 종전 그대로다.
- '이미 저장'은 이름만으로 정하지 않는다: 대장이 그 경로를 기억하거나, 각인의 gen_id 가 다른 생성물이 아닐 때만.
  각인이 다른 생성물이면 conflict — 건너뛰지도 덮어쓰지도 않는다.
- 위임 모드에서 kind=shared 는 서버가 응답에 kind 를 되돌려 줄 때만 믿는다(구서버는 최종 목록을 준다).
"""
from __future__ import annotations

import asyncio
from contextlib import ExitStack
import os
import re
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from fastapi import HTTPException

from app import db, repo
from app.repo import manage as repo_manage
from app.routers import manage as manage_router
from app.services import export_names, file_stamp, final_export, project_folders


def v2(kind: str, seq: int) -> str:
    """§7 이름 — 픽스처의 프로젝트 `P1` · 컷 `ep/c1` · 작업자 이름 없음(`noname`). 번호는 종류와 무관한 한 줄이다."""
    return f"P1_ep_c1_{kind}_noname_{seq:03d}.png"


def save_both():
    """서로 다른 두 폴더 저장 API의 결과를 합쳐 이름·중복 방지 계약을 그대로 검사한다."""
    parts = [asyncio.run(manage_router.save_finals("p1", mock.Mock(), kind=kind)) for kind in ("final", "shared")]
    return {key: parts[0][key] + parts[1][key] for key in ("saved", "skipped", "errors")}


class SaveFinalsKindTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(ignore_cleanup_errors=True)
        self.old_db = os.environ.get("CONTENT_HUB_DB")
        os.environ["CONTENT_HUB_DB"] = os.path.join(self.tmp.name, "content_hub.db")
        db.flush_pool()
        db.init_db()
        repo.ensure_default_worker()
        with db.get_connection() as conn:
            repo_manage._ensure_schema(conn)
            conn.execute("INSERT INTO project(id, name, kind, archived) VALUES('p1','P1','team',0)")

            def gen(gid, *, is_final=0, shared=False, held=0, status="done"):
                conn.execute(
                    "INSERT INTO generation(id, worker_id, prompt, status, created_at, sort_ts, creator_uid, project_id, "
                    "folder_path, is_final, is_held, job_id) VALUES(?, 'me', 'p', ?, '2026-06-30T00:00:00Z', 1.0, 'u_me', 'p1', 'ep/c1', ?, ?, ?)",
                    (gid, status, is_final, held, "job-" + gid),
                )
                conn.execute("INSERT INTO asset(id, generation_id, type, file_path) VALUES(?,?,'image',?)", ("a_" + gid, gid, "/media/" + gid + ".png"))
                if shared:
                    conn.execute("INSERT INTO share(id, generation_id, shared_by) VALUES(?,?,'me')", ("s_" + gid, gid))

            gen("final0000001", is_final=1, shared=True)   # 최종 — final 에만
            gen("shared000001", shared=True)               # 공유 — shared
            gen("held00000001", shared=True, held=1)       # 보류 — 공유의 하위 상태라 shared 에 포함
            gen("private00001")                            # 공유 안 함 — 어디에도 없음
            gen("running00001", shared=True, status="running")  # 생성 미완료 — 제외
        repo_manage.list_tasks("p1", include_archived=True)  # 폴더 자동 작업 물질화

    def tearDown(self):
        db.flush_pool()
        if self.old_db is None:
            os.environ.pop("CONTENT_HUB_DB", None)
        else:
            os.environ["CONTENT_HUB_DB"] = self.old_db
        db.flush_pool()
        self.tmp.cleanup()

    def test_kinds_are_disjoint_and_held_counts_as_shared(self):
        ids = lambda kind: {f["gen_id"] for f in final_export.finals_to_export("p1", kind)}  # noqa: E731
        self.assertEqual(ids("final"), {"final0000001"})
        self.assertEqual(ids("shared"), {"shared000001", "held00000001"})
        self.assertEqual(final_export.final_to_export("p1", "held00000001")["kind"], "shared")  # 바이트 중계는 종류를 안 가린다
        self.assertIsNone(final_export.final_to_export("p1", "held00000001", "final"))
        self.assertIsNone(final_export.final_to_export("p1", "private00001"))

    def test_shared_files_go_to_shared_subfolder_and_final_path_is_unchanged(self):
        self.assertEqual(project_folders.export_folder("ep/c1", "final"), "ep/c1")
        self.assertEqual(project_folders.export_folder("ep\\c1/", "shared"), "ep/c1/shared")
        self.assertEqual(project_folders.export_folder("", "shared"), "")  # 폴더 없는 것은 어차피 저장 불가
        facts = manage_router._save_finals_targets_facts("p1", "shared")
        self.assertEqual({t["kind"] for t in facts}, {"shared"})
        self.assertEqual({t["folder_path"] for t in facts}, {"ep/c1"})  # 폴더 좁히기(_only_in_folder)는 컷 폴더 기준 그대로

    def test_same_name_file_of_another_generation_is_a_conflict_not_saved(self):
        dest = Path(self.tmp.name) / "c1_final0000001.png"
        self.assertEqual(manage_router._dest_state(dest, "final0000001", {}), "missing")
        dest.write_bytes(b"x")
        with mock.patch.object(file_stamp, "read_stamp", return_value={file_stamp.KEY_GEN: "final0000001-other"}):
            self.assertEqual(manage_router._dest_state(dest, "final0000001", {}), "conflict")
            # 이 PC 가 그 경로에 저장했다고 대장이 기억하면 각인을 읽지 않는다(NAS 의 영상에 ffmpeg 를 돌리지 않는다)
            self.assertEqual(manage_router._dest_state(dest, "final0000001", {"final0000001": str(dest)}), "saved")
        with mock.patch.object(file_stamp, "read_stamp", return_value={file_stamp.KEY_GEN: "final0000001"}):
            self.assertEqual(manage_router._dest_state(dest, "final0000001", {}), "saved")
        with mock.patch.object(file_stamp, "read_stamp", return_value={}):  # 각인 이전 파일·다른 PC 의 각인 실패본
            self.assertEqual(manage_router._dest_state(dest, "final0000001", {}), "saved")

    def test_targets_route_echoes_kind_and_rejects_unknown(self):
        request = mock.Mock()
        with mock.patch.object(manage_router, "_require_project_read"):
            out = manage_router.save_finals_targets("p1", request, kind="shared")
            self.assertEqual((out["kind"], {t["gen_id"] for t in out["targets"]}), ("shared", {"shared000001", "held00000001"}))
            self.assertEqual(manage_router.save_finals_targets("p1", request)["kind"], "final")
            with self.assertRaises(HTTPException) as ctx:
                manage_router.save_finals_targets("p1", request, kind="everything")
            self.assertEqual(ctx.exception.status_code, 400)

    def test_old_server_ignoring_kind_never_feeds_finals_into_shared(self):
        old_server = {"targets": [{"gen_id": "final0000001", "folder_path": "ep/c1", "filename": "c1_final0000001.png", "reason": None}]}
        with mock.patch.object(manage_router._proxy, "proxying", return_value=True), \
                mock.patch.object(manage_router._proxy, "proxy_json", return_value=old_server):
            self.assertEqual(manage_router._save_finals_facts("p1", "shared"), ([], True))  # kind 를 안 되돌려 줌 = 구서버
            facts, outdated = manage_router._save_finals_facts("p1", "final")               # 최종 저장은 구서버에서도 그대로
            self.assertEqual(([t["kind"] for t in facts], outdated), (["final"], False))

    def test_final_request_never_relabels_a_shared_list(self):
        wrong = {"kind": "shared", "targets": []}
        with mock.patch.object(manage_router._proxy, "proxying", return_value=True), mock.patch.object(manage_router._proxy, "proxy_json", return_value=wrong):
            with self.assertRaises(HTTPException) as ctx:
                manage_router._save_finals_facts("p1", "final")
            self.assertEqual(ctx.exception.status_code, 502)

    def test_shared_lookup_failure_keeps_final_status_and_all_keeps_final_result(self):
        real = manage_router._save_finals_facts

        def flaky(project_id, kind="final"):
            if kind == "shared":
                raise HTTPException(status_code=503, detail="공유 서버 응답 없음")
            return real(project_id, kind)

        state = {"render_path": None, "error": None}
        with mock.patch.object(manage_router, "_save_finals_facts", side_effect=flaky), mock.patch.object(project_folders, "render_root_state", return_value=state), mock.patch.object(manage_router, "_require_project_read"):
            status = manage_router.save_finals_status("p1", mock.Mock())
        self.assertEqual((status["shared_supported"], status["shared_error"]), (False, "공유 서버 응답 없음"))
        self.assertEqual([t["gen_id"] for t in status["targets"]], ["final0000001"])  # 최종 목록은 그대로 뜬다

        async def locked(project_id, request, render, folder_path=None, kind="final", run=None, books=None):
            if kind == "shared":
                raise HTTPException(status_code=400, detail="공유 서버 업데이트가 필요합니다")
            return {"saved": 1, "skipped": 0, "errors": []}

        ok_state = {"render_path": self.tmp.name, "error": None}
        with mock.patch.object(manage_router, "_save_finals_locked", side_effect=locked), mock.patch.object(project_folders, "render_root_state", return_value=ok_state), mock.patch.object(manage_router, "_require_project_manage"):
            out = asyncio.run(manage_router.save_finals("p1", mock.Mock(), kind="all"))
            with self.assertRaises(HTTPException):  # 한 종류만 고른 저장은 종전처럼 오류를 그대로 낸다
                asyncio.run(manage_router.save_finals("p1", mock.Mock(), kind="shared"))
        self.assertEqual((out["saved"], [e["gen_id"] for e in out["errors"]]), (1, []))

    def test_compare_reads_only_and_splits_new_leftover_unknown(self):
        render = Path(self.tmp.name) / "Render"
        cut = render / "ep" / "c1"
        (cut / "shared").mkdir(parents=True)
        (cut / "c1_final0000001.png").write_bytes(b"saved")                 # 같음(각인 없음 = 종전처럼 저장된 것으로 본다)
        (cut / "c1_oldfinal0000.png").write_bytes(b"ours-but-not-wanted")   # 폴더에만 남은 우리 파일(최종 해제 등)
        (cut / "shared" / "c1_gone00000000.png").write_bytes(b"ours")       # 폴더에만 남은 우리 공유본
        (cut / "사람이넣은파일.png").write_bytes(b"human")                     # 모르는 파일 — 이름 규칙이 아니다
        (cut / "c1_fakeprefix00.png").write_bytes(b"no-stamp")              # 이름은 맞지만 각인이 없다 — 모르는 파일
        (cut / "c1_x.png.abcd.part").write_bytes(b"temp")                   # 저장 중 임시 파일은 세지 않는다
        (cut / "c1_otherhub0000.png").write_bytes(b"foreign")               # 각인은 있지만 우리 표식(hub)이 아니다 — 모르는 파일
        (cut / "c1_otherproj000.png").write_bytes(b"another-project")       # 각인도 이름도 맞지만 이 PC 의 대장은 **다른 프로젝트**로 기억한다 — 모르는 파일
        (cut / "c1_otherpc00000.png").write_bytes(b"another-pc")            # 각인도 이름도 맞지만 이 PC 의 대장에 없다(다른 PC 가 저장) — 모르는 파일
        (cut / "c1_oldfinal0000.mp4").write_bytes(b"same-gen-other-path")   # 아는 생성물이지만 적어 둔 **그 경로가 아니다** — 모르는 파일
        stamps = {"c1_oldfinal0000.png": "oldfinal0000-full-id", "c1_gone00000000.png": "gone00000000-full-id", "c1_otherproj000.png": "otherproj000-full-id",
                  "c1_otherpc00000.png": "otherpc00000-full-id", "c1_oldfinal0000.mp4": "oldfinal0000-full-id"}
        # 각인에는 프로젝트가 없다 → '우리 파일'의 증거는 이 PC 의 대장뿐이다(2026-09-21 실측 A6: 다른 프로젝트의 파일을 미러가 옮겼다)
        repo_manage.record_export("oldfinal0000-full-id", str((cut / "c1_oldfinal0000.png").resolve()), "p1")
        repo_manage.record_export("gone00000000-full-id", str((cut / "shared" / "c1_gone00000000.png").resolve()), "p1")
        repo_manage.record_export("otherproj000-full-id", str((cut / "c1_otherproj000.png").resolve()), "p2")
        media = Path(self.tmp.name) / "media"
        media.mkdir()
        for gid in ("final0000001", "shared000001", "held00000001"):
            (media / f"{gid}.png").write_bytes(b"src")
        before = sorted(str(f) for f in render.rglob("*"))
        state = {"render_path": str(render), "error": None}
        def read(path):
            if path.name in stamps:
                return {file_stamp.KEY_GEN: stamps[path.name], file_stamp.KEY_HUB: file_stamp.HUB_TAG}
            return {file_stamp.KEY_GEN: "otherhub0000-id"} if path.name == "c1_otherhub0000.png" else {}

        with mock.patch.object(project_folders, "render_root_state", return_value=state), \
                mock.patch.object(manage_router, "MEDIA_DIR", media), \
                mock.patch.object(manage_router, "_require_project_manage"), \
                mock.patch.object(file_stamp, "read_stamp", side_effect=read):
            out = manage_router.save_finals_compare("p1", mock.Mock())
        self.assertEqual(sorted(str(f) for f in render.rglob("*")), before)  # 읽기만 한다
        self.assertEqual({(t["gen_id"], t["folder_path"]) for t in out["to_add"]}, set())
        self.assertEqual({(t["filename"], t["kind"], t["folder_path"]) for t in out["extra"]},
                         {("c1_oldfinal0000.png", "final", "ep/c1")})
        self.assertEqual((out["same"], out["unknown"], out["blocked"], out["shared_supported"]), (1, 6, [], True))
        self.assertFalse(any(key.startswith("_") for item in out["extra"] for key in item))  # 내부 경로는 응답에 안 나간다

    def test_compare_is_local_only_but_targets_and_content_stay_delegated(self):
        from app.routers import _proxy

        self.assertTrue(_proxy.is_local_path("/api/manage/save-finals/compare"))
        self.assertTrue(_proxy.is_local_path("/api/manage/save-finals/mirror"))
        self.assertTrue(_proxy.is_local_path("/api/manage/save-finals"))
        self.assertFalse(_proxy.is_local_path("/api/manage/save-finals/targets"))
        self.assertFalse(_proxy.is_local_path("/api/manage/save-finals/content/abc"))

    def test_missing_local_original_falls_back_to_source_url_or_is_flagged_up_front(self):
        media = Path(self.tmp.name) / "media"
        media.mkdir()
        (media / "final0000001.png").write_bytes(b"src")
        with db.get_connection() as conn:  # 공유본 하나는 힉스필드 원본 주소가 남아 있고, 하나는 아무것도 없다
            conn.execute("UPDATE asset SET source_url='https://cdn.example/shared.png' WHERE generation_id='shared000001'")
        with mock.patch.object(manage_router, "MEDIA_DIR", media):
            self.assertEqual(manage_router._export_source("/media/final0000001.png", None), "/media/final0000001.png")
            self.assertEqual(manage_router._export_source("/media/gone.png", "https://cdn.example/x.png"), "https://cdn.example/x.png")
            self.assertIsNone(manage_router._export_source("/media/gone.png", "ftp://nope"))
            self.assertIsNone(manage_router._export_source("/media/../outside.png", None))  # 미디어 폴더 밖은 원본으로 치지 않는다
            reasons = {t["gen_id"]: t["reason"] for t in manage_router._save_finals_targets_facts("p1", "shared")}
        self.assertIsNone(reasons["shared000001"])  # 원본 주소로 다시 받을 수 있다
        self.assertEqual(reasons["held00000001"], "원본 파일 없음(다시 받을 주소도 없음)")  # 누르기 전에 알린다

        render = Path(self.tmp.name) / "Render"
        render.mkdir()
        fetched = media / "refetched.png"

        async def fake_cache(url):
            if str(url).startswith("https://"):
                fetched.write_bytes(b"from-cdn")
                return "/media/refetched.png"
            return url

        state = {"render_path": str(render), "error": None}
        with mock.patch.object(project_folders, "render_root_state", return_value=state), \
                mock.patch.object(manage_router, "MEDIA_DIR", media), \
                mock.patch.object(manage_router.media_cache, "cache_url", side_effect=fake_cache), \
                mock.patch.object(manage_router, "_require_project_manage"), \
                mock.patch.object(file_stamp, "stamp_file", return_value=True):
            out = asyncio.run(manage_router.save_finals("p1", mock.Mock(), kind="shared"))
        self.assertEqual((out["saved"], [e["gen_id"] for e in out["errors"]]), (1, ["held00000001"]))
        self.assertEqual((render / "ep" / "c1" / "shared" / v2("share", 1)).read_bytes(), b"from-cdn")  # 저장 못 한 것은 번호를 차지하지 않는다

    def _mirror_fixture(self):
        render = Path(self.tmp.name) / "Render"
        cut = render / "ep" / "c1"
        (cut / "shared").mkdir(parents=True)
        media = Path(self.tmp.name) / "media"
        media.mkdir()
        for gid in ("final0000001", "shared000001", "held00000001"):
            (media / f"{gid}.png").write_bytes(b"src-" + gid.encode())
        old = __import__("time").time() - 3600
        names = {"c1_oldfinal0000.png": cut, "c1_unconfirmed0.png": cut, "c1_justsaved000.png": cut, "c1_gone00000000.png": cut / "shared"}
        for name, folder in names.items():
            (folder / name).write_bytes(b"ours-" + name.encode())
            repo_manage.record_export(name.rsplit(".", 1)[0].rsplit("_", 1)[-1] + "-full", str((folder / name).resolve()), "p1")  # 이 PC 가 저장했었다(대장 = 증거)
            if name != "c1_justsaved000.png":  # 방금 쓰인 파일 하나 — 다른 PC 가 막 저장했을 수 있다
                os.utime(folder / name, (old, old))
        (cut / "사람이넣은파일.png").write_bytes(b"human")
        os.utime(cut / "사람이넣은파일.png", (old, old))

        def read(path):
            prefix = path.stem.rsplit("_", 1)[-1]
            if path.name in getattr(self, "_stamps", {}):
                return {file_stamp.KEY_GEN: self._stamps[path.name], file_stamp.KEY_HUB: file_stamp.HUB_TAG}
            return {file_stamp.KEY_GEN: prefix + "-full", file_stamp.KEY_HUB: file_stamp.HUB_TAG} if path.name in names else {}

        patches = [mock.patch.object(project_folders, "render_root_state", return_value={"render_path": str(render), "error": None}),
                   mock.patch.object(manage_router, "MEDIA_DIR", media), mock.patch.object(manage_router, "_require_project_manage"),
                   mock.patch.object(file_stamp, "read_stamp", side_effect=read), mock.patch.object(file_stamp, "stamp_file", return_value=True)]
        return render, cut, patches

    def test_mirror_saves_missing_then_moves_only_confirmed_old_leftovers_to_quarantine(self):
        render, cut, patches = self._mirror_fixture()
        confirm = [{"folder_path": "ep/c1", "filename": "c1_oldfinal0000.png"}, {"folder_path": "ep/c1/shared", "filename": "c1_gone00000000.png"},
                   {"folder_path": "ep/c1", "filename": "c1_justsaved000.png"}, {"folder_path": "ep/c1", "filename": "사람이넣은파일.png"},
                   {"folder_path": "../..", "filename": "evil.png"}]
        with ExitStack() as stack:
            for item in patches:
                stack.enter_context(item)
            out = asyncio.run(manage_router.save_finals_mirror("p1", manage_router.MirrorIn(confirm=confirm), mock.Mock()))
        self.assertEqual((out["saved"], out["errors"], out["skipped_recent"]), (1, [], 1))  # 없는 최종 1개 저장 · 방금 쓰인 파일은 안 옮김
        self.assertEqual({(m["folder_path"], m["filename"]) for m in out["moved"]}, {("ep/c1", "c1_oldfinal0000.png")})
        bucket = render / out["quarantine"]
        self.assertTrue(out["quarantine"].startswith("_mvhub_removed/"))
        self.assertEqual((bucket / "ep" / "c1" / "c1_oldfinal0000.png").read_bytes(), b"ours-c1_oldfinal0000.png")  # 지우지 않고 옮긴다
        self.assertEqual(list((cut / "shared").iterdir()), [cut / "shared" / "c1_gone00000000.png"])
        self.assertEqual((cut / "shared" / "c1_gone00000000.png").read_bytes(), b"ours-c1_gone00000000.png")
        for kept in ("c1_unconfirmed0.png", "c1_justsaved000.png", "사람이넣은파일.png", v2("fin", 1)):
            self.assertTrue((cut / kept).is_file(), kept)  # 확인 안 받은 것·방금 쓰인 것·사람 파일·대상 파일은 그대로
        self.assertFalse(list((render / "_mvhub_sync").glob("*.lock")))  # 잠금은 풀렸다

    def test_updates_ignore_shared_and_mirror_moves_only_released_local_final(self):
        render, cut, patches = self._numbered_fixture()
        shared = cut / "shared"
        shared.mkdir(exist_ok=True)
        kept = shared / v2("share", 12)
        kept.write_bytes(b"shared")
        repo_manage.record_export("shared000001", str(kept.resolve()), "p1")
        foreign = cut / "c1_foreign00000.png"
        foreign.write_bytes(b"foreign")
        old = __import__("time").time() - 3600
        with ExitStack() as stack:
            for item in patches:
                stack.enter_context(item)
            for kind, saved in (("all", 1), ("update", 0)):
                out = asyncio.run(manage_router.save_finals("p1", mock.Mock(), kind=kind))
                self.assertEqual((out["saved"], out["skipped"], out["errors"]), (saved, 1 - saved, []))
            local, = cut.glob("*_fin_*.png")  # 공유 파일이 점유한 번호는 건너뛴다.
            for path in (kept, local, foreign):
                os.utime(path, (old, old))
            with db.get_connection() as conn:
                conn.execute("UPDATE generation SET is_final=0 WHERE id='final0000001'")
            def read(path):
                gid = {local.name: "final0000001", kept.name: "shared000001", foreign.name: "foreign00000"}[path.name]
                return {file_stamp.KEY_GEN: gid, file_stamp.KEY_HUB: file_stamp.HUB_TAG}
            stack.enter_context(mock.patch.object(file_stamp, "read_stamp", side_effect=read))
            scan = manage_router.save_finals_compare("p1", mock.Mock())
            self.assertEqual([e["filename"] for e in scan["extra"]], [local.name])
            self.assertEqual((scan["same"], scan["to_add"], scan["unknown"]), (0, [], 1))
            confirm = [{"folder_path": p.parent.relative_to(render).as_posix(), "filename": p.name}
                       for p in (local, kept, foreign)]
            moved = asyncio.run(manage_router.save_finals_mirror("p1", manage_router.MirrorIn(confirm=confirm), mock.Mock()))
            self.assertEqual([e["filename"] for e in moved["moved"]], [local.name])
            self.assertTrue((render / moved["quarantine"] / "ep" / "c1" / local.name).exists())
            self.assertEqual(list(shared.iterdir()), [kept])
            self.assertEqual(kept.read_bytes(), b"shared")
            self.assertEqual(foreign.read_bytes(), b"foreign")

    def test_compare_lists_excluded_final_under_shared_and_never_moves_it(self):
        render, cut, patches = self._numbered_fixture()
        path = cut / "shared" / "final.png"
        path.write_bytes(b"untouched")
        with db.get_connection() as conn:
            conn.execute("UPDATE generation SET folder_path='ep/c1/ShArEd' WHERE id='final0000001'")
        with ExitStack() as stack:
            for item in patches:
                stack.enter_context(item)
            scan = manage_router.save_finals_compare("p1", mock.Mock())
            self.assertEqual([e["gen_id"] for e in scan["blocked"]], ["final0000001"])
            self.assertIn("shared", scan["blocked"][0]["reason"])
            self.assertEqual((scan["to_add"], scan["extra"], scan["same"]), ([], [], 0))
            for kind in ("all", "update"):
                self.assertEqual(asyncio.run(manage_router.save_finals("p1", mock.Mock(), kind=kind))["saved"], 0)
            out = asyncio.run(manage_router.save_finals_mirror("p1", manage_router.MirrorIn(confirm=[
                {"folder_path": "ep/c1/shared", "filename": path.name}]), mock.Mock()))
            self.assertEqual((out["saved"], out["moved"]), (0, []))
        self.assertEqual(list(path.parent.iterdir()), [path])
        self.assertEqual(path.read_bytes(), b"untouched")

    def test_observed_same_path_reassigns_project_without_changing_ownership(self):
        render, cut, patches = self._numbered_fixture()
        gid = "final0000001"
        path = cut / "c1_final0000001.png"
        path.write_bytes(b"already here")
        with ExitStack() as stack:
            for item in patches:
                stack.enter_context(item)
            for observed in (True, False):
                repo_manage.record_export(gid, str(path.resolve()), "old", observed=observed)
                before = repo_manage.export_records([gid], project_id="old")[gid]
                self.assertEqual(bool(before[1]), not observed)
                self.assertEqual(manage_router.save_finals_compare("p1", mock.Mock())["same"], 1)
                self.assertEqual(repo_manage.export_records([gid], project_id="p1")[gid], before)
                self.assertEqual(repo_manage.export_records([gid], project_id="old"), {})
                self.assertEqual(repo_manage.export_places("old"), ([], []))
                self.assertEqual(bool(repo_manage.export_places("p1")[0]), not observed)

    def test_discovered_other_pc_final_never_becomes_local_cleanup_evidence(self):
        render, cut, patches = self._numbered_fixture()
        path = cut / "c1_final0000001.png"
        path.write_bytes(b"other-pc")
        with ExitStack() as stack:
            for item in patches:
                stack.enter_context(item)
            stack.enter_context(mock.patch.object(file_stamp, "read_stamp", return_value={
                file_stamp.KEY_GEN: "final0000001", file_stamp.KEY_HUB: file_stamp.HUB_TAG}))
            self.assertEqual(manage_router.save_finals_compare("p1", mock.Mock())["same"], 1)
            self.assertEqual(asyncio.run(manage_router.save_finals("p1", mock.Mock(), kind="update"))["skipped"], 1)
            with db.get_connection() as conn:
                conn.execute("UPDATE generation SET is_final=0 WHERE id='final0000001'")
            self.assertEqual(manage_router.save_finals_compare("p1", mock.Mock())["extra"], [])
            self.assertEqual(path.read_bytes(), b"other-pc")

    def test_mirror_never_takes_over_a_lock_and_only_releases_its_own(self):
        render, cut, patches = self._mirror_fixture()
        lock = manage_router._nas_lock_path(render.resolve(), "p1")
        lock.parent.mkdir()
        lock.write_text("someone-else", encoding="ascii")
        stale = __import__("time").time() - 3600
        os.utime(lock, (stale, stale))  # 한 시간 된 잠금 — 그래도 넘겨받지 않는다(살아 있는 긴 미러일 수 있다)
        with ExitStack() as stack:
            for item in patches:
                stack.enter_context(item)
            with self.assertRaises(HTTPException) as ctx:
                asyncio.run(manage_router.save_finals_mirror("p1", manage_router.MirrorIn(confirm=[]), mock.Mock()))
        self.assertEqual(ctx.exception.status_code, 409)
        self.assertIn("지우세요", str(ctx.exception.detail))  # 죽은 잠금은 사람이 지운다 — 어디를 지울지 알려 준다
        self.assertEqual(lock.read_text(encoding="ascii"), "someone-else")
        self.assertFalse(list(cut.glob("*_fin_*")))  # 잠금을 못 잡으면 저장도 하지 않는다
        # 내 잠금이 중간에 남의 것으로 바뀌었으면(누가 손으로 지우고 다른 PC 가 잡음) 풀 때 건드리지 않는다
        lock.unlink()
        mine, token = manage_router._nas_lock_acquire(render.resolve(), "p1")
        mine.write_text("another-pc", encoding="ascii")
        manage_router._nas_lock_release(mine, token)
        self.assertTrue(mine.exists())
        mine.write_text(token, encoding="ascii")
        manage_router._nas_lock_release(mine, token)
        self.assertFalse(mine.exists())

    def test_mirror_keeps_existing_file_of_a_target_that_lost_its_original(self):
        render, cut, patches = self._mirror_fixture()
        # 보류 대상의 원본이 사라졌다(저장 불가) — 그런데 예전에 저장해 둔 파일은 폴더에 있다
        (Path(self.tmp.name) / "media" / "held00000001.png").unlink()
        kept = cut / "shared" / "c1_held00000001.png"
        kept.write_bytes(b"saved-earlier")
        old = __import__("time").time() - 3600
        os.utime(kept, (old, old))
        (Path(self.tmp.name) / "media" / "final0000001.png").unlink()
        final = cut / "c1_final0000001.png"
        final.write_bytes(b"final-earlier")
        os.utime(final, (old, old))
        repo_manage.record_export("final0000001", str(final.resolve()), "p1")
        self._stamps = {kept.name: "held00000001", final.name: "final0000001"}
        with ExitStack() as stack:
            for item in patches:
                stack.enter_context(item)
            scan = manage_router._save_finals_scan("p1", render)
            self.assertNotIn(kept.name, {e["filename"] for e in scan["extra"]})  # 지금도 대상인 파일 — 남은 것이 아니다
            self.assertEqual([item["gen_id"] for item in scan["blocked"]], ["final0000001"])
            self.assertNotIn(final.name, {e["filename"] for e in scan["extra"]})
            confirm = [{"folder_path": "ep/c1/shared", "filename": kept.name}, {"folder_path": "ep/c1", "filename": final.name}]
            out = asyncio.run(manage_router.save_finals_mirror("p1", manage_router.MirrorIn(confirm=confirm), mock.Mock()))
        self.assertEqual(final.read_bytes(), b"final-earlier")
        self.assertEqual(out["moved"], [])
        self.assertEqual(kept.read_bytes(), b"saved-earlier")

    def test_mirror_skips_a_file_that_changed_after_the_scan(self):
        root = Path(self.tmp.name)
        path = root / "c1_leftover0000.png"
        path.write_bytes(b"x")
        old = __import__("time").time() - 3600
        os.utime(path, (old, old))
        scan = {"_root": root, "same": 9, "extra": [{"gen_id": "leftover0000-full", "folder_path": "", "filename": path.name, "_path": path}]}
        confirm = [{"folder_path": "", "filename": path.name}]
        # 훑은 뒤 그 자리에 다른 생성물의 파일이 들어왔다(구버전 앱이 mtime 을 보존한 채 복사) — 옮기지 않는다
        with mock.patch.object(file_stamp, "read_stamp", return_value={file_stamp.KEY_GEN: "leftover0000-OTHER", file_stamp.KEY_HUB: file_stamp.HUB_TAG}):
            out = manage_router._mirror_move(scan, confirm, allow_many=False)
        self.assertEqual((out["moved"], [e["reason"] for e in out["errors"]]), ([], ["옮기지 않음: 비교한 뒤 파일이 바뀌었습니다"]))
        self.assertTrue(path.is_file())
        with mock.patch.object(file_stamp, "read_stamp", return_value={file_stamp.KEY_GEN: "leftover0000-full", file_stamp.KEY_HUB: file_stamp.HUB_TAG}):
            out = manage_router._mirror_move(scan, confirm, allow_many=False)
        self.assertEqual(len(out["moved"]), 1)
        self.assertFalse(path.exists())

    def test_mirror_puts_back_a_file_that_was_swapped_at_the_moment_of_moving(self):
        root = Path(self.tmp.name)
        path = root / "c1_leftover0000.png"
        path.write_bytes(b"swapped-in")
        old = __import__("time").time() - 3600
        os.utime(path, (old, old))
        scan = {"_root": root, "same": 9, "extra": [{"gen_id": "leftover0000-full", "folder_path": "", "filename": path.name, "_path": path}]}
        ours = {file_stamp.KEY_GEN: "leftover0000-full", file_stamp.KEY_HUB: file_stamp.HUB_TAG}
        other = {file_stamp.KEY_GEN: "leftover0000-OTHER", file_stamp.KEY_HUB: file_stamp.HUB_TAG}
        # 옮기기 전 확인은 통과했는데, 실제로 옮겨진 파일은 다른 생성물이다(확인과 이름 바꾸기 사이에 구버전 앱이 교체)
        with mock.patch.object(file_stamp, "read_stamp", side_effect=[ours, other]):
            out = manage_router._mirror_move(scan, [{"folder_path": "", "filename": path.name}], allow_many=False)
        self.assertEqual(out["moved"], [])
        self.assertIn("제자리로 돌려놓았습니다", out["errors"][0]["reason"])
        self.assertEqual(path.read_bytes(), b"swapped-in")  # 남의 파일은 제자리에 그대로

    def test_mirror_keeps_the_save_result_when_the_second_scan_breaks(self):
        render, cut, patches = self._mirror_fixture()
        real = manage_router._save_finals_scan
        calls = []

        def scan(project_id, render_path):
            calls.append(1)
            if len(calls) == 2:
                raise OSError("NAS 가 끊겼습니다")
            return real(project_id, render_path)

        with ExitStack() as stack:
            for item in patches:
                stack.enter_context(item)
            stack.enter_context(mock.patch.object(manage_router, "_save_finals_scan", side_effect=scan))
            out = asyncio.run(manage_router.save_finals_mirror("p1", manage_router.MirrorIn(confirm=[{"folder_path": "ep/c1", "filename": "c1_oldfinal0000.png"}]), mock.Mock()))
        self.assertEqual((out["saved"], out["moved"]), (1, []))  # 저장은 끝났고 결과를 잃지 않는다
        self.assertIn("다시 비교하세요", out["errors"][0]["reason"])
        self.assertTrue((cut / "c1_oldfinal0000.png").is_file())  # 정리는 하지 않았다
        self.assertFalse(list((render / "_mvhub_sync").glob("*.lock")))  # 그래도 잠금은 풀린다

    def test_mirror_asks_again_when_it_would_remove_more_than_it_keeps(self):
        scan = {"_root": Path(self.tmp.name), "same": 1, "extra": []}
        old = __import__("time").time() - 3600
        for i in range(6):
            path = Path(self.tmp.name) / f"c1_leftover{i:04d}.png"
            path.write_bytes(b"x")
            os.utime(path, (old, old))
            scan["extra"].append({"gen_id": f"g{i}", "folder_path": "", "filename": path.name, "_path": path})
        confirm = [{"folder_path": "", "filename": e["filename"]} for e in scan["extra"]]
        with self.assertRaises(HTTPException) as ctx:
            manage_router._mirror_move(scan, confirm, allow_many=False)
        self.assertEqual(ctx.exception.status_code, 409)
        self.assertTrue(all(e["_path"].is_file() for e in scan["extra"]))  # 아무것도 안 옮겼다

    def test_status_checks_recorded_files_once_per_folder_including_older_targets(self):
        render = Path(self.tmp.name).resolve() / "Render"
        cut = render / "ep" / "c1"
        cut.mkdir(parents=True)
        (cut.parent / "c2").mkdir()
        facts = []
        for i in range(24):
            gid = f"g{i:011d}"
            folder = "ep/c1" if i < 23 else "ep/c2"
            name = f"c1_{gid}.png"
            facts.append(dict(gen_id=gid, kind="final", folder_path=folder, filename=name))
            repo_manage.record_export(gid, str(render / folder / name), "p1")
        (cut / facts[0]["filename"]).write_bytes(b"file")
        with mock.patch.object(project_folders, "render_root_state", return_value={"render_path": str(render)}), \
                mock.patch.object(manage_router, "_require_project_read"), mock.patch.object(manage_router, "export_permissions"), \
                mock.patch.object(manage_router, "_save_finals_facts", side_effect=[(facts, False), ([], False)]), \
                mock.patch.object(os, "scandir", wraps=os.scandir) as scan:
            status = manage_router.save_finals_status("p1", mock.Mock())
        self.assertCountEqual(scan.call_args_list, [mock.call(cut), mock.call(render / "ep" / "c2")])
        self.assertEqual([t["missing"] for t in status["targets"]], [False] + [True] * 23)
        self.assertTrue(all(t["saved"] for t in status["targets"]))
        self.assertEqual(status["history"], [])

    def test_status_keeps_legacy_targets_and_caps_only_past_records(self):
        render = Path(self.tmp.name).resolve() / "Render"
        cut = render / "ep" / "c1"
        cut.mkdir(parents=True)
        kept = cut / "legacy.png"
        kept.write_bytes(b"file")
        with db.get_connection() as conn:
            conn.executemany(
                "INSERT INTO final_export(gen_id, dest_path, exported_at, project_id) VALUES(?,?,?,?)",
                [("legacy", str(kept), "2026-12-21", None)]
                + [(f"current{i}", str(cut / f"current{i}.png"), "2026-12-21", "p1") for i in range(21)]
                + [(f"old{i:02d}", str(cut / f"old{i:02d}.png"), f"2026-11-{i + 1:02d}", "p1") for i in range(22)],
            )
        facts = [{"gen_id": gid, "folder_path": "ep/c1", "filename": gid + ".png"}
                 for gid in ["legacy"] + [f"current{i}" for i in range(21)]]
        with mock.patch.object(project_folders, "render_root_state", return_value={"render_path": str(render)}), \
                mock.patch.object(manage_router, "_require_project_read"), mock.patch.object(manage_router, "export_permissions"), \
                mock.patch.object(manage_router, "_save_finals_facts", side_effect=[(facts, False), ([], False)]):
            status = manage_router.save_finals_status("p1", mock.Mock())
        legacy = status["targets"][0]
        self.assertEqual((legacy["saved"], legacy["missing"], legacy["saved_at"]), (True, False, "2026-12-21"))
        self.assertEqual([h["gen_id"] for h in status["history"]], [f"old{i:02d}" for i in range(21, 1, -1)])
        self.assertEqual(status["history_remaining"], 2)

    def test_status_ignores_other_project_and_unattributed_non_target_records(self):
        render = Path(self.tmp.name).resolve() / "Render"
        render.mkdir()
        kept = render / "cut" / "foreign.png"
        with db.get_connection() as conn:
            conn.executemany(
                "INSERT INTO final_export(gen_id, dest_path, exported_at, project_id) VALUES(?,?,?,?)",
                [("foreign", str(kept), "2026-12-21", "p2"),
                 ("orphan", str(kept.with_name("orphan.png")), "2026-12-21", None),
                 ("private00001", str(kept.with_name("linked.png")), "2026-12-21", None)],
            )
        facts = [{"gen_id": "foreign", "folder_path": "cut", "filename": kept.name}]
        with mock.patch.object(project_folders, "render_root_state", return_value={"render_path": str(render)}), \
                mock.patch.object(manage_router, "_require_project_read"), mock.patch.object(manage_router, "export_permissions"), \
                mock.patch.object(manage_router, "_save_finals_facts", side_effect=[(facts, False), ([], False)]):
            status = manage_router.save_finals_status("p1", mock.Mock())
        target, = status["targets"]
        self.assertEqual((target["saved"], target["filename"]), (False, ""))
        self.assertEqual([h["gen_id"] for h in status["history"]], ["private00001"])

    def test_status_hides_history_until_both_target_lists_are_complete(self):
        repo_manage.record_export("could-be-shared", str(Path(self.tmp.name) / "Render" / "cut" / "saved.png"), "p1")
        for facts in (
            [([], False), ([], True)],
            [([], True)],
            [HTTPException(401)],
            [([], False), HTTPException(401)],
            [([], False), HTTPException(503)],
        ):
            with self.subTest(facts=facts), \
                    mock.patch.object(project_folders, "render_root_state", return_value={"render_path": ""}), \
                    mock.patch.object(manage_router, "AUTH_ENABLED", False), \
                    mock.patch.object(manage_router, "_require_project_read"), mock.patch.object(manage_router, "export_permissions"), \
                    mock.patch.object(manage_router, "_save_finals_facts", side_effect=facts):
                self.assertEqual(manage_router.save_finals_status("p1", mock.Mock())["history"], [])

    def test_status_marks_unreadable_history_unverified(self):
        render = Path(self.tmp.name).resolve() / "Render"
        render.mkdir()
        repo_manage.record_export("old", str(render / "cut" / "old.png"), "p1")
        for path in ("", str(render)):
            with self.subTest(path=path), \
                    mock.patch.object(project_folders, "render_root_state", return_value={"render_path": path}), \
                    mock.patch.object(manage_router, "_require_project_read"), mock.patch.object(manage_router, "export_permissions"), \
                    mock.patch.object(manage_router, "_save_finals_facts", return_value=([], False)), \
                    mock.patch.object(os, "scandir", side_effect=PermissionError):
                status = manage_router.save_finals_status("p1", mock.Mock())
                self.assertIsNone(status["history"][0]["exists"])

    def test_status_rechecks_folder_after_not_found(self):
        render = Path(self.tmp.name).resolve() / "Render"
        cut = render / "cut"
        cut.mkdir(parents=True)
        exists = cut / "again.png"
        exists.write_bytes(b"file")
        repo_manage.record_export("again", str(exists), "p1")
        repo_manage.record_export("unknown", str(cut / "unverified.png"), "p1")
        real_scandir = os.scandir
        for second_error, recovered in ((None, True), (PermissionError(), None), (FileNotFoundError(), False)):
            with self.subTest(second_error=second_error), \
                    mock.patch.object(project_folders, "render_root_state", return_value={"render_path": str(render)}), \
                    mock.patch.object(manage_router, "_require_project_read"), mock.patch.object(manage_router, "export_permissions"), \
                    mock.patch.object(manage_router, "_save_finals_facts", return_value=([], False)), \
                    mock.patch.object(os, "scandir") as scan:
                attempts = [FileNotFoundError(), second_error]

                def scan_folder(folder):
                    failure = attempts.pop(0)
                    if failure is not None:
                        raise failure
                    return real_scandir(folder)

                scan.side_effect = scan_folder
                status = manage_router.save_finals_status("p1", mock.Mock())
                self.assertEqual(scan.call_args_list, [mock.call(cut)] * 2)
                self.assertEqual({h["gen_id"]: h["exists"] for h in status["history"]},
                                 {"again": recovered, "unknown": False if recovered is False else None})

    def test_unreadable_folder_and_disconnected_render_do_not_prove_missing(self):
        render = Path(self.tmp.name).resolve() / "Render"
        dest = render / "ep" / "c1" / "one.png"
        self.assertEqual(manage_router._export_presence(render, [dest]), {})
        render.mkdir()
        for failure in (PermissionError(), OSError("offline")):
            with mock.patch.object(os, "scandir", side_effect=failure) as scan:
                self.assertEqual(manage_router._export_presence(render, [dest] * 22), {})
                scan.assert_called_once_with(dest.parent)

    def test_unreachable_render_keeps_recorded_status_and_disables_export(self):
        repo_manage.record_export("g", str(Path(self.tmp.name) / "Render" / "a" / "x.png"), "p1")
        facts = [{"gen_id": "g", "folder_path": "a", "filename": "x.png"}]
        with mock.patch.object(project_folders, "render_root_state", side_effect=PermissionError()), \
                mock.patch.object(manage_router, "_require_project_read"), mock.patch.object(manage_router, "export_permissions"), \
                mock.patch.object(manage_router, "_save_finals_facts", side_effect=[(facts, False), ([], False)]):
            status = manage_router.save_finals_status("p1", mock.Mock())
        target, = status["targets"]
        self.assertEqual((target["saved"], target["missing"], target["filename"]), (True, False, "x.png"))
        self.assertTrue(status["error"])
        self.assertFalse(status["render_path"])

    def test_status_flags_missing_but_only_compare_syncs_the_ledger_to_the_folder(self):
        render = Path(self.tmp.name) / "Render"
        cut = render / "ep" / "c1"
        (cut / "shared").mkdir(parents=True)
        media = Path(self.tmp.name) / "media"
        media.mkdir()
        for gid in ("final0000001", "shared000001", "held00000001"):
            (media / f"{gid}.png").write_bytes(b"src")
        other_pc = cut / "c1_final0000001.png"
        other_pc.write_bytes(b"saved-by-another-pc")  # 다른 PC 가 저장해 둔 파일 — 이 PC 의 대장에는 없다
        gone = cut / "shared" / "c1_shared000001.png"
        repo_manage.record_export("shared000001", str(gone.resolve()), "p1")  # 대장에는 있는데 누가 손으로 지웠다
        state = {"render_path": str(render), "error": None}
        common = [mock.patch.object(project_folders, "render_root_state", return_value=state), mock.patch.object(manage_router, "MEDIA_DIR", media),
                  mock.patch.object(manage_router, "_require_project_read"), mock.patch.object(manage_router, "_require_project_manage")]
        with ExitStack() as stack:
            for item in common:
                stack.enter_context(item)
            # 탭을 열 때: 대상마다 NAS 를 확인하지 않는다(공유본은 수백 건) — 각인도 읽지 않는다
            with mock.patch.object(manage_router, "_dest_state", side_effect=AssertionError("상태 조회가 폴더를 확인했다")), \
                    mock.patch.object(file_stamp, "read_stamp", side_effect=AssertionError("상태 조회가 각인을 읽었다")):
                opened = manage_router.save_finals_status("p1", mock.Mock())["targets"]
                before = {t["gen_id"]: t["saved"] for t in opened}
            self.assertEqual({t["gen_id"] for t in opened if t["missing"]}, {"shared000001"})
            self.assertEqual(before, {"final0000001": False, "shared000001": True, "held00000001": False})  # 대장 그대로(아직 폴더와 안 맞는다)
            self.assertEqual({t["gen_id"] for t in opened if t["saved_at"]}, {"shared000001"})  # 저장한 때는 대장에 적힌 것에만 붙는다
            with mock.patch.object(file_stamp, "read_stamp", return_value={}):
                compare = manage_router.save_finals_compare("p1", mock.Mock())
            self.assertEqual({t["gen_id"] for t in compare["to_add"]}, set())
            after = {t["gen_id"]: t["saved"] for t in manage_router.save_finals_status("p1", mock.Mock())["targets"]}
        self.assertEqual(after, {"final0000001": True, "shared000001": True, "held00000001": False})  # 공유 대장은 그대로다
        self.assertEqual(other_pc.read_bytes(), b"saved-by-another-pc")  # 폴더는 읽기만 했다

    def test_save_writes_each_kind_to_its_folder_and_is_idempotent(self):
        render = Path(self.tmp.name) / "Render"
        media = Path(self.tmp.name) / "media"
        render.mkdir()
        media.mkdir()
        for gid in ("final0000001", "shared000001", "held00000001"):
            (media / f"{gid}.png").write_bytes(b"png-" + gid.encode())
        state = {"render_path": str(render), "error": None}
        with mock.patch.object(project_folders, "render_root_state", return_value=state), \
                mock.patch.object(manage_router, "MEDIA_DIR", media), \
                mock.patch.object(manage_router, "_require_project_manage"), \
                mock.patch.object(manage_router, "_require_project_read"), \
                mock.patch.object(file_stamp, "stamp_file", return_value=True):
            first = save_both()
            again = save_both()
            original = render / "ep" / "c1" / v2("fin", 1)
            original.rename(render / "moved.png")
            missing = manage_router.save_finals_status("p1", mock.Mock())
            self.assertEqual([t["filename"] for t in missing["targets"] if t["missing"]], [original.name])
            restored = asyncio.run(manage_router.save_finals("p1", mock.Mock(), kind="final"))
            self.assertEqual((restored["saved"], restored["errors"]), (1, []))
            status = manage_router.save_finals_status("p1", mock.Mock())
            self.assertFalse(any(t["missing"] for t in status["targets"]))
        self.assertEqual((first["saved"], first["skipped"], first["errors"]), (3, 0, []))
        self.assertEqual((again["saved"], again["skipped"]), (0, 3))
        cut = render / "ep" / "c1"
        # 이름 = <프로젝트>_<폴더 마디 전부>_<fin|share>_<작업자>_<번호 3자리>(§7). 번호는 컷·작업자마다 한 줄 — 종류가 달라도
        # 같은 줄에서 이름을 처음 받은 순서다(최종 001 → 공유 002·003). 공유본은 shared/ 안.
        self.assertEqual(sorted(f.name for f in cut.iterdir() if f.is_file()), [v2("fin", 1)])
        self.assertEqual(sorted(f.name for f in (cut / "shared").iterdir()), [v2("share", 2), v2("share", 3)])
        self.assertEqual(sorted(t["filename"] for t in status["targets"]), [v2("fin", 1), v2("share", 2), v2("share", 3)])
        self.assertTrue(status["shared_supported"])
        self.assertEqual({(t["kind"], t["saved"]) for t in status["targets"]}, {("final", True), ("shared", True)})
        # 표의 '저장한 때' — 대상마다 대장의 저장 시각을 함께 준다(저장 이력은 최근 20건뿐이라 표를 못 채운다)
        self.assertTrue(all(re.fullmatch(r"\d{4}-\d\d-\d\d \d\d:\d\d:\d\d", t["saved_at"]) for t in status["targets"]))

    def test_old_folder_of_a_moved_cut_stays_findable_until_its_file_is_gone(self):
        """컷 폴더가 바뀐 생성물(대장 = 옛 자리) — 비교가 옛 파일을 '폴더에만 남은 것'으로 찾는다. 대장 줄이 지워지거나(비교의 맞추기)
        덮어써져도(저장) 옛 자리는 따로 기억되고, 그 파일이 없어지면 기억도 지운다. (2026-09-21 실측: 종전엔 extra 가 비고 증거까지 지워졌다)"""
        render, cut, patches = self._mirror_fixture()
        old_dir = render / "ep_old" / "c9"  # 지금은 어떤 대상의 폴더도 아니다
        old_dir.mkdir(parents=True)
        long_ago = __import__("time").time() - 3600
        moved_cut, deleted_gen, human = old_dir / "c9_final0000001.png", old_dir / "c9_purged000001.png", old_dir / "메모.png"
        for path in (moved_cut, deleted_gen, human):
            path.write_bytes(b"old-" + path.name.encode())
            os.utime(path, (long_ago, long_ago))
        self._stamps = {moved_cut.name: "final0000001", deleted_gen.name: "purged000001"}
        repo_manage.record_export("final0000001", str(moved_cut.resolve()), "p1")   # 이 PC 가 옛 자리에 저장했었다
        repo_manage.record_export("purged000001", str(deleted_gen.resolve()), "p1")
        repo_manage.record_export("purged000001", str((render / "ep" / "c1" / "c1_purged000001.png").resolve()), "p1")  # 다시 저장 → 옛 자리로 남는다
        repo_manage.purge_generation_sidecar("purged000001")  # 그 생성물은 영구 삭제됐다 — 옛 자리의 단서는 고아 정리 대상이 아니다
        in_old = lambda scan: sorted(e["filename"] for e in scan["extra"] if e["folder_path"] == "ep_old/c9")  # noqa: E731
        with ExitStack() as stack:
            for item in patches:
                stack.enter_context(item)
            first = manage_router.save_finals_compare("p1", mock.Mock())
            again = manage_router.save_finals_compare("p1", mock.Mock())  # 첫 비교가 대장 줄을 지운 뒤에도
            self.assertEqual((in_old(first), in_old(again)), ([moved_cut.name, deleted_gen.name],) * 2)
            self.assertEqual(first["unknown"], again["unknown"])  # 사람 파일은 세기만 한다
            save_both()  # 저장이 대장 줄을 새 경로로 덮어쓴 뒤에도
            self.assertEqual(in_old(manage_router.save_finals_compare("p1", mock.Mock())), [moved_cut.name, deleted_gen.name])
            confirm = [{"folder_path": "ep_old/c9", "filename": name} for name in (moved_cut.name, deleted_gen.name, human.name)]
            out = asyncio.run(manage_router.save_finals_mirror("p1", manage_router.MirrorIn(confirm=confirm), mock.Mock()))
            self.assertEqual(sorted(m["filename"] for m in out["moved"]), [moved_cut.name, deleted_gen.name])
            self.assertTrue(human.is_file())  # 옛 자리는 '어느 폴더를 볼지'만 정한다 — 사람 파일은 옮기지 않는다
            manage_router.save_finals_compare("p1", mock.Mock())
        self.assertEqual(repo_manage.export_places("p1")[1], [])  # 파일이 없어진 옛 자리는 잊는다

    def test_old_places_outside_the_render_folder_are_neither_scanned_nor_forgotten(self):
        render, cut, patches = self._mirror_fixture()
        outside = Path(self.tmp.name) / "OtherRender" / "ep" / "c1" / "c1_final0000001.png"
        repo_manage.record_export("final0000001", str(outside), "p1")
        with ExitStack() as stack:
            for item in patches:
                stack.enter_context(item)
            with mock.patch.object(Path, "is_file", autospec=True, side_effect=lambda path: self.assertNotIn("OtherRender", str(path)) or False):
                manage_router.save_finals_compare("p1", mock.Mock())
        self.assertEqual([path for _, path in repo_manage.export_places("p1")[1]], [str(outside)])  # 렌더 폴더를 되돌릴 수 있다 — 확인도 삭제도 하지 않는다

    def test_old_place_is_forgotten_only_when_its_folder_was_listed_without_that_file(self):
        """옛 저장 자리를 잊는 근거는 '폴더를 열거했는데 없었다'뿐이다 — 폴더가 안 보이는 것(NAS 순간 단절일 수 있다)은 근거가 아니다."""
        render, cut, patches = self._mirror_fixture()
        listed_but_absent = str((cut / "c1_handdeleted0.png").resolve())        # 폴더는 보이는데 그 파일이 없다 → 잊는다
        folder_not_visible = str((render / "ep_offline" / "c2" / "c2_stillthere00.png").resolve())  # 폴더가 안 보인다 → 그대로 둔다
        with db.get_connection() as conn:
            conn.executemany("INSERT INTO final_export_old(dest_path, gen_id, project_id) VALUES(?,?, 'p1')",
                             [(listed_but_absent, "handdeleted0"), (folder_not_visible, "stillthere00")])
        with ExitStack() as stack:
            for item in patches:
                stack.enter_context(item)
            manage_router.save_finals_compare("p1", mock.Mock())
        self.assertEqual([path for _, path in repo_manage.export_places("p1")[1]], [folder_not_visible])

    def test_no_cleanup_when_another_project_uses_the_same_render_folder(self):
        """각인에는 프로젝트가 없다 — 한 렌더 폴더를 두 프로젝트가 쓰면(생성물을 옮겨 간 경우 대장 증거까지 옛 프로젝트에 남는다) 미러는
        어느 파일이 누구 것인지 가릴 수 없다 → 정리 후보를 내지 않고 이유를 말한다. 저장은 그대로 된다. 경로는 글자만 견준다(끝의 /Render·대소문자·구분자 무시)."""
        render, cut, patches = self._mirror_fixture()
        with db.get_connection() as conn:
            conn.execute("INSERT INTO project(id, name, kind, archived) VALUES('p2','둘째 프로젝트','team',0)")
            conn.execute("UPDATE project SET render_root_path=? WHERE id='p1'", (str(render.parent),))
            conn.execute("UPDATE project SET render_root_path=? WHERE id='p2'", (str(render).upper().replace("\\", "/") + "/",))
        confirm = [{"folder_path": "ep/c1", "filename": "c1_oldfinal0000.png"}]
        with ExitStack() as stack:
            for item in patches:
                stack.enter_context(item)
            scan = manage_router.save_finals_compare("p1", mock.Mock())
            out = asyncio.run(manage_router.save_finals_mirror("p1", manage_router.MirrorIn(confirm=confirm), mock.Mock()))
        self.assertEqual(scan["extra"], [])
        self.assertIn("다른 프로젝트가 1개", scan["cleanup_blocked"])
        self.assertNotIn("둘째 프로젝트", scan["cleanup_blocked"])  # 이름은 내보내지 않는다 — 보는 사람에게 안 보이는 프로젝트일 수 있다
        self.assertEqual(len(scan["to_add"]), 1)  # 저장할 것은 그대로 보인다
        self.assertEqual((out["saved"], out["moved"]), (1, []))
        self.assertTrue((cut / "c1_oldfinal0000.png").is_file())
        with db.get_connection() as conn:  # 다른 로컬 폴더 — 드라이브 글자(Z: 등)는 PC 마다 대응이 달라 쓰지 않는다
            conn.execute("UPDATE project SET render_root_path=? WHERE id='p2'", (str(render.parent.parent / "elsewhere"),))
        with ExitStack() as stack:
            for item in patches:
                stack.enter_context(item)
            alone = manage_router.save_finals_compare("p1", mock.Mock())
        self.assertIsNone(alone["cleanup_blocked"])
        self.assertIn("c1_oldfinal0000.png", {e["filename"] for e in alone["extra"]})  # 혼자 쓰는 폴더면 종전처럼 찾는다

    def test_drive_letter_and_unc_forms_of_one_render_folder_are_the_same_folder(self):
        """같은 NAS 폴더를 `Z:` 와 UNC 로 달리 적어도 같은 렌더 폴더다(Codex P1 2026-09-22). 드라이브 대응을 이 PC 에서
        알 수 없으면 같은 폴더일 수 있다고 보고 넣는다(정리를 막는 쪽). 로컬 드라이브는 종전처럼 글자로 견준다."""
        def fake_unc(path):
            head = path[:2].upper()
            if head == "Z:":
                return "\\\\nas\\share" + path[2:]
            return None if head == "Y:" else path

        with db.get_connection() as conn:
            conn.execute("INSERT INTO project(id, name, kind, archived) VALUES('p2','둘째 프로젝트','team',0)")
        cases = [
            ("Z:\\PROJ", "\\\\NAS\\share\\proj\\Render", ["p2"]),  # 같은 폴더를 드라이브·UNC 로
            ("C:\\proj", "C:/PROJ/Render/", ["p2"]),               # 로컬 — 글자로(대소문자·구분자·끝 /Render 무시)
            ("C:\\proj", "C:\\other", []),
            ("C:\\proj", "Y:\\proj", ["p2"]),                      # 모름 → 같을 수 있다
            ("Y:\\proj", "C:\\other", ["p2"]),
            ("C:\\proj", "", []),                                  # 렌더 폴더 없는 프로젝트는 빼고
        ]
        for mine, theirs, expected in cases:
            with self.subTest(mine=mine, theirs=theirs):
                with db.get_connection() as conn:
                    conn.execute("UPDATE project SET render_root_path=? WHERE id='p1'", (mine,))
                    conn.execute("UPDATE project SET render_root_path=? WHERE id='p2'", (theirs,))
                with mock.patch.object(project_folders, "unc_for_drive", side_effect=fake_unc):
                    self.assertEqual(project_folders.projects_sharing_root("p1"), expected)

    def test_ledger_evidence_has_no_row_limit(self):
        """증거 조회는 이력 표시용 상한(list_exports)을 쓰지 않는다 — 대장이 5,000줄을 넘어도 오래된 저장 자리가 '우리 파일'로 남는다."""
        render, cut, patches = self._mirror_fixture()
        with db.get_connection() as conn:
            conn.execute("UPDATE final_export SET exported_at='2000-01-01 00:00:00' WHERE gen_id='oldfinal0000-full'")
            conn.executemany("INSERT INTO final_export(gen_id, dest_path, project_id) VALUES(?,?, 'p1')", [(f"filler{i:06d}", f"X:/elsewhere/f{i}.png") for i in range(5001)])
        with ExitStack() as stack:
            for item in patches:
                stack.enter_context(item)
            out = manage_router.save_finals_compare("p1", mock.Mock())
        self.assertIn("c1_oldfinal0000.png", {e["filename"] for e in out["extra"]})

    def test_status_builds_destinations_without_touching_the_disk(self):
        """탭을 열 때 — 대상 수백 건마다 경로를 디스크에 묻지 않는다(2026-09-21 실측: safe_dest 408건 = 228ms, NAS 면 건마다 왕복)."""
        render = Path(self.tmp.name) / "Render"
        render.mkdir()
        dest = (render / "ep" / "c1" / "c1_final0000001.png").resolve()
        repo_manage.record_export("final0000001", str(dest), "p1")
        real = manage_router._save_finals_facts

        def with_bad_path(project_id, kind="final"):
            facts, outdated = real(project_id, kind)
            bad = {"gen_id": "evil00000001", "kind": kind, "folder_path": "../evil", "filename": "x.png", "reason": None}
            return ([*facts, bad] if kind == "final" else facts), outdated

        media = Path(self.tmp.name) / "media"
        media.mkdir()
        for gid in ("final0000001", "shared000001", "held00000001"):
            (media / f"{gid}.png").write_bytes(b"src")
        state = {"render_path": str(render), "error": None}
        blocked = AssertionError("상태 조회가 대상마다 디스크에 경로를 물었다")
        with mock.patch.object(project_folders, "render_root_state", return_value=state), mock.patch.object(manage_router, "_require_project_read"), \
                mock.patch.object(manage_router, "MEDIA_DIR", media), mock.patch.object(manage_router, "_save_finals_facts", side_effect=with_bad_path), \
                mock.patch.object(project_folders, "safe_dest", side_effect=blocked), mock.patch.object(project_folders, "safe_join", side_effect=blocked):
            targets ={t["gen_id"]: t for t in manage_router.save_finals_status("p1", mock.Mock())["targets"]}
        self.assertEqual((targets["final0000001"]["saved"], bool(targets["final0000001"]["saved_at"])), (True, True))
        self.assertEqual((targets["shared000001"]["saved"], targets["shared000001"]["saved_at"]), (False, None))
        self.assertEqual(targets["evil00000001"]["reason"], "경로 안전성 위반")  # 글자 검증은 그대로다

    def test_ledger_dest_validates_exactly_like_safe_dest(self):
        render = (Path(self.tmp.name) / "Render").resolve()
        cases = [("ep/c1", "a.png"), ("ep\\c1/", "a.png"), ("ep/c1/shared", "한글 이름.mp4"), ("", "a.png"), ("../x", "a.png"), ("ep/./c1", "a.png"), ("Z:/ep", "a.png"),
                 ("/ep/c1", "a.png"), ("ep/c1", ""), ("ep/c1", "../a.png"), ("ep/c1", "b/a.png"), ("ep/c1", "b\\a.png")]
        for folder, name in cases:
            self.assertEqual(project_folders.ledger_dest(render, folder, name), project_folders.safe_dest(render, folder, name), (folder, name))


    # ── 번호 이름(2026-10-08) ─────────────────────────────────────────────────
    def _numbered_fixture(self):
        render = Path(self.tmp.name) / "Render"
        media = Path(self.tmp.name) / "media"
        (render / "ep" / "c1" / "shared").mkdir(parents=True)
        media.mkdir()
        for gid in ("final0000001", "shared000001", "held00000001"):
            (media / f"{gid}.png").write_bytes(b"png-" + gid.encode())
        patches = [mock.patch.object(project_folders, "render_root_state", return_value={"render_path": str(render), "error": None}),
                   mock.patch.object(manage_router, "MEDIA_DIR", media), mock.patch.object(manage_router, "_require_project_manage"),
                   mock.patch.object(manage_router, "_require_project_read"), mock.patch.object(file_stamp, "stamp_file", return_value=False)]
        return render, render / "ep" / "c1", patches

    def _forget_this_pc(self):
        """다른 PC 인 것처럼 — 이 PC 의 저장 대장을 비운다(렌더 폴더와 장부는 NAS 에 그대로)."""
        with db.get_connection() as conn:
            conn.execute("DELETE FROM final_export")
            conn.execute("DELETE FROM final_export_old")

    def test_old_named_files_stay_as_they_are_and_count_as_saved(self):
        render, cut, patches = self._numbered_fixture()
        old = cut / "c1_final0000001.png"
        old.write_bytes(b"saved-before-the-rename-rule")  # 옛 이름으로 이미 저장된 최종본(각인 없음)
        with ExitStack() as stack:
            for item in patches:
                stack.enter_context(item)
            out = save_both()
            status = {t["gen_id"]: (t["saved"], t["filename"]) for t in manage_router.save_finals_status("p1", mock.Mock())["targets"]}
        self.assertEqual((out["saved"], out["skipped"], out["errors"]), (2, 1, []))  # 옛 파일은 다시 저장하지 않는다
        self.assertEqual(sorted(f.name for f in cut.iterdir() if f.is_file()), ["c1_final0000001.png"])  # 이름도 바꾸지 않는다
        self.assertEqual(old.read_bytes(), b"saved-before-the-rename-rule")
        self.assertEqual(status["final0000001"], (True, "c1_final0000001.png"))  # 표에는 실제 이름
        self.assertEqual({name for saved, name in status.values() if saved}, {"c1_final0000001.png", v2("share", 1), v2("share", 2)})  # 옛 파일은 번호를 받지 않는다

    def test_another_pc_knows_a_numbered_file_by_the_registry_not_by_its_name(self):
        render, cut, patches = self._numbered_fixture()
        with ExitStack() as stack:
            for item in patches:
                stack.enter_context(item)
            stack.enter_context(mock.patch.object(file_stamp, "read_stamp", return_value={}))  # 각인 없음(ffmpeg 없는 PC)
            asyncio.run(manage_router.save_finals("p1", mock.Mock(), kind="shared"))
            names = sorted(f.name for f in (cut / "shared").iterdir())
            self._forget_this_pc()
            again = asyncio.run(manage_router.save_finals("p1", mock.Mock(), kind="shared"))
            self.assertEqual((again["saved"], again["skipped"], again["errors"]), (0, 2, []))  # 장부가 이 생성물의 이름이라 하고 확정 표식도 있다
            self.assertEqual(sorted(f.name for f in (cut / "shared").iterdir()), names)
            # 확정 표식이 없으면(장부만 있고 파일은 남이 갖다 놓은 것일 수 있다) 이름이 같다는 것만으로는 인정하지 않는다
            self._forget_this_pc()
            marks = list((render / "_mvhub_sync" / "names2").rglob("d.share.*"))
            self.assertEqual(len(marks), 2)
            for mark in marks:
                mark.unlink()
            blocked = asyncio.run(manage_router.save_finals("p1", mock.Mock(), kind="shared"))
        self.assertEqual((blocked["saved"], blocked["skipped"], {e["reason"] for e in blocked["errors"]}), (0, 0, {manage_router._DEST_CONFLICT}))
        self.assertEqual(sorted(f.name for f in (cut / "shared").iterdir()), names)  # 덮어쓰지도, 다른 번호로 또 저장하지도 않는다

    def test_a_lost_done_mark_is_written_again_when_this_pc_saves_again(self):
        """47회차 — 파일은 확정됐는데 장부의 확정 표식 쓰기가 실패하면(NAS 순간 끊김), 같은 PC 의 다시 저장이 표식을 채운다.
        전엔 이 PC 는 대장으로 '이미 저장됨'만 보고 넘어가, 각인을 못 읽는 다른 PC 에서는 '같은 이름의 다른 파일'로 막혔다."""
        render, cut, patches = self._numbered_fixture()
        marks = lambda: list((render / "_mvhub_sync" / "names2").rglob("d.share.*"))  # noqa: E731
        with ExitStack() as stack:
            for item in patches:
                stack.enter_context(item)
            stack.enter_context(mock.patch.object(file_stamp, "read_stamp", return_value={}))  # 각인 없음(WebP·오디오·ffmpeg 없는 PC)
            lost = manage_router.export_names.RegistryError("NAS 끊김")
            with mock.patch.object(manage_router.export_names.NameBook2, "mark_done", side_effect=lost):
                first = asyncio.run(manage_router.save_finals("p1", mock.Mock(), kind="shared"))
            self.assertEqual((first["saved"], first["errors"], marks()), (2, [], []))  # 저장은 됐고 표식만 없다
            again = asyncio.run(manage_router.save_finals("p1", mock.Mock(), kind="shared"))  # 이 PC 가 다시 저장 — 대장으로 알아본다
            self.assertEqual((again["saved"], again["skipped"], again["errors"], len(marks())), (0, 2, [], 2))  # 표식을 채웠다
            self._forget_this_pc()
            other = asyncio.run(manage_router.save_finals("p1", mock.Mock(), kind="shared"))  # 다른 PC
        self.assertEqual((other["saved"], other["skipped"], other["errors"]), (0, 2, []))  # 전엔 '같은 이름의 다른 파일'

    def test_a_number_already_on_disk_is_skipped_and_never_overwritten(self):
        render, cut, patches = self._numbered_fixture()
        foreign = cut / "shared" / v2("share", 1)
        foreign.write_bytes(b"someone-put-this-here")  # 장부에 없는 파일이 번호 이름을 차지하고 있다
        other_kind = cut / v2("fin", 2)
        other_kind.write_bytes(b"a-final-with-number-2")  # 번호는 종류와 무관한 한 줄 — 컷 폴더의 최종본 번호도 건너뛴다
        with ExitStack() as stack:
            for item in patches:
                stack.enter_context(item)
            out = asyncio.run(manage_router.save_finals("p1", mock.Mock(), kind="shared"))
        self.assertEqual((out["saved"], out["errors"]), (2, []))
        self.assertEqual((foreign.read_bytes(), other_kind.read_bytes()), (b"someone-put-this-here", b"a-final-with-number-2"))
        self.assertEqual(sorted(f.name for f in (cut / "shared").iterdir()), [v2("share", 1), v2("share", 3), v2("share", 4)])

    def test_a_file_dropped_in_after_the_folder_was_listed_fails_that_item_and_is_never_overwritten(self):
        """대상 폴더는 저장 한 번에 한 번만 훑는다(파일마다 훑지 않는다). 그 뒤 장부 없이 다음 번호 이름으로 놓인 파일은 건너뛰지 못한다 —
        덮어쓰지 않고 그 건만 실패하며, 그 파일을 치우면 같은 이름으로 저장된다."""
        render, cut, patches = self._numbered_fixture()
        dropped = cut / "shared" / v2("share", 2)
        real = manage_router.export_names.disk_numbers2
        listed = []

        def listed_then_dropped(folders, project, base, worker):
            found = real(folders, project, base, worker)
            listed.append(folders)
            dropped.write_bytes(b"dropped-in-mid-save")
            return found

        with ExitStack() as stack:
            for item in patches:
                stack.enter_context(item)
            stack.enter_context(mock.patch.object(file_stamp, "read_stamp", return_value={}))
            with mock.patch.object(manage_router.export_names, "disk_numbers2", side_effect=listed_then_dropped):
                out = asyncio.run(manage_router.save_finals("p1", mock.Mock(), kind="shared"))
            self.assertEqual(len(listed), 1)  # 두 건을 저장해도 폴더 열거는 한 번
            self.assertEqual((out["saved"], [e["reason"] for e in out["errors"]]), (1, [manage_router._DEST_CONFLICT]))
            self.assertEqual(dropped.read_bytes(), b"dropped-in-mid-save")
            dropped.unlink()
            again = asyncio.run(manage_router.save_finals("p1", mock.Mock(), kind="shared"))
        self.assertEqual((again["saved"], again["skipped"], again["errors"]), (1, 1, []))
        self.assertEqual(sorted(f.name for f in (cut / "shared").iterdir()), [v2("share", 1), v2("share", 2)])

    def test_a_file_that_appears_at_the_reserved_name_is_not_overwritten(self):
        render, cut, patches = self._numbered_fixture()
        real = manage_router.export_names.commit_new

        def race(tmp, dest):
            if not dest.exists() and dest.name.endswith(".png"):
                dest.write_bytes(b"appeared-in-between")  # 번호를 잡고 받는 사이에 그 이름의 파일이 생겼다
            return real(tmp, dest)

        with ExitStack() as stack:
            for item in patches:
                stack.enter_context(item)
            stack.enter_context(mock.patch.object(file_stamp, "read_stamp", return_value={}))
            stack.enter_context(mock.patch.object(manage_router.export_names, "commit_new", side_effect=race))
            stack.enter_context(mock.patch.object(manage_router.time, "sleep"))
            out = asyncio.run(manage_router.save_finals("p1", mock.Mock(), kind="final"))
        self.assertEqual((out["saved"], [e["reason"] for e in out["errors"]]), (0, [manage_router._DEST_CONFLICT]))
        self.assertEqual((cut / v2("fin", 1)).read_bytes(), b"appeared-in-between")
        self.assertEqual([f.name for f in cut.iterdir() if f.is_file()], [v2("fin", 1)])  # 임시 파일도 남기지 않는다

    # ── 이름 v2(2026-10-13, §7) ───────────────────────────────────────────────
    def test_an_old_server_without_name_facts_keeps_the_previous_names(self):
        """위임 모드에서 서버가 §7 재료(job_id·creator_name·project_name)를 주지 않으면(옛 서버) 추측으로 채우지 않고 §6 이름 그대로 저장한다."""
        render, cut, patches = self._numbered_fixture()
        old_server = {"kind": "final", "targets": [
            {"gen_id": "final0000001", "folder_path": "ep/c1", "filename": "c1_final0000001.png", "media_type": "image", "reason": None}]}
        with ExitStack() as stack:
            for item in patches:
                stack.enter_context(item)
            stack.enter_context(mock.patch.object(manage_router._proxy, "proxying", return_value=True))
            stack.enter_context(mock.patch.object(manage_router._proxy, "proxy_json", side_effect=lambda method, path, **kw:
                {"global_role": "admin"} if path == "/api/auth/me" else old_server))
            stack.enter_context(mock.patch.object(manage_router._proxy, "stream_download", side_effect=lambda path, tmp: tmp.write_bytes(b"from-server")))
            out = asyncio.run(manage_router.save_finals("p1", mock.Mock(), kind="final"))
        self.assertEqual((out["saved"], out["errors"]), (1, []))
        self.assertEqual([f.name for f in cut.iterdir() if f.is_file()], ["ep_c1_fin_001.png"])
        self.assertFalse((render / "_mvhub_sync" / "names2").exists())  # v2 장부는 건드리지도 않는다

    def test_files_saved_under_the_previous_numbered_names_are_not_saved_again(self):
        """§6 이름(`<폴더>_<share|fin>_<번호>`)으로 이미 저장된 파일은 그대로 '저장됨'이다 — §7 이름으로 한 번 더 저장하지 않는다."""
        render, cut, patches = self._numbered_fixture()
        with ExitStack() as stack:
            for item in patches:
                stack.enter_context(item)
            with mock.patch.object(manage_router, "_ident_of", return_value=None):  # 규칙이 바뀌기 전의 저장
                save_both()
            before = sorted(f.name for f in render.rglob("*.png"))
            again = save_both()
            self._forget_this_pc()  # 다른 PC — 옛 장부(names/)와 그 확정 표식으로 알아본다
            other = save_both()
            compare = manage_router.save_finals_compare("p1", mock.Mock())
        self.assertEqual(before, ["ep_c1_fin_001.png", "ep_c1_share_001.png", "ep_c1_share_002.png"])
        self.assertEqual([(o["saved"], o["skipped"], o["errors"]) for o in (again, other)], [(0, 3, [])] * 2)
        self.assertEqual(sorted(f.name for f in render.rglob("*.png")), before)
        self.assertEqual((compare["same"], compare["to_add"], compare["extra"], compare["blocked"]), (1, [], [], []))

    def test_each_worker_has_its_own_number_line_and_a_changed_kind_keeps_the_number(self):
        """번호는 '컷 폴더 × 작업자' 한 줄 — 작업자가 다르면 각자 001 부터다. 공유본이 최종이 되면 종류 글자만 바뀌고 번호는 그대로다."""
        render, cut, patches = self._numbered_fixture()
        with db.get_connection() as conn:
            conn.executemany("INSERT INTO creator(uid, name) VALUES(?,?)", [("u_me", "Jay Lee"), ("u_kim", "김 작가")])
            conn.execute("UPDATE generation SET creator_uid='u_kim' WHERE id='held00000001'")
        with ExitStack() as stack:
            for item in patches:
                stack.enter_context(item)
            save_both()
            first = {t["gen_id"]: t["filename"] for t in manage_router.save_finals_status("p1", mock.Mock())["targets"]}
            with db.get_connection() as conn:
                conn.execute("UPDATE generation SET is_final=1 WHERE id='shared000001'")  # 공유본이 최종으로 올라갔다
            out = save_both()
            after = {t["gen_id"]: (t["kind"], t["filename"]) for t in manage_router.save_finals_status("p1", mock.Mock())["targets"]}
        self.assertEqual(first, {"final0000001": "P1_ep_c1_fin_Jay_Lee_001.png", "shared000001": "P1_ep_c1_share_Jay_Lee_002.png",
                                 "held00000001": "P1_ep_c1_share_김_작가_001.png"})
        self.assertEqual((out["saved"], out["skipped"], out["errors"]), (1, 2, []))
        self.assertEqual(after["shared000001"], ("final", "P1_ep_c1_fin_Jay_Lee_002.png"))  # 종류만 fin 으로 — 번호 002 그대로
        self.assertTrue((cut / "shared" / "P1_ep_c1_share_Jay_Lee_002.png").is_file())  # 앞서 저장한 공유본은 지우지 않는다(정리는 미러의 일)

    def test_a_server_that_stops_sending_name_facts_does_not_make_the_hub_forget_v2_files(self):
        """§7 이름으로 저장한 뒤 서버가 옛 판으로 돌아가(이름 재료 없음) 다른 PC 가 저장해도 — 장부 v2 로 알아보고 §6 이름으로 또 저장하지 않는다."""
        render, cut, patches = self._numbered_fixture()
        fetched = []

        def old_server(method, path, params=None, **_kwargs):
            if path == "/api/auth/me":
                return {"global_role": "admin"}
            facts = [{k: t[k] for k in ("gen_id", "folder_path", "filename", "media_type", "reason")}
                     for t in manage_router._save_finals_targets_facts("p1", params["kind"])]
            return {"kind": params["kind"], "targets": facts}

        with ExitStack() as stack:
            for item in patches:
                stack.enter_context(item)
            save_both()
            before = sorted(f.name for f in render.rglob("*.png"))
            self._forget_this_pc()  # 다른 PC — 이 PC 의 대장으로는 알 수 없다
            stack.enter_context(mock.patch.object(manage_router._proxy, "proxying", return_value=True))
            stack.enter_context(mock.patch.object(manage_router._proxy, "proxy_json", side_effect=old_server))
            stack.enter_context(mock.patch.object(manage_router._proxy, "stream_download", side_effect=lambda path, tmp: fetched.append(path)))
            out = save_both()
            compare = manage_router.save_finals_compare("p1", mock.Mock())
        self.assertEqual(before, [v2("fin", 1), v2("share", 2), v2("share", 3)])
        self.assertEqual((out["saved"], out["skipped"], out["errors"], fetched), (0, 3, [], []))
        self.assertEqual(sorted(f.name for f in render.rglob("*.png")), before)
        self.assertEqual((compare["same"], compare["to_add"], compare["extra"]), (1, [], []))

    def test_a_file_this_pc_recorded_for_a_target_is_its_file_whatever_the_name(self):
        """이 PC 의 대장이 지금 대상을 그 목적지 폴더의 어떤 파일에 저장했다고 기억하면 — 이름이 어느 규칙으로도 읽히지 않아도 — 그 파일은
        '새로 저장할 것'도 '폴더에만 남은 것'도 아니다(둘 다가 되면 미러가 멀쩡한 파일을 치운다, Codex 코드 리뷰 P1)."""
        render, cut, patches = self._numbered_fixture()
        odd = cut / "P1_ep_c1_fin_ep_c1_share_kim_001.png"  # 종류를 가릴 수 없는 이름(작업자 이름에 폴더·종류 글자가 다 들어 있다)
        odd.write_bytes(b"saved-under-a-name-nobody-can-parse")
        repo_manage.record_export("final0000001", str(odd.resolve()), "p1")
        ours = {file_stamp.KEY_GEN: "final0000001", file_stamp.KEY_HUB: file_stamp.HUB_TAG}
        with ExitStack() as stack:
            for item in patches:
                stack.enter_context(item)
            stack.enter_context(mock.patch.object(file_stamp, "read_stamp", side_effect=lambda path: ours if path == odd else {}))
            compare = manage_router.save_finals_compare("p1", mock.Mock())
            out = asyncio.run(manage_router.save_finals("p1", mock.Mock(), kind="final"))
        self.assertEqual(({t["gen_id"] for t in compare["to_add"]}, compare["extra"], compare["same"]), (set(), [], 1))
        self.assertEqual((out["saved"], out["skipped"], out["errors"]), (0, 1, []))
        self.assertEqual([f.name for f in cut.iterdir() if f.is_file()], [odd.name])

    def test_meeting_a_saved_file_again_links_a_job_id_that_was_filled_in_later(self):
        """job_id 가 없을 때 저장한 파일 — 나중에 job_id 가 채워진 뒤 다시 저장(건너뜀)하면 그 job_id 로도 같은 번호를 찾게 적는다.
        안 적으면 job_id 만 같은 다른 PC(받은 쪽 — id 가 다르다)가 같은 생성물에 새 번호를 준다(Codex 코드 리뷰 P1)."""
        render, cut, patches = self._numbered_fixture()
        received = export_names.Ident("p1", "P1", "job-final0000001", "id-on-another-pc", None)
        with db.get_connection() as conn:
            conn.execute("UPDATE generation SET job_id=NULL WHERE id='final0000001'")
        with ExitStack() as stack:
            for item in patches:
                stack.enter_context(item)
            asyncio.run(manage_router.save_finals("p1", mock.Mock(), kind="final"))
            self.assertIsNone(export_names.NameBook2(render, "ep/c1").name_of(received, "fin"))
            with db.get_connection() as conn:
                conn.execute("UPDATE generation SET job_id='job-final0000001' WHERE id='final0000001'")
            again = asyncio.run(manage_router.save_finals("p1", mock.Mock(), kind="final"))
        self.assertEqual((again["saved"], again["skipped"], again["errors"]), (0, 1, []))
        self.assertEqual(export_names.NameBook2(render, "ep/c1").name_of(received, "fin"), v2("fin", 1))

    def test_a_shared_file_saved_under_an_earlier_number_is_not_saved_again_after_the_numbers_are_joined(self):
        """id 로만 알던 때 공유본을 001 로 저장했다 → 그사이 job_id 만 아는 다른 PC 가 같은 생성물에 002 를 줬다 → job_id 가 채워져 001 이
        002 로 이어졌다. 그 뒤에 온 PC(대장 없음)는 지금 이름 `…_share_…_002` 만 보면 이미 있는 `…_001` 공유본을 놓친다(Codex 코드 리뷰 P1)."""
        render, cut, patches = self._numbered_fixture()
        elsewhere = export_names.Ident("p1", "P1", "job-x", "id-on-another-pc", None)
        with db.get_connection() as conn:
            conn.execute("UPDATE generation SET job_id=NULL WHERE id='shared000001'")
            conn.execute("DELETE FROM share WHERE generation_id='held00000001'")  # 공유본 하나만 두고 본다
        with ExitStack() as stack:
            for item in patches:
                stack.enter_context(item)
            stack.enter_context(mock.patch.object(file_stamp, "read_stamp", return_value={}))  # 각인 없음 — 장부만이 증거다
            asyncio.run(manage_router.save_finals("p1", mock.Mock(), kind="shared"))
            other_pc = export_names.NameBook2(render, "ep/c1")
            other_pc.allocate(elsewhere, "fin", ".png", [cut, cut / "shared"])  # job_id 만 같은 PC 가 그사이 002 를 줬다
            with db.get_connection() as conn:
                conn.execute("UPDATE generation SET job_id='job-x' WHERE id='shared000001'")
            asyncio.run(manage_router.save_finals("p1", mock.Mock(), kind="shared"))  # 건너뜀 — 이때 001 이 002 로 이어진다
            self.assertEqual(export_names.NameBook2(render, "ep/c1").name_of(elsewhere, "share"), v2("share", 2))
            self._forget_this_pc()  # 뒤에 온 PC
            compare = manage_router.save_finals_compare("p1", mock.Mock())
            out = asyncio.run(manage_router.save_finals("p1", mock.Mock(), kind="shared"))
        # 공유본은 비교에 포함하지 않는다. 별도 공유 저장에서는 옛 번호를 알아보고 건너뛴다.
        self.assertEqual((compare["same"], [t["gen_id"] for t in compare["to_add"]], compare["extra"], compare["blocked"]), (0, ["final0000001"], [], []))
        self.assertEqual((out["saved"], out["skipped"], out["errors"]), (0, 1, []))
        self.assertEqual([f.name for f in (cut / "shared").iterdir()], [v2("share", 1)])  # 002 이름으로 또 저장하지 않았다

    def test_a_ledger_read_earlier_is_refreshed_before_falling_back_to_the_previous_names(self):
        """이름 재료가 없는 사실(옛 서버)로 저장할 때 — 읽어 둔 장부에 v2 배정이 없다고 §6 이름으로 가기 전에 장부를 다시 본다.
        그사이 다른 PC 가 v2 로 배정했으면 그 이름이다(Codex 코드 리뷰 P1)."""
        render, cut, patches = self._numbered_fixture()
        books = export_names.Books(render)
        self.assertIsNone(books.v2("ep/c1").name_of(export_names.Ident("p1", None, None, "final0000001", None, named=False), "fin"))
        named = export_names.Ident("p1", "P1", "job-final0000001", "final0000001", None)
        export_names.NameBook2(render, "ep/c1").allocate(named, "fin", ".png", [cut, cut / "shared"])  # 다른 PC 가 그사이 v2 로 배정했다
        bare = export_names.Ident("p1", None, None, "final0000001", None, named=False)
        dest, _book = manage_router._claim_export_name(render, "final", "ep/c1", "c1_final0000001.png", "final0000001", books, bare)
        self.assertEqual(dest.name, v2("fin", 1))
        self.assertFalse((render / "_mvhub_sync" / "names").exists())  # §6 장부에 번호를 만들지 않았다

    def test_a_number_joined_to_another_while_the_file_was_being_copied_is_not_written_under_the_old_name(self):
        """원본을 받는 동안(길면 몇 분) 다른 PC 가 이 생성물의 번호를 다른 번호로 잇고 그 이름으로 저장했다 — 받은 파일을 옛 번호
        이름으로 확정하면 같은 생성물의 최종본이 둘이 된다. 확정 직전에 이름을 다시 받는다(Codex 코드 리뷰 P1)."""
        render, cut, patches = self._numbered_fixture()
        both = export_names.Ident("p1", "P1", "job-x", "final0000001", None)
        elsewhere = export_names.Ident("p1", "P1", "job-x", "id-on-another-pc", None)
        with db.get_connection() as conn:
            conn.execute("UPDATE generation SET job_id=NULL WHERE id='final0000001'")  # 이 PC 는 아직 id 로만 안다
        export_names.NameBook2(render, "ep/c1").allocate(elsewhere, "fin", ".png", [cut, cut / "shared"])  # job_id 만 같은 PC 의 001
        real = manage_router.shutil.copy2
        joined = []

        def slow_copy(src, tmp):
            if not joined:  # 받는 동안: 두 열쇠를 다 아는 PC 가 번호를 잇고(002 → 001) 그 이름으로 저장을 끝냈다
                other_pc = export_names.NameBook2(render, "ep/c1")
                other_pc.link(both)
                joined.append(other_pc.name_of(both, "fin"))
                (cut / joined[0]).write_bytes(b"saved-by-the-other-pc")
                other_pc.mark_done(both, "fin")
            return real(src, tmp)

        with ExitStack() as stack:
            for item in patches:
                stack.enter_context(item)
            stack.enter_context(mock.patch.object(file_stamp, "read_stamp", return_value={}))
            stack.enter_context(mock.patch.object(manage_router.shutil, "copy2", side_effect=slow_copy))
            stack.enter_context(mock.patch.object(manage_router.time, "sleep"))
            out = asyncio.run(manage_router.save_finals("p1", mock.Mock(), kind="final"))
        self.assertEqual(joined, [v2("fin", 1)])
        self.assertEqual((out["saved"], out["skipped"], out["errors"]), (0, 1, []))
        self.assertEqual([(f.name, f.read_bytes()) for f in cut.iterdir() if f.is_file()], [(v2("fin", 1), b"saved-by-the-other-pc")])

    def test_a_file_another_pc_confirmed_under_the_old_number_during_the_copy_is_found_before_committing(self):
        """받는 동안 다른 PC 가 **같은 옛 번호 이름**으로 저장을 끝냈고, 그 뒤 번호가 이어졌다. 다시 받은 이름(새 번호)의 파일은 없지만
        옛 번호 이름의 확정 파일이 있다 — 그것을 못 보면 새 번호 이름으로 한 번 더 저장한다(Codex 코드 리뷰 P1)."""
        render, cut, patches = self._numbered_fixture()
        alone = export_names.Ident("p1", "P1", None, "shared000001", None)
        both = export_names.Ident("p1", "P1", "job-x", "shared000001", None)
        elsewhere = export_names.Ident("p1", "P1", "job-x", "id-on-another-pc", None)
        with db.get_connection() as conn:
            conn.execute("UPDATE generation SET job_id=NULL WHERE id='shared000001'")
            conn.execute("DELETE FROM share WHERE generation_id='held00000001'")
        export_names.NameBook2(render, "ep/c1").allocate(elsewhere, "fin", ".png", [cut, cut / "shared"])  # job_id 만 같은 PC 의 001
        real = manage_router.shutil.copy2
        done = []

        def slow_copy(src, tmp):
            if not done:  # 받는 동안: id 만 아는 다른 PC 가 같은 이름(002)으로 저장을 끝냈고, 그 뒤 번호가 이어졌다(002 → 001)
                other_pc = export_names.NameBook2(render, "ep/c1")
                done.append(other_pc.name_of(alone, "share"))
                (cut / "shared" / done[0]).write_bytes(b"saved-by-the-other-pc")
                other_pc.mark_done(alone, "share")
                other_pc.link(both)
            return real(src, tmp)

        with ExitStack() as stack:
            for item in patches:
                stack.enter_context(item)
            stack.enter_context(mock.patch.object(file_stamp, "read_stamp", return_value={}))
            stack.enter_context(mock.patch.object(manage_router.shutil, "copy2", side_effect=slow_copy))
            out = asyncio.run(manage_router.save_finals("p1", mock.Mock(), kind="shared"))
        self.assertEqual(done, [v2("share", 2)])
        self.assertEqual((out["saved"], out["skipped"], out["errors"]), (0, 1, []))
        self.assertEqual([(f.name, f.read_bytes()) for f in (cut / "shared").iterdir()], [(v2("share", 2), b"saved-by-the-other-pc")])

    def test_compare_finds_numbered_leftovers_but_never_a_davinci_file(self):
        render, cut, patches = self._numbered_fixture()
        davinci = cut / "ep_c1_davinci_001.png"
        # §7 이름의 다빈치 파일·작업물도 마찬가지다 — 작업자 이름이 `fin` 이라 §6 꼴(`…_fin_001`)로도 읽히는 것까지
        not_saves = {davinci.name: "davinci-gen", v2("davinci", 9): "davinci-v2", v2("work", 8): "work-v2",
                     "P1_ep_c1_davinci_fin_001.png": "davinci-of-fin", "P1_ep_c1_work_fin_002.png": "work-of-fin"}
        for name, gen in not_saves.items():
            (cut / name).write_bytes(b"sent-to-resolve")  # 다빈치 내보내기 파일·작업물 — 저장본이 아니다
            # 각인도 우리 것이고 이 PC 의 대장이 그 자리까지 기억해도(있을 수 없는 최악) 이름의 종류가 davinci·work 면 '남은 저장본'이 아니다
            repo_manage.record_export(gen, str((cut / name).resolve()), "p1")
        with ExitStack() as stack:
            for item in patches:
                stack.enter_context(item)
            save_both()
            left = next(t["filename"] for t in manage_router.save_finals_status("p1", mock.Mock())["targets"] if t["gen_id"] == "held00000001")
            with db.get_connection() as conn:
                conn.execute("DELETE FROM share WHERE generation_id='held00000001'")  # 공유가 풀렸다 — 그 파일은 폴더에만 남는다

            def read(path):
                if path.name in not_saves:
                    return {file_stamp.KEY_GEN: not_saves[path.name], file_stamp.KEY_HUB: file_stamp.HUB_TAG}
                return {file_stamp.KEY_GEN: "held00000001", file_stamp.KEY_HUB: file_stamp.HUB_TAG} if path.name == left else {}

            with mock.patch.object(file_stamp, "read_stamp", side_effect=read):
                out = manage_router.save_finals_compare("p1", mock.Mock())
        self.assertEqual([(e["gen_id"], e["folder_path"], e["filename"]) for e in out["extra"]], [])
        self.assertEqual((out["same"], out["to_add"], out["blocked"], out["unknown"]), (1, [], [], 5))  # 다빈치 파일·작업물은 '모르는 파일'로만 센다

    def test_losing_the_registry_never_turns_a_current_file_into_a_leftover(self):
        """장부(_mvhub_sync/names)를 통째로 잃어도, 이 PC 의 대장이 기억하는 지금 대상의 파일은 '새로 저장'도 '폴더에만 남은 것'도 아니다."""
        import shutil as shutil_module

        render, cut, patches = self._numbered_fixture()
        with ExitStack() as stack:
            for item in patches:
                stack.enter_context(item)
            save_both()
            names = {t["gen_id"]: t["filename"] for t in manage_router.save_finals_status("p1", mock.Mock())["targets"]}
            shutil_module.rmtree(render / "_mvhub_sync")

            def read(path):  # 각인도 멀쩡하다 — 대장·각인이 다 맞는 지금 대상의 파일
                owner = next((gid for gid, name in names.items() if name == path.name), None)
                return {file_stamp.KEY_GEN: owner, file_stamp.KEY_HUB: file_stamp.HUB_TAG} if owner else {}

            with mock.patch.object(file_stamp, "read_stamp", side_effect=read):
                out = manage_router.save_finals_compare("p1", mock.Mock())
                again = save_both()
            after = {t["gen_id"]: (t["saved"], t["filename"]) for t in manage_router.save_finals_status("p1", mock.Mock())["targets"]}
        self.assertEqual((out["same"], out["to_add"], out["extra"], out["blocked"]), (1, [], [], []))
        self.assertEqual((again["saved"], again["skipped"], again["errors"]), (0, 3, []))  # 다시 저장하지도 않는다
        self.assertEqual(after, {gid: (True, name) for gid, name in names.items()})  # 대장도 그대로

    def test_an_unreadable_registry_stops_compare_and_saves_nothing(self):
        render, cut, patches = self._numbered_fixture()

        def broken(self):
            raise manage_router.export_names.RegistryError("이름 장부를 읽지 못했습니다: NAS")

        with ExitStack() as stack:
            for item in patches:
                stack.enter_context(item)
            stack.enter_context(mock.patch.object(manage_router.export_names.NameBook, "reload", broken))
            with self.assertRaises(HTTPException) as ctx:
                manage_router.save_finals_compare("p1", mock.Mock())
            out = save_both()
        self.assertEqual(ctx.exception.status_code, 503)
        self.assertEqual((out["saved"], out["skipped"], len(out["errors"])), (0, 0, 3))
        self.assertEqual([f for f in render.rglob("*") if f.is_file()], [])

if __name__ == "__main__":
    unittest.main()
