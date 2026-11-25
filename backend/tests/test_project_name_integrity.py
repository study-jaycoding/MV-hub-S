"""활성 프로젝트 이름과 Assets 권한 대상의 단일성 계약."""

import os
import sqlite3
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

from fastapi import HTTPException

from app import db, db_migrations, repo
from app.models import ProjectUpdate
from app.routers import projects


class ProjectNameIntegrityTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.old_db = os.environ.get("CONTENT_HUB_DB")
        os.environ["CONTENT_HUB_DB"] = str(Path(self.tmp.name) / "projects.db")
        db.flush_pool()
        db.init_db()

    def tearDown(self):
        db.flush_pool()
        if self.old_db is None:
            os.environ.pop("CONTENT_HUB_DB", None)
        else:
            os.environ["CONTENT_HUB_DB"] = self.old_db
        db.flush_pool()
        self.tmp.cleanup()

    def test_new_database_has_active_name_unique_index(self):
        with db.get_connection() as conn:
            row = conn.execute(
                "SELECT sql FROM sqlite_master WHERE type='index' "
                "AND name='idx_project_active_name'"
            ).fetchone()
        self.assertIsNotNone(row)
        self.assertIn("WHERE archived=0", row["sql"])

    def test_create_is_idempotent_case_insensitively(self):
        first = repo.create_project("Project A")
        second = repo.create_project(" project a ")
        self.assertEqual(first["id"], second["id"])

    def test_database_rejects_active_duplicate_but_allows_archived_copy(self):
        repo.create_project("Project A")
        with db.get_connection() as conn:
            with self.assertRaises(sqlite3.IntegrityError):
                conn.execute(
                    "INSERT INTO project(id,name,kind,archived) "
                    "VALUES('active-copy',' project a ','team',0)"
                )
        with db.get_connection() as conn:
            conn.execute(
                "INSERT INTO project(id,name,kind,archived) "
                "VALUES('archived-copy',' project a ','team',1)"
            )

    def test_rename_and_unarchive_reject_active_duplicate(self):
        first = repo.create_project("Project A")
        second = repo.create_project("Project B")
        with self.assertRaises(repo.ProjectNameConflictError):
            repo.update_project_identity(second["id"], name="project a")

        repo.update_project_identity(first["id"], archived=True)
        repo.update_project_identity(second["id"], name="Project A")
        with self.assertRaises(repo.ProjectNameConflictError):
            repo.update_project_identity(first["id"], archived=False)

    def test_combined_archive_cannot_reserve_another_active_name(self):
        repo.create_project("Project A")
        second = repo.create_project("Project B")
        with self.assertRaises(repo.ProjectNameConflictError):
            repo.update_project_identity(
                second["id"], name="Project A", archived=True
            )
        updated = repo.get_project(second["id"])
        self.assertEqual(updated["name"], "Project B")
        self.assertFalse(updated["archived"])

    def test_both_names_remain_reserved_after_archive_and_delete(self):
        for removed in (False, True):
            with self.subTest(removed=removed):
                old, new = f"old-{removed}", f"new-{removed}"
                project = repo.create_project(old)
                other = repo.create_project(f"other-{removed}")
                repo.update_project_identity(project["id"], name=new)
                if removed:
                    repo.delete_project(project["id"])
                else:
                    repo.update_project_identity(project["id"], archived=True)
                for name in (old, new):
                    with self.assertRaisesRegex(repo.ProjectNameConflictError, "예전에"):
                        repo.create_project(f" {name.upper()} ")
                    with self.assertRaises(repo.ProjectNameConflictError):
                        repo.update_project_identity(other["id"], name=name)
                    with db.get_connection() as conn:
                        conn.execute("INSERT INTO project(id,name,archived) VALUES(?,?,1)", (name, name))
                    with self.assertRaises(repo.ProjectNameConflictError):
                        repo.update_project_identity(name, archived=False)
                    self.assertIsNone(repo.get_project_by_name(name))

    def test_same_id_can_return_and_normalization_stays_sqlite_ascii(self):
        project = repo.create_project("First")
        repo.update_project_identity(project["id"], name="Second")
        self.assertEqual(repo.get_project_by_name(" first ")["id"], project["id"])
        repo.update_project_identity(project["id"], name="First")
        self.assertEqual(repo.get_project(project["id"])["former_names"], ["Second"])
        self.assertEqual(repo.list_projects()["projects"][0]["former_names"], ["Second"])
        self.assertNotEqual(repo.create_project("Ä")["id"], repo.create_project("ä")["id"])

    def test_invalid_names_and_legacy_ambiguous_rename_are_rejected(self):
        project = repo.create_project("Valid")
        for name in ("", "  ", "a|b", "a\0b", "IMPORTS", "captures", "imp/cap"):
            with self.subTest(name=name), self.assertRaises(ValueError):
                repo.update_project_identity(project["id"], name=name)
            with self.subTest(create=name), self.assertRaises(ValueError):
                repo.create_project(name)
        with db.get_connection() as conn:
            conn.execute("DROP INDEX idx_project_active_name")
            conn.execute("INSERT INTO project(id,name) VALUES('duplicate',' valid ')")
        with self.assertRaisesRegex(repo.ProjectNameConflictError, "모호"):
            repo.update_project_identity(project["id"], name="Next")
        with self.assertRaisesRegex(repo.ProjectNameConflictError, "모호"):
            repo.create_project("Valid")

    def test_legacy_duplicate_is_preserved_but_authority_lookup_fails_closed(self):
        first = repo.create_project("Project A")
        with db.get_connection() as conn:
            conn.execute("DROP INDEX idx_project_active_name")
            conn.execute(
                "INSERT INTO project(id,name,kind,archived) VALUES('duplicate','project a','team',0)"
            )
            created = db_migrations._ensure_project_active_name_index(conn)
            count = conn.execute(
                "SELECT COUNT(*) FROM project WHERE archived=0"
            ).fetchone()[0]
        self.assertFalse(created)
        self.assertEqual(count, 2)
        self.assertIsNone(repo.get_project_by_name(first["name"]))


class ProjectRouteConflictTests(unittest.TestCase):
    def test_patch_maps_name_conflict_to_409(self):
        request = SimpleNamespace(state=SimpleNamespace(account=None))
        with (
            mock.patch.object(projects._proxy, "proxying", return_value=False),
            mock.patch.object(projects, "require_global_cap"),
            mock.patch.object(projects.repo, "get_project", return_value={"id": "p1"}),
            mock.patch.object(
                projects.repo,
                "update_project_identity",
                side_effect=repo.ProjectNameConflictError("duplicate"),
            ),
        ):
            with self.assertRaises(HTTPException) as caught:
                projects.update_project(
                    "p1", ProjectUpdate(name="duplicate"), request
                )
        self.assertEqual(caught.exception.status_code, 409)


if __name__ == "__main__":
    unittest.main()
