"""사람별 몫(할당량) — 계산 규칙과 '조용히 지워지지 않는다' 보장. 설계: docs/CREDIT_QUOTA_DESIGN.md

힉스필드는 그룹 한도까지만 알려 주고 개인은 자기 몫을 못 본다. 우리 앱이 그 칸을 채운다.
여기서 고정하는 것:
- 몫 = 덮어쓴 값, 없으면 **그룹 한도 그대로**(인당 — Jay 2026-09-29, 인원으로 나누지 않는다).
  한도를 올리면 **즉시** 반영된다(Jay 예시 4,000→5,000).
- 남은 양 = 내 몫 − **이번 기간** 내 사용. 개인도 그룹도 이월이 없다(group_carryover 는 늘 0).
- 경계: 모두 덮어씀·무제한·한도 0·덮어쓴 값이 한도보다 큼·멤버 0명·소수 몫.
- **저장이 몫을 지우지 않는다**: 구버전 본문(몫 키 없음)·그룹 한 칸 저장·그룹 이동·그룹 삭제·추정 맞추기.
"""

import os
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path

from app import db, manage_db, repo
from app.repo import manage
from app.routers import manage as manage_router
from app.repo import manage_credit_plan as plan_repo


def _iso(delta_days: int = 0) -> str:
    return (datetime.now(timezone.utc) + timedelta(days=delta_days)).strftime("%Y-%m-%dT%H:%M:%SZ")


class _DummyState:
    account = None


class _DummyRequest:
    """AUTH off 기본값이라 권한 게이트를 통과한다(다른 라우터 시험과 같은 방식)."""

    def __init__(self) -> None:
        self.state = _DummyState()


def _request() -> _DummyRequest:
    return _DummyRequest()


def _fact(gid: str, email: str, uid: str, credits: float) -> dict:
    return {
        "local_gen_id": gid, "job_id": f"job-{gid}", "workspace_scope": "team", "workspace_id": "ws1",
        "workspace_name": "WS1", "project_id": "p1", "project_name": "P", "folder_path": "e001/c0010",
        "model": "seedance", "output_type": "video", "status": "done", "real_credits": credits,
        "est_credits": None, "created_at": _iso(0), "is_final": False, "is_shared": False, "is_deleted": False,
    }


class CreditQuotaTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory(ignore_cleanup_errors=True)
        os.environ["CONTENT_HUB_DB"] = os.path.join(self.tmp.name, "content_hub.db")
        self.old_manage_path = manage_db.MANAGE_DB_PATH
        manage_db.MANAGE_DB_PATH = Path(self.tmp.name) / "manage_hub.db"
        db.flush_pool()
        db.init_db()
        manage_db.init_manage_db()
        with db.get_connection() as conn:
            conn.executemany(
                "INSERT INTO creator(uid, name) VALUES(?,?)",
                [("u_a", "A"), ("u_b", "B"), ("u_c", "C")],
            )
            conn.executemany(
                "INSERT INTO account(email, name, password_hash, status, creator_uid) VALUES(?,?,?,?,?)",
                [(f"{n}@x", n.upper(), "h", "approved", f"u_{n}") for n in ("a", "b", "c")],
            )
            conn.execute(
                "INSERT INTO workspace_registry(id, name, plan_type, credits) VALUES('ws1','WS1','enterprise',9000)"
            )
            conn.executemany(
                "INSERT INTO workspace_member(workspace_id, account_email, creator_uid, user_role, is_selected, "
                "is_available) VALUES('ws1',?,?,'member',1,1)",
                [(f"{n}@x", f"u_{n}") for n in ("a", "b", "c")],
            )
            conn.execute(
                "INSERT INTO project(id, name, kind, workspace_scope, workspace_id, workspace_name) "
                "VALUES('p1','P','team','team','ws1','WS1')"
            )

    def tearDown(self) -> None:
        manage_db.MANAGE_DB_PATH = self.old_manage_path
        db.flush_pool()
        os.environ.pop("CONTENT_HUB_DB", None)
        self.tmp.cleanup()

    # ── 도우미 ──
    def _group(self, limit, members, *, period="month", quotas=None):
        """그룹 하나 + 배정(+몫)을 저장하고 settings 를 돌려준다. 같은 시험 안에서 여러 번 불러도
        되도록 현재 revision 을 읽어서 쓴다(낙관적 잠금이라 0 으로 고정하면 두 번째 호출이 409)."""
        current = plan_repo.get_settings("ws1")
        settings = plan_repo.save_settings(
            "ws1", revision=current["plan"]["revision"], note=None,
            groups=[{"name": "Artist", "monthly_limit": limit, "limit_period": period}], members=[],
        )
        gid = settings["groups"][0]["id"]
        rows = [{"email": e, "group_id": gid} for e in members]
        for row in rows:
            if quotas and row["email"] in quotas:
                row["quota"] = quotas[row["email"]]
        return plan_repo.save_settings(
            "ws1", revision=settings["plan"]["revision"], note=None,
            groups=[{"id": gid, "name": "Artist", "monthly_limit": limit, "limit_period": period}], members=rows,
        )

    def _member_row(self, settings: dict, email: str) -> dict:
        return next(m for m in settings["members"] if m["email"] == email)

    # ── 계산 규칙 ──
    def test_usage_rows_count_this_periods_boost(self) -> None:
        """사용량 화면의 사람 줄도 그룹 줄처럼 이번 기간 추가분을 한도에 더한다."""
        settings = self._group(900, ["a@x", "b@x"])
        plan_repo.save_topup("ws1", {
            "action": "add", "id": "a" * 32, "revision": settings["plan"]["revision"],
            "day": settings["today"], "credits": 500, "note": None, "use": {"kind": "member", "email": "a@x"},
        }, "u_a")
        view = plan_repo.plan_view("ws1")
        rows = {m["creator_uid"]: (m["quota"], m["remaining"]) for m in view["members"]}
        self.assertEqual(rows["u_a"], (1400, 1400))
        self.assertEqual(rows["u_b"], (900, 900))
        self.assertEqual(view["groups"][0]["quota_total"], 2300)

    def test_group_limit_is_each_persons_share(self) -> None:
        """Jay 실례: artist_test 한도 4,000·7명 → 각자 4,000(옛 규칙은 571.43)."""
        s = self._group(900, ["a@x", "b@x", "c@x"])
        group = s["groups"][0]
        self.assertEqual((group["quota_auto"], group["quota_total"]), (900, 2700))
        self.assertEqual(self._member_row(s, "a@x")["quota_effective"], 900)
        self.assertEqual(self._member_row(s, "a@x")["quota_source"], "auto")

    def test_manual_override_does_not_change_the_others(self) -> None:
        s = self._group(1000, ["a@x", "b@x", "c@x"], quotas={"a@x": 600})
        group = s["groups"][0]
        self.assertEqual(
            (group["quota_fixed"], group["quota_auto"], group["quota_total"], group["quota_over"]),
            (600, 1000, 2600, False),
        )
        self.assertEqual(self._member_row(s, "a@x")["quota_source"], "manual")
        self.assertEqual(self._member_row(s, "b@x")["quota_effective"], 1000)

    def test_raising_the_limit_shows_up_right_away(self) -> None:
        """Jay 예시: 4,000 을 다 썼는데 한도를 5,000 으로 올리면 남은 양이 1,000 이 된다."""
        s = self._group(4000, ["a@x"])
        manage_db.upsert_facts("a@x", "u_a", [_fact("g1", "a@x", "u_a", 4000)])
        view = plan_repo.plan_view("ws1", viewer=("u_a", "a@x"))["my_group"]
        self.assertEqual((view["my_quota"], view["my_used_period"], view["my_remaining"]), (4000, 4000, 0))
        gid = s["groups"][0]["id"]
        plan_repo.save_settings(
            "ws1", revision=s["plan"]["revision"], note=None,
            groups=[{"id": gid, "name": "Artist", "monthly_limit": 5000}], members=[],
        )
        view = plan_repo.plan_view("ws1", viewer=("u_a", "a@x"))["my_group"]
        self.assertEqual((view["my_quota"], view["my_remaining"]), (5000, 1000))

    def test_over_quota_shows_negative_not_blocked(self) -> None:
        self._group(100, ["a@x"])
        manage_db.upsert_facts("a@x", "u_a", [_fact("g1", "a@x", "u_a", 130)])
        view = plan_repo.plan_view("ws1", viewer=("u_a", "a@x"))["my_group"]
        self.assertEqual(view["my_remaining"], -30)

    def test_manager_view_carries_each_persons_share_without_email(self) -> None:
        """대시보드에서 사람을 고르면 보일 몫 — creator_uid 로 잇고, 이메일은 싣지 않고, 일반 멤버 응답엔 없다."""
        s = self._group(1000, ["a@x", "b@x"], quotas={"a@x": 600})
        manage_db.upsert_facts("a@x", "u_a", [_fact("g1", "a@x", "u_a", 150)])
        manage_db.upsert_facts("c@x", "u_c", [_fact("g2", "c@x", "u_c", 7)])
        manage_db.upsert_facts("d@x", "d@x", [_fact("g3", "d@x", "d@x", 3)])  # uid 자체가 주소인 옛 기록
        view = plan_repo.plan_view("ws1")
        rows = {m["creator_uid"]: m for m in view["members"]}
        gid = s["groups"][0]["id"]
        pick = lambda uid: tuple(rows[uid][k] for k in ("group_id", "quota", "quota_source", "used_period", "remaining"))
        self.assertEqual(pick("u_a"), (gid, 600, "manual", 150, 450))
        self.assertEqual(pick("u_b"), (gid, 1000, "auto", 0, 1000))
        self.assertEqual(pick("u_c"), (None, None, "none", 7, None))
        self.assertNotIn("@", str(view["members"]))
        self.assertNotIn("members", plan_repo.plan_view("ws1", viewer=("u_a", "a@x")))

    def test_person_with_two_accounts(self) -> None:
        """한 사람(uid)의 계정이 둘 — 같은 그룹이면 사용도 몫도 더한다. 그룹이 갈리면 맞는 한도가 하나로 없어 줄을 빼고, 안 쓴 옛 계정은 무시한다."""
        manage_db.upsert_facts("a@x", "u_a", [_fact("g1", "a@x", "u_a", 100)])
        manage_db.upsert_facts("a2@x", "u_a", [_fact("g2", "a2@x", "u_a", 50)])

        def row(limit, emails, quotas=None):
            gid = self._group(limit, emails, quotas=quotas)["groups"][0]["id"]
            found = [m for m in plan_repo.plan_view("ws1")["members"] if m["creator_uid"] == "u_a"]
            self.assertLessEqual(len(found), 1)
            if not found:
                return None
            self.assertEqual(found[0]["group_id"], gid)
            return tuple(found[0][k] for k in ("quota", "quota_source", "used_period", "remaining"))

        table = manage_router.team_overview(_request(), workspace_id="ws1", creator_uid="u_a")["totals"]["credits"]
        self.assertEqual(table, 150)
        self.assertEqual(row(1000, ["a@x", "a2@x"]), (2000, "none", 150, 1850))
        self.assertEqual(row(1000, ["a@x", "a2@x"], {"a@x": 400}), (1400, "none", 150, 1250))
        self.assertEqual(row(None, ["a@x", "a2@x"], {"a@x": 400}), (None, "none", 150, None))
        with self.subTest("쓴 계정 하나가 그룹 밖"):
            with db.get_connection() as conn:
                conn.execute("DELETE FROM workspace_credit_group_member WHERE account_email='a2@x'")
            self.assertNotIn("u_a", [m["creator_uid"] for m in plan_repo.plan_view("ws1")["members"]])
        with self.subTest("두 계정이 서로 다른 그룹"):
            with db.get_connection() as conn:
                conn.execute("INSERT INTO workspace_credit_group(id, workspace_id, name, monthly_limit, base_start) VALUES('g_other','ws1','Other',300,'2026-01-01')")
                conn.execute("INSERT INTO workspace_credit_group_member(workspace_id, account_email, group_id) VALUES('ws1','a2@x','g_other')")
            self.assertNotIn("u_a", [m["creator_uid"] for m in plan_repo.plan_view("ws1")["members"]])

    def test_one_account_is_never_counted_for_two_people(self) -> None:
        """이메일 하나의 uid 가 곳마다 다를 때 — 옛 워크스페이스 보고는 버리고, 가입 계정과 생성 기록이 어긋나면 관련된 사람 모두 뺀다."""
        gid = self._group(1000, ["a@x", "b@x"])["groups"][0]["id"]
        manage_db.upsert_facts("a@x", "u_a", [_fact("g1", "a@x", "u_a", 100)])
        manage_db.upsert_facts("b@x", "u_b", [_fact("g2", "b@x", "u_b", 50)])
        with db.get_connection() as conn:
            conn.execute("UPDATE workspace_member SET creator_uid='u_b' WHERE account_email='a@x'")  # 옛 보고

        def used():
            view = plan_repo.plan_view("ws1")
            return {m["creator_uid"]: m["used_period"] for m in view["members"]}, view["groups"][0]["used_period"]

        table = {r["creator_uid"]: r["credits"] for r in
                 manage_router.team_overview(_request(), workspace_id="ws1", group_id=gid)["by_worker"]}
        rows, group_used = used()
        self.assertEqual({uid: rows[uid] for uid in table}, table)
        self.assertEqual((rows["u_a"], rows["u_b"], group_used), (100, 50, 150))
        with self.subTest("같은 계정의 생성 기록이 두 사람으로 남았다"):
            manage_db.upsert_facts("a@x", "u_b", [_fact("g3", "a@x", "u_b", 5)])
            self.assertEqual(used(), ({"u_c": 0}, 155))

    def test_own_email_uid_beats_a_stale_report(self) -> None:
        """기록의 작성자가 그 계정 자신(acct:이메일)이면 옛 워크스페이스 보고의 다른 사람에게 사용·한도를 더하지 않는다."""
        self._group(1000, ["a@x", "b@x"])
        manage_db.upsert_facts("a@x", "acct:a@x", [_fact("g1", "a@x", "acct:a@x", 100)])
        manage_db.upsert_facts("b@x", "u_b", [_fact("g2", "b@x", "u_b", 50)])
        with db.get_connection() as conn:
            conn.execute("UPDATE account SET creator_uid=NULL WHERE email='a@x'")
            conn.execute("UPDATE workspace_member SET creator_uid='u_b' WHERE account_email='a@x'")
        rows = {m["creator_uid"]: (m["quota"], m["used_period"]) for m in plan_repo.plan_view("ws1")["members"]}
        self.assertEqual(rows["u_b"], (1000, 50))
        self.assertNotIn("@", str(rows))

    def test_another_accounts_email_uid_is_a_conflict(self) -> None:
        """가입 계정은 u_a 인데 기록의 작성자가 남의 주소(b@x, acct:b@x)면 누구 사용인지 모른다 — u_a 에게 더하지 않고 뺀다."""
        self._group(1000, ["a@x", "b@x"])
        manage_db.upsert_facts("b@x", "u_b", [_fact("g3", "b@x", "u_b", 50)])
        self.assertIn("u_b", [m["creator_uid"] for m in plan_repo.plan_view("ws1")["members"]])
        for other in ("b@x", "acct:b@x"):
            with self.subTest(other):
                manage_db.upsert_facts("a@x", "u_a", [_fact("g1", "a@x", "u_a", 100)]); manage_db.upsert_facts("a@x", other, [_fact("g2", "a@x", other, 7)])
                members = plan_repo.plan_view("ws1")["members"]
                self.assertNotIn("u_a", [m["creator_uid"] for m in members])
                self.assertNotIn("u_b", [m["creator_uid"] for m in members])  # 그 주소의 사람도 관련된 사람이다
                self.assertNotIn("@", str(members))

    def test_own_and_another_accounts_email_uid_is_a_conflict(self) -> None:
        """가입 계정의 uid 가 없고 기록에 제 주소와 남의 주소가 섞였어도 그 주소의 사람(u_b)까지 뺀다."""
        self._group(1000, ["a@x", "b@x"])
        manage_db.upsert_facts("b@x", "u_b", [_fact("g1", "b@x", "u_b", 50)])
        manage_db.upsert_facts("a@x", "acct:a@x", [_fact("g2", "a@x", "acct:a@x", 100)])
        manage_db.upsert_facts("a@x", "acct:b@x", [_fact("g3", "a@x", "acct:b@x", 7)])
        with db.get_connection() as conn:
            conn.execute("UPDATE account SET creator_uid=NULL WHERE email='a@x'")
        members = plan_repo.plan_view("ws1")["members"]
        self.assertNotIn("u_b", [m["creator_uid"] for m in members])
        self.assertNotIn("@", str(members))

    def test_conflict_reaches_the_person_through_an_account_outside_the_workspace(self) -> None:
        """기록에 섞인 주소가 이 공간에 없는 가입 계정(b2@x)이어도, 같은 uid 를 쓰는 사람(u_b)을 뺀다."""
        self._group(1000, ["a@x", "b@x"])
        manage_db.upsert_facts("b@x", "u_b", [_fact("g1", "b@x", "u_b", 50)])
        with db.get_connection() as conn:
            conn.execute("INSERT INTO account(email, name, password_hash, status, creator_uid) VALUES('b2@x','B2','h','approved','u_b')")
        self.assertIn("u_b", [m["creator_uid"] for m in plan_repo.plan_view("ws1")["members"]])
        manage_db.upsert_facts("a@x", "acct:b2@x", [_fact("g2", "a@x", "acct:b2@x", 7)])
        members = plan_repo.plan_view("ws1")["members"]
        self.assertNotIn("u_b", [m["creator_uid"] for m in members])
        self.assertNotIn("@", str(members))

    def test_reported_uid_of_another_account_is_a_conflict(self) -> None:
        """가입·생성 기록에 uid 가 없는 계정을 워크스페이스가 남의 주소(acct:b@x)로 보고해도 그 주소의 사람(u_b)을 뺀다. 제 주소면 그대로 둔다."""
        self._group(1000, ["a@x", "b@x"])
        manage_db.upsert_facts("b@x", "u_b", [_fact("g1", "b@x", "u_b", 50)])
        for reported, clear in (("acct:a@x", True), ("acct:b@x", False)):
            with self.subTest(reported):
                with db.get_connection() as conn:
                    conn.execute("UPDATE account SET creator_uid=NULL WHERE email='a@x'")
                    conn.execute("DELETE FROM workspace_member WHERE workspace_id='ws1' AND account_email='a@x'")
                    conn.execute(
                        "INSERT INTO workspace_member(workspace_id, account_email, creator_uid, user_role, is_selected, is_available) "
                        "VALUES('ws1','a@x',?,'member',1,1)", (reported,))
                members = plan_repo.plan_view("ws1")["members"]
                self.assertEqual("u_b" in [m["creator_uid"] for m in members], clear)
                self.assertNotIn("@", str(members))

    def test_unused_second_account_outside_the_group_keeps_the_share(self) -> None:
        self._group(1000, ["a@x"])
        manage_db.upsert_facts("a@x", "u_a", [_fact("g1", "a@x", "u_a", 100)])
        with db.get_connection() as conn:
            conn.execute(
                "INSERT INTO workspace_member(workspace_id, account_email, creator_uid, user_role, is_selected, is_available) "
                "VALUES('ws1','a2@x','u_a','member',1,1)")
        row = next(m for m in plan_repo.plan_view("ws1")["members"] if m["creator_uid"] == "u_a")
        self.assertEqual((row["quota"], row["quota_source"], row["used_period"]), (1000, "auto", 100))

    def test_ungrouped_account_used_earlier_this_month_blocks_a_daily_share(self) -> None:
        """하루 한도 그룹의 계정과 그룹 없는 계정을 함께 쓰는 사람 — 그룹 없는 쪽은 충전 달로 센다. 어제만 썼어도 한도를 하나로 정할 수 없다."""
        kst = datetime.now(timezone(timedelta(hours=9)))
        self._group(1000, ["a@x"], period="day")
        with db.get_connection() as conn:  # 어제가 늘 이번 충전 달에 들게 한다
            conn.execute("UPDATE workspace_credit_plan SET topup_day=? WHERE workspace_id='ws1'", (min((kst - timedelta(days=10)).day, 28),))
        manage_db.upsert_facts("a@x", "u_a", [_fact("g1", "a@x", "u_a", 100)])
        self.assertIn("u_a", [m["creator_uid"] for m in plan_repo.plan_view("ws1")["members"]])
        manage_db.upsert_facts("a2@x", "u_a", [{**_fact("g2", "a2@x", "u_a", 5), "created_at": _iso(-1)}])
        view = plan_repo.plan_view("ws1")
        self.assertEqual(view["unassigned"]["used_month"], 5)
        self.assertNotIn("u_a", [m["creator_uid"] for m in view["members"]])

    def test_unassigned_row_filters_people_without_a_group(self) -> None:
        """'그룹 없음' 줄 — 배정된 사람은 빠지고, 그룹 사용 + 그룹 없음 사용 = 전체. 전원 배정이면 빈 결과(전체로 새지 않음)."""
        s = self._group(1000, ["a@x"])
        gid, none = s["groups"][0]["id"], plan_repo.plan_view("ws1")["unassigned"]["group_id"]
        manage_db.upsert_facts("a@x", "u_a", [_fact("g1", "a@x", "u_a", 150)])
        manage_db.upsert_facts("c@x", "u_c", [_fact("g2", "c@x", "u_c", 7)])
        manage_db.upsert_facts("left@x", "u_left", [_fact("g3", "left@x", "u_left", 5)])  # 가입 계정이 없는 옛 기록
        total = lambda **f: manage_router.team_overview(_request(), workspace_id="ws1", **f)["totals"]["credits"]
        self.assertEqual((total(group_id=gid), total(group_id=none), total()), (150, 12, 162))
        trend = lambda **f: sum(b["credits"] for b in manage_router.team_timeseries(_request(), workspace_id="ws1", **f)["buckets"])
        self.assertEqual((trend(group_id=gid), trend(group_id=none), trend()), (150, 12, 162))
        self.assertEqual(plan_repo.plan_view("ws1")["unassigned"]["used_month"], 12)
        with db.get_connection() as conn:
            conn.executemany(
                "INSERT OR REPLACE INTO workspace_credit_group_member(workspace_id, account_email, group_id) VALUES('ws1',?,?)",
                [(e, gid) for e in ("b@x", "c@x", "left@x")],
            )
        self.assertEqual(total(group_id=none), 0)

    def test_boundaries(self) -> None:
        with self.subTest("모두 덮어씀 — 몫 합계는 덮어쓴 값의 합, 기본 몫은 한도 그대로"):
            s = self._group(1000, ["a@x"], quotas={"a@x": 400})
            group = s["groups"][0]
            self.assertEqual((group["quota_auto"], group["quota_total"]), (1000, 400))
        with self.subTest("덮어쓴 값이 한도보다 커도 경고하지 않는다(인당 규칙에선 뜻이 없다)"):
            s = self._group(500, ["a@x", "b@x"], quotas={"a@x": 900})
            group = s["groups"][0]
            self.assertEqual((group["quota_auto"], group["quota_total"], group["quota_over"]), (500, 1400, False))
        with self.subTest("한도 0 — 쓸 몫이 없다"):
            s = self._group(0, ["a@x", "b@x"])
            self.assertEqual((s["groups"][0]["quota_auto"], s["groups"][0]["quota_total"]), (0, 0))
        with self.subTest("무제한 그룹 — 기본 몫·몫 합계는 없고 덮어쓴 사람만 몫이 있다"):
            s = self._group(None, ["a@x", "b@x"], quotas={"a@x": 300})
            self.assertIsNone(s["groups"][0]["quota_auto"])
            self.assertIsNone(s["groups"][0]["quota_total"])
            self.assertIsNone(s["groups"][0]["remaining"])
            self.assertEqual(self._member_row(s, "a@x")["quota_effective"], 300)
            self.assertIsNone(self._member_row(s, "b@x")["quota_effective"])
        with self.subTest("멤버 0명 — 몫 합계 0"):
            s = self._group(700, [])
            self.assertEqual((s["groups"][0]["quota_total"], s["groups"][0]["remaining"]), (0, 0))
        with self.subTest("숫자가 아니거나 음수면 400"):
            for bad in (-1, "x", float("inf")):
                with self.assertRaises(ValueError):
                    self._group(100, ["a@x"], quotas={"a@x": bad})

    def test_remaining_uses_unrounded_share(self) -> None:
        """몫 33.333… 인 사람이 33.335 를 쓰면 남은 양은 **0 근처**다(−0.0017).
        몫을 33.33 으로 먼저 깎고 빼면 −0.01 이 되어 '초과'로 보인다(Codex 코드 리뷰가 든 예).
        인당 규칙에선 나눗셈이 없으니 소수 몫은 덮어쓰기로 만든다."""
        self._group(100, ["a@x", "b@x", "c@x"], quotas={"a@x": 100 / 3})
        manage_db.upsert_facts("a@x", "u_a", [_fact("g1", "a@x", "u_a", 33.335)])
        view = plan_repo.plan_view("ws1", viewer=("u_a", "a@x"))["my_group"]
        self.assertEqual(view["my_quota"], 33.33)  # 화면 값은 둘째 자리
        self.assertEqual(view["my_remaining"], 0)  # 깎인 몫으로 계산하면 −0.01

    def test_neither_person_nor_group_carries_over(self) -> None:
        """개인·그룹 모두 이번 기간만 본다(Jay 2026-09-29). 옛 base_* 가 어제로 남아 있어도 이월이 생기지 않는다."""
        s = self._group(100, ["a@x"])
        gid = s["groups"][0]["id"]
        with db.get_connection() as conn:  # 옛 규칙이면 어제 몫 100 이 이월됐을 상태
            yesterday = (datetime.now() - timedelta(days=1)).strftime("%Y-%m-%d")
            conn.execute(
                "UPDATE workspace_credit_group SET base_start=?, limit_period='day' WHERE id=?", (yesterday, gid)
            )
        view = plan_repo.plan_view("ws1", viewer=("u_a", "a@x"))["my_group"]
        self.assertEqual(view["my_quota"], 100)
        self.assertEqual(view["remaining"], 100)
        self.assertEqual(view["group_carryover"], 0)

    # ── 저장이 몫을 지우지 않는다(Codex 치명 ②) ──
    def test_quota_survives_other_saves(self) -> None:
        s = self._group(1000, ["a@x", "b@x"], quotas={"a@x": 600})
        gid = s["groups"][0]["id"]
        rev = s["plan"]["revision"]

        def quota_of(settings: dict) -> float | None:
            return self._member_row(settings, "a@x")["quota"]

        with self.subTest("몫을 모르는 구버전 본문(그룹 전체 재전송)"):
            s = plan_repo.save_settings(
                "ws1", revision=rev, note=None,
                groups=[{"id": gid, "name": "Artist", "monthly_limit": 1000}],
                members=[{"email": "a@x", "group_id": gid}, {"email": "b@x", "group_id": gid}],
            )
            self.assertEqual(quota_of(s), 600)
        with self.subTest("그룹 색 한 칸 저장(members 없음)"):
            s = plan_repo.save_settings(
                "ws1", revision=s["plan"]["revision"], note=None,
                groups=[{"id": gid, "name": "Artist", "monthly_limit": 1000, "color": "#84cc16"}], members=[],
            )
            self.assertEqual(quota_of(s), 600)
        with self.subTest("추정 맞추기(remaining_override)"):
            s = plan_repo.save_settings(
                "ws1", revision=s["plan"]["revision"], note=None,
                groups=[{"id": gid, "name": "Artist", "monthly_limit": 1000, "remaining_override": 800}], members=[],
            )
            self.assertEqual(quota_of(s), 600)
        with self.subTest("다른 사람의 소속만 바꾸는 저장"):
            s = plan_repo.save_settings(
                "ws1", revision=s["plan"]["revision"], note=None,
                groups=[{"id": gid, "name": "Artist", "monthly_limit": 1000}],
                members=[{"email": "c@x", "group_id": gid}],
            )
            self.assertEqual(quota_of(s), 600)
        with self.subTest("배정을 풀면 그 사람 몫도 사라진다"):
            s = plan_repo.save_settings(
                "ws1", revision=s["plan"]["revision"], note=None,
                groups=[{"id": gid, "name": "Artist", "monthly_limit": 1000}],
                members=[{"email": "a@x", "group_id": None}],
            )
            self.assertIsNone(quota_of(s))

    def test_http_body_keeps_three_states(self) -> None:
        """**HTTP 경계**에서도 세 상태가 살아 있어야 한다 — 저장소만 직접 부르는 시험은
        라우터의 `exclude_unset` 을 떼어내도 통과한다(조립식 시험의 함정 · Codex 코드 리뷰 2026-09-23)."""
        from app.routers import manage as manage_router

        s = self._group(900, ["a@x", "b@x", "c@x"], quotas={"a@x": 500})
        gid = s["groups"][0]["id"]

        def put(member_body: dict) -> dict:
            body = manage_router.CreditPlanIn.model_validate({
                "revision": plan_repo.get_settings("ws1")["plan"]["revision"],
                "groups": [{"id": gid, "name": "Artist", "monthly_limit": 900}],
                "members": [member_body],
            })
            return manage_router.put_credit_plan("ws1", body, _request())

        with self.subTest("몫 키가 없는 본문(구버전 앱)은 기존 몫을 지우지 않는다"):
            out = put({"email": "a@x", "group_id": gid})
            self.assertEqual(self._member_row(out, "a@x")["quota"], 500)
        with self.subTest("명시적 null 은 자동으로 되돌린다"):
            out = put({"email": "a@x", "quota": None})
            self.assertIsNone(self._member_row(out, "a@x")["quota"])
            self.assertEqual(self._member_row(out, "a@x")["quota_effective"], 900)

    def test_quota_null_resets_to_auto(self) -> None:
        s = self._group(900, ["a@x", "b@x", "c@x"], quotas={"a@x": 500})
        gid = s["groups"][0]["id"]
        s = plan_repo.save_settings(
            "ws1", revision=s["plan"]["revision"], note=None,
            groups=[{"id": gid, "name": "Artist", "monthly_limit": 900}],
            members=[{"email": "a@x", "quota": None}],  # 소속은 안 건드리고 몫만 자동으로
        )
        self.assertIsNone(self._member_row(s, "a@x")["quota"])
        self.assertEqual(self._member_row(s, "a@x")["quota_effective"], 900)

    # ── 정기 충전(손 입력 우선, 비면 파생) ──
    def test_recurring_topup_manual_wins_and_null_falls_back(self) -> None:
        manage.set_planning("p1", budget_credits=20000, budget_period="month")
        s = plan_repo.save_settings("ws1", revision=0, note=None, groups=None, topups=[])
        self.assertEqual((s["plan"]["monthly_topup"], s["plan"]["monthly_topup_source"]), (20000, "derived"))
        s = plan_repo.save_settings(
            "ws1", revision=s["plan"]["revision"], note=None, groups=None, recurring_topup=24491.5
        )
        self.assertEqual((s["plan"]["monthly_topup"], s["plan"]["monthly_topup_source"]), (24491.5, "manual"))
        self.assertEqual(plan_repo.plan_view("ws1")["pool"]["monthly_topup"], 24491.5)
        with self.subTest("키를 안 보내면 그대로"):
            s = plan_repo.save_settings("ws1", revision=s["plan"]["revision"], note="메모", groups=None)
            self.assertEqual(s["plan"]["monthly_topup"], 24491.5)
        with self.subTest("null 이면 파생으로 되돌아간다"):
            s = plan_repo.save_settings(
                "ws1", revision=s["plan"]["revision"], note=None, groups=None, recurring_topup=None
            )
            self.assertEqual((s["plan"]["monthly_topup"], s["plan"]["monthly_topup_source"]), (20000, "derived"))


if __name__ == "__main__":
    unittest.main()
