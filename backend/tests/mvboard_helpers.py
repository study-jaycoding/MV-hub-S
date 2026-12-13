import json
from pathlib import Path
from types import SimpleNamespace
import zipfile

import pytest

from app.services import mvboard_install as service
from app import db


@pytest.fixture
def board(tmp_path, monkeypatch):
    monkeypatch.setenv("CONTENT_HUB_DB", str(tmp_path / "board-hub.db"))
    db.init_db()
    source, home = tmp_path / "source", tmp_path / "home"
    source.mkdir()
    monkeypatch.setenv("MVHUB_MVBOARD_SOURCE", str(source))
    monkeypatch.setenv("MVHUB_MVBOARD_HOME", str(home))
    integrations = []
    monkeypatch.setattr(service, "integrate", lambda entry: integrations.append(entry))
    monkeypatch.setattr(service, "running_exes", lambda: [])
    return SimpleNamespace(core=service.core(), source=source, home=home, integrations=integrations)


def package(board, ver="1.0.0", entries=None):
    folder = board.source / "versions" / ver
    folder.mkdir(parents=True, exist_ok=True)
    archive = folder / f"MVBoard-{ver}-win-x64.zip"
    with zipfile.ZipFile(archive, "w", zipfile.ZIP_DEFLATED) as handle:
        for name, data in (entries or [("MV Board.exe", f"exe-{ver}".encode()), ("resources/app.asar", b"data")]):
            if isinstance(name, str) and "\\" in name:
                info = zipfile.ZipInfo()
                info.filename = name
                name = info
            handle.writestr(name, data)
    value = {"schema": 1, "app": "mvboard", "version": ver, "os": "win", "arch": "x64",
             "file": archive.name, "size": archive.stat().st_size, "sha256": board.core.file_hash(archive)}
    raw = json.dumps(value).encode()
    (folder / "manifest.json").write_bytes(raw)
    return {"version": ver, "manifest_sha256": board.core.digest(raw)}


def publish(board, selected):
    return board.core.publish(board.source, selected, board.core.pointer_token(board.source), "test-admin")


def installed(board, ver="1.0.0"):
    selected = package(board, ver)
    publish(board, selected)
    prior = board.core.current(board.home)
    service.install(selected["manifest_sha256"], prior["version"] if prior else None)
    return selected
