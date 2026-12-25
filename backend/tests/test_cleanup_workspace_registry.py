import sqlite3
from contextlib import closing
from pathlib import Path

import pytest


@pytest.mark.parametrize("abort", [False, True])
def test_apply_rechecks_original_ghosts_under_lock(tmp_path, monkeypatch, capsys, abort):
    monkeypatch.syspath_prepend(str(Path(__file__).resolve().parents[2] / "tools"))
    import cleanup_workspace_registry as cleanup

    path = tmp_path / "registry.db"
    with closing(sqlite3.connect(path)) as db:
        db.executescript("""
            CREATE TABLE workspace_registry(id TEXT PRIMARY KEY, name, plan_type, credits, last_seen_at);
            CREATE TABLE workspace_member(workspace_id, is_available);
            CREATE TABLE project(workspace_id);
            INSERT INTO workspace_registry(id,name) VALUES ('a','A'),('b','B'),('c','C'),('d','D'),('e','E');
            INSERT INTO workspace_member VALUES ('c',1),('d',0);
        """)
        if abort:
            db.execute("CREATE TRIGGER fail BEFORE DELETE ON workspace_registry WHEN OLD.id='e' "
                       "BEGIN SELECT RAISE(ABORT,'stop'); END")
        find = cleanup.find_ghosts
        locked = []

        def change_after_preview(conn):
            locked.append(conn.in_transaction)
            entries = find(conn)
            if len(locked) == 1:
                with db:
                    db.execute("INSERT INTO workspace_member VALUES ('a',1)")
                    db.execute("INSERT INTO project VALUES ('b')")
                    db.execute("UPDATE workspace_member SET is_available=0 WHERE workspace_id='c'")
            return entries

        monkeypatch.setattr(cleanup, "find_ghosts", change_after_preview)
        args = ["--db", str(path), "--apply"]
        if abort:
            with pytest.raises(sqlite3.IntegrityError, match="stop"):
                cleanup.main(args)
            assert "[삭제]" not in capsys.readouterr().out
        else:
            assert cleanup.main(args) == 0
            output = capsys.readouterr().out
            assert output.count("[삭제]") == 2 and "유령 2건 삭제" in output
        assert locked == [False, True]
        assert [r[0] for r in db.execute("SELECT id FROM workspace_registry ORDER BY id")] == list("abcde" if abort else "abc")
        assert db.execute("SELECT COUNT(*) FROM workspace_member WHERE workspace_id='d'").fetchone()[0] == int(abort)
