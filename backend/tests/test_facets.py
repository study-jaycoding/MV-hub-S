"""get_facets 특성화 테스트 — 필터 사이드바 facet(컬러/태그/자동태그/워커) 동작 고정.

generations.py → facets.py 분해 전 안전망.
"""

import os
import tempfile
import unittest

from app import db, repo


class GetFacetsTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.old_db = os.environ.get("CONTENT_HUB_DB")
        os.environ["CONTENT_HUB_DB"] = os.path.join(self.tmp.name, "content_hub.db")
        db.flush_pool()
        db.init_db()
        repo.ensure_default_worker()
        self._seed()

    def tearDown(self):
        db.flush_pool()
        if self.old_db is None:
            os.environ.pop("CONTENT_HUB_DB", None)
        else:
            os.environ["CONTENT_HUB_DB"] = self.old_db
        db.flush_pool()
        self.tmp.cleanup()

    def _seed(self):
        with db.get_connection() as conn:
            for uid, name in (("u_me", "Me"), ("u_other", "Other")):
                conn.execute(
                    "INSERT INTO worker(id, name, account_type) VALUES(?,?,'team') "
                    "ON CONFLICT(id) DO NOTHING",
                    (uid, name),
                )

            def gen(gid, creator, color):
                conn.execute(
                    "INSERT INTO generation(id, worker_id, prompt, status, created_at, sort_ts, "
                    "creator_uid, color) VALUES(?, 'me', 'p', 'done', '2026-06-30', 1, ?, ?)",
                    (gid, creator, color),
                )

            gen("g_me", "u_me", "#red")
            gen("g_other", "u_other", "#blue")
            conn.execute("INSERT INTO tag(id, name) VALUES('t_cat','cat')")
            conn.execute("INSERT INTO tag(id, name) VALUES('t_dog','dog')")
            conn.execute("INSERT INTO gen_tag(generation_id, tag_id) VALUES('g_me','t_cat')")
            conn.execute("INSERT INTO gen_tag(generation_id, tag_id) VALUES('g_other','t_dog')")
            conn.execute("INSERT INTO auto_tag(id, name, owner_uid) VALUES('at_me','mytag','u_me')")
            conn.execute("INSERT INTO auto_tag(id, name, owner_uid) VALUES('at_other','othertag','u_other')")

    def test_colors_and_tags_scoped_to_my_generations(self):
        # account_uid 를 주면 '내가 만든 생성물에 쓰인' 컬러/태그만 — 남의 것이 사이드바로 새지 않는다.
        f = repo.get_facets("u_me")
        self.assertEqual(f["colors"], ["#red"])
        self.assertEqual(f["tags"], ["cat"])

    def test_auto_tags_are_owner_scoped_regardless_of_use(self):
        # 자동태그는 '사용 여부와 무관'하게 그 계정이 소유한 것 전부(방금 만든 것도 보이게). 남의 것은 제외.
        f = repo.get_facets("u_me")
        self.assertEqual(f["auto_tags"], ["mytag"])

    def test_colors_and_tags_exclude_archived_projects_like_default_listing(self):
        with db.get_connection() as conn:
            conn.execute(
                "INSERT INTO project(id, name, kind, archived) "
                "VALUES('p_archived','Archived','personal',1)"
            )
            conn.execute(
                "INSERT INTO generation(id, worker_id, prompt, status, created_at, sort_ts, "
                "creator_uid, color, project_id) VALUES("
                "'g_archived','me','p','done','2026-06-30',2,'u_me','#gray','p_archived')"
            )
            conn.execute("INSERT INTO tag(id, name) VALUES('t_wolf','wolf')")
            conn.execute(
                "INSERT INTO gen_tag(generation_id, tag_id) VALUES('g_archived','t_wolf')"
            )

        facets = repo.get_facets("u_me")
        self.assertEqual(facets["colors"], ["#red"])
        self.assertEqual(facets["tags"], ["cat"])

    def test_workers_scoped_to_visible_generations(self):
        # 계정 스코프면 '내 생성물 ∪ 공유된 생성물'의 생성자만 — 남의 비공유 작업자는 안 보인다.
        f = repo.get_facets("u_me")
        ids = {w["id"] for w in f["workers"]}
        self.assertIn("u_me", ids)
        self.assertNotIn("u_other", ids)
        # u_other 의 생성물이 공유되면 필터 후보에 나타난다(카드가 보이므로 정보 노출 아님).
        with db.get_connection() as conn:
            conn.execute(
                "INSERT INTO share(id, generation_id, shared_by, visibility) "
                "VALUES('sh1','g_other','u_other','team')"
            )
        f = repo.get_facets("u_me")
        ids = {w["id"] for w in f["workers"]}
        self.assertIn("u_other", ids)

    def test_facets_workers_follow_project_membership(self):
        from types import SimpleNamespace
        from unittest.mock import patch
        from app.routers import library

        with db.get_connection() as conn:
            conn.execute("INSERT INTO project(id,name,kind) VALUES('p1','Other','team')")
            conn.execute("UPDATE generation SET project_id='p1' WHERE id='g_other'")
            conn.execute("INSERT INTO share(id,generation_id,shared_by,visibility) "
                         "VALUES('s','g_other','u_other','team')")
        account = {"creator_uid": "u_me", "global_role": "member"}
        request = SimpleNamespace(state=SimpleNamespace(account=account))

        def workers(**kwargs):
            return {w["id"] for w in library.facets(request, **kwargs)["workers"]}

        with (patch.object(library, "AUTH_ENABLED", True),
              patch.object(library._proxy, "proxying", return_value=False) as proxy,
              patch.object(repo, "my_member_projects", return_value=[]) as projects):
            for query in ({}, {"tab": "my"}, {"tab": "team"}):
                self.assertEqual(workers(**query), {"u_me"})
            projects.return_value = ["p1"]
            self.assertEqual(workers(tab="team"), {"u_me", "u_other"})
            projects.return_value = []
            account["global_role"] = "admin"
            self.assertEqual(workers(), {"u_me", "u_other"})
            account["global_role"] = "member"
            proxy.return_value = True
            with patch.object(library._proxy, "proxy_get", return_value={"workers": [{"id": "remote"}]}):
                result = library.facets(request, tab="team")
                self.assertEqual(result["workers"], [{"id": "remote"}])
                self.assertEqual(result["tags"], ["cat"])
                self.assertEqual(result["auto_tags"], ["mytag"])
        with patch.object(library, "AUTH_ENABLED", False):
            request.state.account = None
            self.assertEqual(workers(), {"u_me", "u_other"})

    def test_workers_unscoped_lists_all_creators(self):
        # AUTH off/단독(스코프 없음)은 로컬 단일 사용자 — 기존처럼 전체 생성자.
        f = repo.get_facets(None)
        ids = {w["id"] for w in f["workers"]}
        self.assertIn("u_me", ids)
        self.assertIn("u_other", ids)

    def test_workers_exclude_accounts_without_generations(self):
        # 생성물 없는 계정(이름 미설정이면 name 칸이 이메일)은 facets 로 새면 안 된다 —
        # members 라우터가 일반 사용자에게 감추는 식별자가 여기로 우회 노출됐던 회귀.
        with db.get_connection() as conn:
            conn.execute(
                "INSERT INTO worker(id, name, account_type) "
                "VALUES('acct:dormant@example.com','dormant@example.com','team')"
            )
        f = repo.get_facets("u_me")
        ids = {w["id"] for w in f["workers"]}
        self.assertNotIn("acct:dormant@example.com", ids)


if __name__ == "__main__":
    unittest.main()
