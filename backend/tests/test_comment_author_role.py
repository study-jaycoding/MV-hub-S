"""코멘트 이름 앞 역할(author_role) — Director → 이 프로젝트의 Supervisor → Manager 하나만(2026-12-22 Jay)."""

from __future__ import annotations

import pytest

from app import db, repo

EXPECTED = {
    "dir": "production_director",  # 이 프로젝트 Supervisor 도 겸하지만 Director 가 먼저
    "sup": "supervisor",  # Manager 도 겸하지만 Supervisor 가 먼저
    "mgr": "product_manager",
    "other-sup": None,  # 다른 프로젝트의 Supervisor
    "pm": None,
    "admin": None,
    "nobody": None,  # 계정 없음
}


@pytest.fixture
def seeded(tmp_path, monkeypatch):
    monkeypatch.setenv("CONTENT_HUB_DB", str(tmp_path / "content_hub.db"))
    db.flush_pool()
    db.init_db()
    repo.ensure_default_worker()
    globals_ = {"dir": "member,production_director", "sup": "product_manager", "mgr": "product_manager",
                "other-sup": "member", "pm": "member", "admin": "admin"}
    members = [("p1", "dir", "supervisor,creator"), ("p1", "sup", "supervisor,creator"),
               ("p2", "other-sup", "supervisor"), ("p1", "other-sup", "creator"), ("p1", "pm", "project_manager")]
    with db.get_connection() as conn:
        conn.executemany("INSERT INTO project(id, name) VALUES(?,?)", [("p1", "One"), ("p2", "Two")])
        conn.executemany(
            "INSERT INTO account(email, name, password_hash, status, global_role, creator_uid) "
            "VALUES(?,?,'x','approved',?,?)",
            [(f"{uid}@example.invalid", uid, role, uid) for uid, role in globals_.items()])
        conn.executemany("INSERT INTO project_member(project_id, creator_uid, project_role) VALUES(?,?,?)", members)
        conn.executemany("INSERT INTO generation(id, worker_id, prompt, project_id) VALUES(?,'me','p',?)",
                         [("g1", "p1"), ("g0", None)])
        for uid in EXPECTED:
            conn.executemany("INSERT INTO generation_comment(id, gen_id, author, text) VALUES(?,?,?,'t')",
                             [(f"{gen}-{uid}", gen, uid) for gen in ("g1", "g0")])
            conn.execute("INSERT INTO asset_comment(id, project, path, author, text) VALUES(?,'One','a.png',?,'t')",
                         (f"a-{uid}", uid))
        conn.execute("INSERT INTO generation_comment(id, gen_id, author, text, is_private) VALUES('gp','g1','sup','t',1)")
        conn.execute("INSERT INTO asset_comment(id, project, path, author, text, is_private) "
                     "VALUES('ap','One','a.png','sup','t',1)")
    yield
    db.flush_pool()


def roles(comments):
    return {c["author"]: c["author_role"] for c in comments}


def test_generation_and_asset_comments_carry_one_role(seeded):
    assert roles(repo.list_generation_comments("g1", "viewer")) == EXPECTED
    assert roles(repo.list_asset_comments("One", "a.png", "viewer")) == EXPECTED


def test_supervisor_needs_the_comment_project(seeded):
    without = {**EXPECTED, "sup": "product_manager"}  # 프로젝트를 모르면 전역 역할만
    assert roles(repo.list_generation_comments("g0", "viewer")) == without
    assert roles(repo.list_asset_comments("One", "a.png", "viewer", preserve_name=True)) == without


def test_private_and_empty_lists(seeded):
    assert roles(repo.list_private_generation_comments("g1", "sup")) == {"sup": "supervisor"}
    assert roles(repo.list_private_asset_comments("One", "a.png", "sup")) == {"sup": "supervisor"}
    assert repo.list_generation_comments("missing", "viewer") == []
