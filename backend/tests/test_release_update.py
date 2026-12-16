from __future__ import annotations

import asyncio
import json
import os
import re
from datetime import datetime, timedelta, timezone
from pathlib import Path
import subprocess

import pytest
from fastapi import HTTPException
from starlette.requests import Request

from app.routers import release_update as release_update_router
from app.services import release_update, request_guards


def _release_root(tmp_path: Path, *, version: str = "1.0.0") -> tuple[Path, Path]:
    root = tmp_path / "installed"
    source = tmp_path / "releases"
    root.mkdir()
    source.mkdir()
    (root / "VERSION.txt").write_text(version, encoding="utf-8")
    (root / "INSTALL_SOURCE.txt").write_text(str(source), encoding="utf-8")
    (root / "update_release.bat").write_text("@echo off\r\necho updater\r\n", encoding="utf-8")
    (root / "run_release_update.ps1").write_text("exit 0\n", encoding="utf-8")
    (root / "update_release_worker.bat").write_text("@exit /b 0\r\n", encoding="utf-8")
    (root / "MV_agent.bat").write_text("@echo off\r\n", encoding="utf-8")
    return root, source


def _latest(source: Path, *, version: str = "1.1.0", filename: str = "MVHub-1.1.0.zip") -> None:
    (source / "latest.json").write_text(
        json.dumps(
            {
                "version": version,
                "file": filename,
                "sha256": "a" * 64,
                "higgsfield_cli_version": "1.2.3",
            }
        ),
        encoding="utf-8",
    )


@pytest.fixture(autouse=True)
def isolated_update_state(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setattr(release_update, "UPDATE_STATE_BASE", tmp_path / "state")
    monkeypatch.setattr(release_update, "AUTH_ENABLED", False)
    monkeypatch.setattr(release_update, "_installation_health", lambda *_args, **_kwargs: (True, ""))


def test_refresh_reports_available_and_same_version(tmp_path: Path):
    root, source = _release_root(tmp_path)
    _latest(source)

    available = release_update.get_status(refresh=True, root=root)
    assert available["state"] == "available"
    assert available["current_version"] == "1.0.0"
    assert available["latest_version"] == "1.1.0"
    assert available["can_update"] is True

    _latest(source, version="1.0.0", filename="MVHub-1.0.0.zip")
    current = release_update.get_status(refresh=True, root=root)
    assert current["state"] == "up_to_date"
    assert current["can_update"] is False


def test_latest_metadata_exposes_only_safe_release_fields(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    root, source = _release_root(tmp_path)
    (source / "latest.json").write_text(json.dumps({
        "version": "1.2.3", "file": "MVHub-1.2.3.zip", "sha256": "a" * 64, "size": 1234,
        "created_at": "2026-08-24T00:00:00+00:00",
    }), encoding="utf-8")
    monkeypatch.setattr(release_update_router, "_require_local", lambda _request: None)
    monkeypatch.setattr(release_update_router, "install_mode", lambda _root: "release")
    monkeypatch.setattr(release_update_router, "APP_ROOT", root)

    result = asyncio.run(release_update_router.release_update_latest_metadata(object()))

    assert {key: result[key] for key in ("version", "file", "sha256", "size", "created_at")} == {
        "version": "1.2.3",
        "file": "MVHub-1.2.3.zip",
        "sha256": "a" * 64,
        "size": 1234,
        "created_at": "2026-08-24T00:00:00+00:00",
    }
    # 후보 파일이 없는 옛 릴리스 폴더 — 공개본을 그대로 보이고 공개 대기는 없음
    assert (result["source"], result["pending"], result["published_state"]) == ("latest", False, "ok")
    assert str(source) not in json.dumps(result, ensure_ascii=False)  # 설치 원본 경로는 안 내보낸다


def test_refresh_rejects_unsafe_release_filename(tmp_path: Path):
    root, source = _release_root(tmp_path)
    _latest(source, filename="..\\outside.zip")

    status = release_update.get_status(refresh=True, root=root)
    assert status["state"] == "check_failed"
    assert "안전하지" in status["message"]
    assert status["can_update"] is False


def test_same_version_damage_is_offered_as_repair(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    root, source = _release_root(tmp_path, version="1.1.0")
    _latest(source, version="1.1.0")
    monkeypatch.setattr(
        release_update,
        "_installation_health",
        lambda *_args, **_kwargs: (False, "Python DLL 혼합 감지"),
    )

    status = release_update.get_status(refresh=True, root=root)

    assert status["state"] == "available"
    assert status["can_update"] is True
    assert status["repair_required"] is True
    assert "복구" in status["message"]


def test_cached_up_to_date_state_is_rechecked_for_damage(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    root, _source = _release_root(tmp_path, version="1.1.0")
    release_update.write_state(
        "up_to_date",
        "최신 버전입니다.",
        root=root,
        current_version="1.1.0",
        latest_version="1.1.0",
    )
    monkeypatch.setattr(
        release_update,
        "_installation_health",
        lambda *_args, **_kwargs: (False, "필수 파일 누락"),
    )

    status = release_update.get_status(refresh=False, root=root)

    assert status["state"] == "available"
    assert status["repair_required"] is True


def test_release_mode_survives_missing_version_or_launcher(tmp_path: Path):
    root, _source = _release_root(tmp_path)
    (root / "VERSION.txt").unlink()
    (root / "MV_agent.bat").unlink()

    assert release_update.install_mode(root) == "release"


def test_start_update_uses_installed_safe_launcher(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    root, source = _release_root(tmp_path)
    _latest(source)
    launched: dict[str, object] = {}
    monkeypatch.setenv("MVHUB_SESSION_GUARDED", "1")

    def fake_launch(script: Path, env: dict[str, str], log_path: Path) -> int:
        launched.update(script=script, env=env, log_path=log_path)
        assert script == root / "update_release.bat"
        return 4321

    monkeypatch.setattr(release_update, "_launch_bootstrap", fake_launch)
    result = release_update.start_update(
        activity_check=lambda: 0,
        ready_url="http://127.0.0.1:8123/api/ready",
        root=root,
    )

    assert result["accepted"] is True
    assert result["state"] == "starting"
    env = launched["env"]
    assert isinstance(env, dict)
    assert env["MVHUB_UPDATE_TARGET_DIR"] == str(root)
    assert env["MVHUB_UPDATE_RESTART"] == "1"
    assert env["MVHUB_UPDATE_READY_URL"] == "http://127.0.0.1:8123/api/ready"
    assert "MVHUB_SESSION_GUARDED" not in env


def test_start_update_reinstalls_same_version_when_health_check_fails(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    root, source = _release_root(tmp_path, version="1.1.0")
    _latest(source, version="1.1.0")
    monkeypatch.setattr(
        release_update,
        "_installation_health",
        lambda *_args, **_kwargs: (False, "runtime damaged"),
    )
    monkeypatch.setattr(release_update, "_launch_bootstrap", lambda *_args, **_kwargs: 9876)

    result = release_update.start_update(activity_check=lambda: 0, root=root)

    assert result["accepted"] is True
    assert result["state"] == "starting"


def test_start_update_blocks_active_generation(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    root, source = _release_root(tmp_path)
    _latest(source)
    monkeypatch.setattr(
        release_update,
        "_launch_bootstrap",
        lambda *_args, **_kwargs: pytest.fail("busy update must not launch"),
    )

    with pytest.raises(release_update.ReleaseUpdateBusyError):
        release_update.start_update(activity_check=lambda: 1, root=root)


def test_start_route_force_skips_activity_check(monkeypatch: pytest.MonkeyPatch):
    """force=True 는 오류 잔여 카드 등으로 active 카운트가 남아 있어도 activity_check 를
    0 으로 바꿔 시작한다(폴더의 update_release.bat 직접 실행과 동일한 우회).
    기본(force 없음)은 여전히 실제 활동 카운트를 본다."""
    monkeypatch.setattr(release_update_router, "_require_local", lambda _request: None)
    monkeypatch.setattr(
        release_update_router,
        "_activity",
        lambda: {"generation_active": 3, "comfy_active": 0, "resolve_active": 0, "active_total": 3},
    )
    captured: dict[str, object] = {}

    def fake_start_update(*, activity_check, ready_url=None, force=False, checkpoint_write=None):
        captured["blocked"] = activity_check() > 0
        captured["force"] = force
        assert checkpoint_write is release_update_router.prepare_remote_checkpoint
        return {"state": "starting", "can_update": False}

    monkeypatch.setattr(release_update_router, "start_update", fake_start_update)
    request = Request(
        {"type": "http", "method": "POST", "path": "/", "headers": [], "client": ("127.0.0.1", 5000)}
    )

    result = asyncio.run(
        release_update_router.release_update_start(
            release_update_router.UpdateStartIn(confirm=True, force=True),
            request,
            x_mvhub_update="1",
        )
    )
    assert captured["blocked"] is False  # 강제 — active 3건이어도 게이트 통과
    # force 는 서비스까지 닿아야 한다 — 여기서 끊기면 막힌 상태를 푸는 화면 단추가 조용히 무력해진다.
    assert captured["force"] is True
    assert result["active_total"] == 3  # 응답에는 실제 카운트가 그대로 남는다

    asyncio.run(
        release_update_router.release_update_start(
            release_update_router.UpdateStartIn(confirm=True),
            request,
            x_mvhub_update="1",
        )
    )
    assert captured["blocked"] is True  # 일반 경로는 여전히 활동 카운트를 본다


def test_update_route_is_limited_to_the_worker_machine(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setattr(request_guards, "local_machine_hosts", lambda: frozenset({"127.0.0.1"}))
    local = Request({"type": "http", "method": "GET", "path": "/", "headers": [], "client": ("127.0.0.1", 5000)})
    remote = Request({"type": "http", "method": "GET", "path": "/", "headers": [], "client": ("192.168.10.44", 5000)})

    release_update_router._require_local(local)
    with pytest.raises(HTTPException) as exc:
        release_update_router._require_local(remote)
    assert exc.value.status_code == 403


def test_shared_server_never_becomes_a_worker_release_updater(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    root, source = _release_root(tmp_path)
    _latest(source)
    monkeypatch.setattr(release_update, "AUTH_ENABLED", True)

    status = release_update.get_status(refresh=True, root=root)
    assert status["install_mode"] == "server"
    assert status["state"] == "unavailable"
    assert status["can_update"] is False


def test_update_activity_counts_inflight_direct_resolve_transfers(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setattr(
        release_update_router,
        "generation_queue_snapshot",
        lambda **_kw: {"active_total": 0, "update_blocking_total": 0},
    )
    monkeypatch.setattr(release_update_router.comfy, "active_run_job_count", lambda: 0)
    monkeypatch.setattr(release_update_router, "active_transfer_count", lambda: 1)

    activity = release_update_router._activity()
    guarded = release_update_router._with_activity({"can_update": True})

    assert activity == {
        "generation_active": 0,
        "comfy_active": 0,
        "resolve_active": 1,
        "result_write_active": 0,
        "active_total": 1,
    }
    assert guarded["can_update"] is False


def test_update_activity_ignores_restart_safe_generation_queue_phases(
    monkeypatch: pytest.MonkeyPatch,
):
    """pending/recovery 잔재는 운영 진단에는 남아도 일반 업데이트를 막지 않는다."""
    monkeypatch.setattr(
        release_update_router,
        "generation_queue_snapshot",
        lambda **_kw: {"active_total": 4, "update_blocking_total": 0},
    )
    monkeypatch.setattr(release_update_router.comfy, "active_run_job_count", lambda: 0)
    monkeypatch.setattr(release_update_router, "active_transfer_count", lambda: 0)

    assert release_update_router._activity() == {
        "generation_active": 0,
        "comfy_active": 0,
        "resolve_active": 0,
        "result_write_active": 0,
        "active_total": 0,
    }
    assert release_update_router._with_activity({"can_update": True})["can_update"] is True


def test_update_scripts_keep_normal_process_cleanup_and_allow_only_explicit_breakaway():
    project_root = Path(__file__).resolve().parents[2]
    update_launcher = (project_root / "update_release.bat").read_text(encoding="utf-8")
    update_runner = (project_root / "run_release_update.ps1").read_text(encoding="utf-8")
    updater = (project_root / "update_release_worker.bat").read_text(encoding="utf-8")
    launcher = (project_root / "run_agent_session.py").read_text(encoding="utf-8")
    builder = (project_root / "release" / "make_release.ps1").read_text(encoding="utf-8")

    assert "MVHUB_UPDATE_TARGET_DIR" in updater
    assert len(update_launcher.splitlines()) == 1
    assert "run_release_update.ps1" in update_launcher
    assert "-Command" in update_launcher
    assert "& $env:MVHUB_UPDATE_RUNNER -Root $env:MVHUB_UPDATE_ROOT" in update_launcher
    assert "[Environment]::Exit($ExitCode)" in update_runner
    assert "Copy-Item -LiteralPath $Worker -Destination $TempWorker" in update_runner
    assert "mvhub-release-update-" in update_runner
    assert "Restart-MvHubAndWaitReady" in updater
    assert "unsafe release filename" in updater
    assert "Assert-PythonRuntime" in updater
    assert "expected 64-bit runtime" in updater
    assert "release runtime must be Python 3.14 x64" in updater
    assert '$_.Name -ne "VERSION.txt"' in updater
    assert "VERSION is the transaction commit marker" in updater
    assert "Move-PathWithRetry" in updater
    assert "Get-UpdateComponents" in updater
    assert "Invoke-ComponentSwap" in updater
    assert "Undo-ComponentSwaps" in updater
    assert '$_.Name -ne "app" -and $_.Name -ne "data"' in updater
    assert "UseShellExecute = $true" in updater
    assert 'MVHUB_NO_BROWSER = "1"' not in updater
    assert "taskkill /T" not in updater
    assert "Get-MvHubProcessIds" in updater
    assert "Get-CimInstance Win32_Process" in updater
    assert "Assert-NoActiveResolveImport -Root $TargetDir" in updater
    assert "app.services.resolve_import_worker" in updater
    assert 'Join-Path $ResolvedRoot "MV_agent.bat"' in updater
    assert "CREATE_BREAKAWAY_FROM_JOB" in launcher
    assert "JOB_OBJECT_LIMIT_BREAKAWAY_OK" in launcher
    assert "backend/app/routers/release_update.py" in builder
    assert "backend/app/services/release_update.py" in builder
    assert '"run_release_update.ps1"' in builder
    assert '"update_release_worker.bat"' in builder
    assert "Assert-PythonRuntimeTree" in builder
    assert "& $Exe -I -B -c $Probe" in builder
    assert "expected 64-bit runtime" in builder


def test_predeploy_gate_defaults_to_a_repeatable_low_spec_server_profile():
    project_root = Path(__file__).resolve().parents[2]
    gate = (project_root / "tools" / "predeploy_gate.ps1").read_text(encoding="utf-8")

    assert '[int]$LoadServerCpuCores = 2' in gate
    assert '[string]$LoadServerPriority = "below-normal"' in gate
    assert '[double]$LoadMaxRssMb = 512.0' in gate
    assert "--server-cpu-cores $LoadServerCpuCores" in gate
    assert "--server-priority $LoadServerPriority" in gate
    assert "--max-rss-mb $LoadMaxRssMb" in gate
    assert "load_server_cpu_cores" in gate
    assert "load_server_priority" in gate
    assert "LoadResult.server_limits.requested_cpu_cores" in gate
    assert "LoadResult.server_limits.priority" in gate
    assert "load_server_cpu_affinity" in gate
    assert "LoadResult.acceptance.checks.rss_within_target" in gate
    assert "load_max_rss_bytes_observed" in gate


def test_predeploy_gate_can_point_the_backup_drill_at_a_source_db():
    """고정 릴리스 폴더엔 backend/data 가 없어 백업 연습이 FileNotFoundError 로 떨어졌다 — 원본을 -BackupSource 로
    넘길 수 있어야 한다(2026-09-30)."""
    project_root = Path(__file__).resolve().parents[2]
    gate = (project_root / "tools" / "predeploy_gate.ps1").read_text(encoding="utf-8")

    assert '[string]$BackupSource = ""' in gate
    assert '$DrillArgs += @("--source", $BackupSource)' in gate
    assert 'verify_backup_restore.py") @DrillArgs' in gate


def test_https_soak_runner_enforces_the_documented_low_spec_profile():
    project_root = Path(__file__).resolve().parents[2]
    soak = (project_root / "tools" / "run_https_soak.ps1").read_text(encoding="utf-8")

    assert '[int]$ServerCpuCores = 4' in soak
    assert '[string]$ServerPriority = "below-normal"' in soak
    assert '[double]$SampleIntervalSeconds = 30' in soak
    assert '[double]$MaxRssMb = 512' in soak
    # The runner passes an argument array through the environment-cleaning wrapper.
    assert "Invoke-IsolatedPython (@($LoadTool)" in soak
    assert "& $PythonExe @PythonArguments" in soak
    assert "'--server-cpu-cores', $ServerCpuCores" in soak
    assert "'--server-priority', $ServerPriority" in soak
    assert "'--sample-interval', $SampleIntervalSeconds" in soak
    assert "'--max-rss-mb', $MaxRssMb" in soak
    assert "'--max-p95-ms', $MaxP95Ms" in soak
    assert "'--max-login-p95-ms', $MaxLoginP95Ms" in soak
    assert "'--max-memory-growth-percent', $MaxMemoryGrowthPercent" in soak
    assert "server_cpu_cores = $ServerCpuCores" in soak
    assert "max_rss_mb = $MaxRssMb" in soak
    assert "$UsesManagedLocalTls" in soak
    assert "Test-TlsCertificatePair" in soak
    assert "New-LocalTlsCertificatePair" in soak
    assert "CreateSelfSigned" in soak
    assert "ExportPkcs8PrivateKeyPem" in soak


def test_release_update_contract_preserves_worker_backup_state_and_outbox():
    project_root = Path(__file__).resolve().parents[2]
    updater = (project_root / "update_release_worker.bat").read_text(encoding="utf-8")
    builder = (project_root / "release" / "make_release.ps1").read_text(encoding="utf-8")

    # 상태 DB와 staging은 backend/data 아래에 있으므로 이 폴더는 패키징·교체 양쪽에서 제외해야 한다.
    assert '"data"' not in builder[builder.index("$BackendFiles = @(") : builder.index(")", builder.index("$BackendFiles = @("))]
    assert '$_.Name -ne "app" -and $_.Name -ne "data"' in updater
    assert '-TargetDir (Join-Path $TargetDir "backend\\data")' not in updater
    assert "worker_backup_state.db" not in builder
    assert "worker-backup-outbox" not in builder


def test_updater_never_passes_null_to_a_dotnet_string_argument():
    """Windows PowerShell 은 .NET 의 [string] 매개변수에 $null 을 넘기면 빈 문자열로 바꾼다.

    2026-09-02 실측 장애: `File.Replace($tmp, $ver, $null)` 의 세 번째 인자(백업 없음)가
    ""가 되어 "The path is not of a legal form." 로 VERSION 커밋이 실패했고, 업데이트
    전체가 롤백됐다. 진짜 null 은 [NullString]::Value 로만 전달된다.
    """
    project_root = Path(__file__).resolve().parents[2]
    updater = (project_root / "update_release_worker.bat").read_text(encoding="utf-8")

    assert "[System.IO.File]::Replace($TempPath, $VersionPath, [NullString]::Value)" in updater

    # 빌드가 버그 있는 워커를 아예 패키징하지 못하게 막는다 — 워커가 깨진 채 배포되면
    # 그 릴리스를 받은 PC 는 스스로 업데이트할 능력을 잃고 수동 복구가 필요해진다.
    builder = (project_root / "release" / "make_release.ps1").read_text(encoding="utf-8")
    assert "Refusing to package" in builder
    assert "[NullString]::Value" in builder
    offenders = re.findall(r"\[System\.[A-Za-z.]+\]::\w+\([^)]*,\s*\$null\s*\)", updater)
    assert offenders == [], offenders


def test_release_builder_requires_verified_python_314_without_an_unproven_resolve_range():
    project_root = Path(__file__).resolve().parents[2]
    builder = (project_root / "release" / "make_release.ps1").read_text(encoding="utf-8")

    assert '-3.14 -c "import sys; print(sys.executable)"' in builder
    assert "Assert-SupportedPython" in builder
    assert "Python 3.14 x64 is required" in builder
    assert "release runtime must be Python 3.14 x64" in builder
    assert "require 64-bit Python" in builder
    assert "3.10-3.12" not in builder
    assert "AllowResolveIncompatiblePython" not in builder


def test_release_builder_ignores_unrelated_build_machine_package_conflicts():
    project_root = Path(__file__).resolve().parents[2]
    builder = (project_root / "release" / "make_release.ps1").read_text(encoding="utf-8")

    # Runtime site-packages is created empty and verified after install. Conflicts from unrelated
    # packages installed on the builder must not look like a failed release in the operator log.
    assert 'Join-Path $Python.Root "Lib\\site-packages"' in builder
    # 2026-10-16(Jay 3A): 백엔드도 지문 잠금 설치 함수(Install-HashLockedPackages)로 — 그 함수가 같은 옵션을 쓰고, 대상이 런타임 site-packages 다
    assert "--ignore-installed --no-warn-conflicts --target $Target" in builder
    assert '-Target $SitePackages -Label "backend"' in builder


def test_release_tooling_hashes_without_powershell_module_autoloading():
    project_root = Path(__file__).resolve().parents[2]
    scripts = {
        "installer": (project_root / "release" / "MVHub_Install.bat").read_text(encoding="utf-8"),
        "updater": (project_root / "update_release_worker.bat").read_text(encoding="utf-8"),
        "builder": (project_root / "release" / "make_release.ps1").read_text(encoding="utf-8"),
        "selector": (project_root / "release" / "select_release.ps1").read_text(encoding="utf-8"),
    }

    # Get-FileHash depends on Microsoft.PowerShell.Utility auto-loading. Some managed
    # Windows PCs disable it, so every release path must use the .NET hash primitive.
    for name, script in scripts.items():
        assert "Get-FileHash" not in script, name
        assert "System.Security.Cryptography.SHA256" in script, name
    assert "System.Security.Cryptography.MD5" in scripts["builder"]
    assert "$env:MVHUB_INSTALL_SCRIPT" in scripts["installer"]
    assert "$env:MVHUB_UPDATE_SCRIPT" in scripts["updater"]


def test_worker_launcher_keeps_startup_failure_visible():
    project_root = Path(__file__).resolve().parents[2]
    launcher = (project_root / "MV_agent.bat").read_text(encoding="utf-8")

    assert 'set "SESSION_EXIT=%ERRORLEVEL%"' in launcher
    assert "Run update_release.bat to verify and repair this installation." in launcher
    assert 'if not "%MVHUB_NO_PAUSE%"=="1" pause' in launcher


@pytest.mark.skipif(os.name != "nt", reason="Windows process cleanup regression")
def test_release_update_cleanup_closes_the_old_visible_launcher(tmp_path: Path):
    project_root = Path(__file__).resolve().parents[2]
    updater = (project_root / "update_release_worker.bat").read_text(encoding="utf-8")
    function_start = updater.index("function Get-MvHubProcessIds")
    function_end = updater.index("function Install-Package", function_start)
    cleanup_functions = updater[function_start:function_end]

    install_root = tmp_path / "MV Hub installed"
    install_root.mkdir()
    launcher = install_root / "MV_agent.bat"
    launcher.write_text("@echo off\r\n:wait\r\ngoto wait\r\n", encoding="ascii")
    process = subprocess.Popen(  # noqa: S603 - isolated test-owned batch process
        [os.environ.get("ComSpec", "cmd.exe"), "/d", "/c", "call", str(launcher)],
        cwd=install_root,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
    )
    harness = tmp_path / "verify_cleanup.ps1"
    harness.write_text(
        "param([string]$Root)\n$ErrorActionPreference = 'Stop'\n"
        + cleanup_functions
        + "\nStop-MvHubProcesses -Root $Root\n",
        encoding="utf-8-sig",
    )
    try:
        completed = subprocess.run(
            [
                "powershell.exe",
                "-NoProfile",
                "-ExecutionPolicy",
                "Bypass",
                "-File",
                str(harness),
                "-Root",
                str(install_root),
            ],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=15,
            check=False,
        )
        output = completed.stdout + completed.stderr
        assert completed.returncode == 0, output
        assert "Stopping running MV Hub processes" in output
        assert process.wait(timeout=3) != 0
    finally:
        if process.poll() is None:
            process.kill()
            process.wait(timeout=3)


# 2026-10-27: Claude/Codex restart the MV Hub MCP connector from the install runtime as soon as the
# updater kills it, which failed the stop check and pinned the swapped-out runtime folder.
_CONNECTOR_FUNCTIONS = ("Get-MvHubProcessIds", "Test-McpConnector", "Stop-MvHubProcesses", "Stop-McpConnectors",
                        "Wait-WorkerDrain", "Remove-SwapLeftovers", "Get-TransientLockCode", "Move-PathWithRetry",
                        "Get-BytecodeOnlyFiles", "Move-IntoPlace")
_NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0)


def _updater_functions(*names: str) -> str:
    payload = _worker_payload()
    blocks = []
    for name in names:
        start = payload.index("\nfunction " + name + " {")
        blocks.append(payload[start : payload.index("\n}\n", start) + 3])
    return "".join(blocks)


def _connector_harness(tmp_path: Path, root: Path, body: str) -> subprocess.CompletedProcess[str]:
    harness = tmp_path / "connector_harness.ps1"
    harness.write_text(
        "param([string]$Root)\n$ErrorActionPreference = 'Stop'\n$TargetDir = $Root\n"
        "$script:RetryableMoveCodes = @(5, 32, 33)\n"
        + _updater_functions(*_CONNECTOR_FUNCTIONS)
        + "\n"
        + body
        + "\n",
        encoding="utf-8-sig",
    )
    return _run_ps(harness, "-Root", str(root))


def _fake_install_with_connector(tmp_path: Path) -> tuple[Path, list[str]]:
    """<root>\\runtime\\python\\python.exe is a copy of this interpreter (stdlib via ._pth), like the bundle."""
    import shutil
    import sys

    root = tmp_path / "MV Hub installed"
    runtime = root / "runtime" / "python"
    runtime.mkdir(parents=True)
    base = Path(sys._base_executable).parent
    for item in [base / "python.exe", *base.glob("*.dll")]:
        shutil.copy2(item, runtime / item.name)
    dll = next(p for p in base.glob("python3*.dll") if p.stem != "python3")
    (runtime / f"{dll.stem}._pth").write_text(f"{base / 'Lib'}\n{base / 'DLLs'}\n", encoding="utf-8")
    script = root / "tools" / "mcp_adapter" / "server.py"
    script.parent.mkdir(parents=True)
    script.write_text("import time\ntime.sleep(60)\n", encoding="ascii")
    (root / "MV_agent.bat").write_text("@echo off\r\n:wait\r\ngoto wait\r\n", encoding="ascii")
    return root, [str(runtime / "python.exe"), "-I", "-S", str(script), "--url", "http://127.0.0.1:9"]


def _start(argv: list[str], cwd: Path | None = None) -> subprocess.Popen:
    return subprocess.Popen(  # noqa: S603 - isolated test-owned process
        argv, cwd=cwd, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        creationflags=_NO_WINDOW,
    )


def _launcher_argv(root: Path) -> list[str]:
    return [os.environ.get("ComSpec", "cmd.exe"), "/d", "/c", "call", str(root / "MV_agent.bat")]


class _Respawner:
    """Plays Claude/Codex: a parent outside the install restarts the process right after it dies."""

    def __init__(self, argv: list[str]):
        import threading

        self.argv, self.stopped, self.process = argv, False, None
        self.thread = threading.Thread(target=self._loop, daemon=True)

    def _loop(self) -> None:
        import time

        while not self.stopped:
            if self.process is None or self.process.poll() is not None:
                self.process = _start(self.argv)
            time.sleep(0.05)

    def __enter__(self) -> "_Respawner":
        import time

        self.thread.start()
        time.sleep(1.0)
        return self

    def __exit__(self, *_exc) -> None:
        self.stopped = True
        self.thread.join(5)
        if self.process and self.process.poll() is None:
            self.process.kill()
            self.process.wait(timeout=5)


@pytest.mark.skipif(os.name != "nt", reason="Windows updater")
def test_mcp_connector_is_only_the_registered_command(tmp_path: Path):
    spaced, plain = "C:\\MV Hub\\", "C:\\Hub\\"
    py, script = spaced + "runtime\\python\\python.exe", spaced + "tools\\mcp_adapter\\server.py"
    cases = {
        "registered": (spaced, py, f'"{py}" -I -S "{script}" --url http://127.0.0.1:8010 --profile p', True),
        "no flags": (spaced, py, f'"{py}" "{script}"', True),
        "other case": (spaced, py.upper(), f'"{py.upper()}" -I -S "{script.lower()}"', True),
        "unquoted": (plain, plain + "runtime\\python\\python.exe",
                     f"{plain}runtime\\python\\python.exe -I -S {plain}tools\\mcp_adapter\\server.py --url u", True),
        "spaced path unquoted": (spaced, py, f'"{py}" -I -S {script}', False),  # Python would run "C:\MV"
        "backup copy": (spaced, py, f'"{py}" -I -S "{script}.bak"', False),
        "longer name": (spaced, py, f'"{py}" -I -S "{script}2"', False),
        "longer path": (spaced, py, f'"{py}" -I -S "{script}\\extra.py"', False),
        "argument of other script": (spaced, py, f'"{py}" other.py "{script}"', False),
        "option value": (spaced, py, f'"{py}" -X "{script}" -c pass', False),
        "other flag": (spaced, py, f'"{py}" -i "{script}"', False),
        "other executable": (spaced, spaced + "runtime\\node\\node.exe", f'"{spaced}runtime\\node\\node.exe" "{script}"', False),
        "unreadable command line": (spaced, py, None, False),
    }
    (tmp_path / "cases.json").write_text(
        json.dumps([{"name": k, "root": r, "exe": e, "cmd": c} for k, (r, e, c, _) in cases.items()]), encoding="utf-8"
    )
    body = (
        f"$Out = @{{}}\nforeach ($C in (Get-Content -LiteralPath '{tmp_path / 'cases.json'}' -Raw | ConvertFrom-Json)) {{\n"
        "    $Out[$C.name] = [bool](Test-McpConnector -Process ([pscustomobject]@{ ExecutablePath = $C.exe; CommandLine = $C.cmd }) -ResolvedRoot $C.root)\n"
        "}\nWrite-Output ('RESULT ' + ($Out | ConvertTo-Json -Compress))\n"
    )
    completed = _connector_harness(tmp_path, tmp_path, body)
    assert completed.returncode == 0, completed.stdout + completed.stderr
    result = json.loads(completed.stdout.split("RESULT ", 1)[1])
    assert result == {name: expected for name, (*_, expected) in cases.items()}


@pytest.mark.skipif(os.name != "nt", reason="Windows process cleanup regression")
def test_release_update_stop_does_not_wait_for_a_respawning_mcp_connector(tmp_path: Path):
    root, connector = _fake_install_with_connector(tmp_path)
    app = _start(_launcher_argv(root), cwd=root)
    try:
        with _Respawner(connector):
            completed = _connector_harness(tmp_path, root, "Stop-MvHubProcesses -Root $Root")
        output = completed.stdout + completed.stderr
        assert completed.returncode == 0, output
        assert "still running" not in output
        assert app.wait(timeout=3) != 0
    finally:
        if app.poll() is None:
            app.kill()


@pytest.mark.skipif(os.name != "nt", reason="Windows process cleanup regression")
def test_release_update_stop_still_fails_when_the_app_keeps_coming_back(tmp_path: Path):
    root, _ = _fake_install_with_connector(tmp_path)
    with _Respawner(_launcher_argv(root)):
        completed = _connector_harness(tmp_path, root, "Stop-MvHubProcesses -Root $Root")
    output = completed.stdout + completed.stderr
    assert completed.returncode != 0
    assert "Some MV Hub processes are still running" in output


@pytest.mark.skipif(os.name != "nt", reason="Windows process cleanup regression")
def test_release_update_drain_ignores_a_lone_mcp_connector(tmp_path: Path):
    root, connector = _fake_install_with_connector(tmp_path)
    process = _start(connector)
    try:
        # Nothing listens on port 9: reaching the readiness call would throw.
        body = "$ReadyUrl = 'http://127.0.0.1:9/api/ready'\nWait-WorkerDrain\nWrite-Output 'drain-skipped'"
        completed = _connector_harness(tmp_path, root, body)
        assert completed.returncode == 0, completed.stdout + completed.stderr
        assert "drain-skipped" in completed.stdout
    finally:
        process.kill()
        process.wait(timeout=5)


@pytest.mark.skipif(os.name != "nt", reason="Windows leftover cleanup regression")
def test_swap_leftover_pinned_by_a_restarted_mcp_connector_is_removed(tmp_path: Path):
    import time

    root, connector = _fake_install_with_connector(tmp_path)
    process = _start(connector)
    app = _start(_launcher_argv(root), cwd=root)
    quarantine = root / "update-quarantine.cafe0000"
    quarantine.mkdir()
    (quarantine / "keep.txt").write_text("backup", encoding="ascii")
    try:
        time.sleep(1.0)
        previous = root / "runtime" / "python.previous.abcd1234"
        os.rename(root / "runtime" / "python", previous)  # a renamed folder keeps the running image
        (root / "runtime" / "python").mkdir()
        body = (
            "$SwapToken = 'abcd1234'\n$T = Join-Path $Root 'runtime\\python'\n"
            "Remove-SwapLeftovers -Components @(@{ Target = $T; Previous = ($T + '.previous.abcd1234'); Staged = ($T + '.next.abcd1234') })"
        )
        completed = _connector_harness(tmp_path, root, body)
        output = completed.stdout + completed.stderr
        assert completed.returncode == 0, output
        assert not previous.exists(), output
        assert process.wait(timeout=5) is not None
        assert app.poll() is None
        assert (quarantine / "keep.txt").exists()
    finally:
        for running in (process, app):
            if running.poll() is None:
                running.kill()
                running.wait(timeout=5)


@pytest.mark.skipif(os.name != "nt", reason="Windows updater")
@pytest.mark.parametrize("tamper", ["none", "start time", "command line"])
def test_stop_mcp_connectors_rechecks_identity_before_killing(tmp_path: Path, tamper: str):
    root, connector = _fake_install_with_connector(tmp_path)
    process = _start(connector)
    # The identity read right before the kill is a stand-in that differs from the listing.
    change = {
        "none": "",
        "start time": "$Copy.CreationDate = $_.CreationDate.AddSeconds(-5)",
        "command line": "$Copy.CommandLine = 'python.exe other.py'",
    }[tamper]
    body = (
        "function Get-CimInstance {\n"
        "    [CmdletBinding()] param([Parameter(Position = 0)][string]$ClassName, [string]$Filter)\n"
        "    if (-not $Filter) { return CimCmdlets\\Get-CimInstance -ClassName $ClassName }\n"
        "    CimCmdlets\\Get-CimInstance -ClassName $ClassName -Filter $Filter | ForEach-Object {\n"
        f"        $Copy = $_ | Select-Object *\n        {change}\n        $Copy\n"
        "    }\n}\nStop-McpConnectors -Root $Root\n"
    )
    try:
        completed = _connector_harness(tmp_path, root, body)
        assert completed.returncode == 0, completed.stdout + completed.stderr
        if tamper == "none":
            assert process.wait(timeout=5) is not None
        else:
            assert process.poll() is None
    finally:
        if process.poll() is None:
            process.kill()
            process.wait(timeout=5)


# An importing process whose folder was renamed away writes .pyc to the old path and recreates it.
_RECREATED = {
    "runtime\\python": ["Lib\\asyncio\\__pycache__\\base_events.cpython-314.pyc",
                        "Lib\\__pycache__\\selectors.cpython-314.pyc.2380512",
                        "Lib\\email\\__pycache__\\"],
    "tools": ["mcp_adapter\\site-packages\\pydantic\\__pycache__\\main.cpython-314.pyc"],
}
# Stand-in for the connector stop: records whether the bytecode still existed when it was called.
_STOP_STUB = (
    "$script:StopSawBytecode = @()\n"
    "function Stop-McpConnectors { param([string]$Root) $script:StopSawBytecode += [bool](Get-ChildItem -LiteralPath $Target "
    "-Recurse -Force -File -Filter '*.pyc*'); return $script:StopResult }\n$script:StopResult = $true\n"
)


def _recreated_target(root: Path, component: str) -> tuple[Path, Path]:
    target, staged = root / component, root / (component + ".next.abcd1234")
    for name in _RECREATED[component]:
        path = target / name
        if name.endswith("\\"):
            path.mkdir(parents=True)
        else:
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(b"pyc")
    staged.mkdir(parents=True)
    (staged / "new.txt").write_text("staged", encoding="ascii")
    return target, staged


@pytest.mark.skipif(os.name != "nt", reason="Windows updater")
@pytest.mark.parametrize("component", ["runtime\\python", "tools"])
def test_move_into_place_clears_bytecode_a_connector_recreated(tmp_path: Path, component: str):
    target, staged = _recreated_target(tmp_path, component)
    body = (
        f"$Target = '{target}'\n" + _STOP_STUB
        + f"Move-IntoPlace -Path '{staged}' -Destination $Target -Label 'test'\n"
        "Write-Output ('STOP ' + ($script:StopSawBytecode -join ','))\n"
    )
    completed = _connector_harness(tmp_path, tmp_path, body)
    assert completed.returncode == 0, completed.stdout + completed.stderr
    assert "STOP True" in completed.stdout  # the writer is stopped before anything is deleted
    assert (target / "new.txt").read_text(encoding="ascii") == "staged"
    assert not staged.exists()
    assert not list(target.rglob("*.pyc*"))


@pytest.mark.skipif(os.name != "nt", reason="Windows updater")
@pytest.mark.parametrize("extra", ["plain file", "hidden file", "pyc outside __pycache__", "junction", "connector not stopped"])
def test_move_into_place_leaves_anything_but_bytecode_alone(tmp_path: Path, extra: str):
    target, staged = _recreated_target(tmp_path, "runtime\\python")
    outside = tmp_path / "outside"
    outside.mkdir()
    (outside / "keep.cpython-314.pyc").write_bytes(b"not ours")
    if extra == "plain file":
        (target / "Lib" / "user.txt").write_text("data", encoding="ascii")
    elif extra == "hidden file":
        hidden = target / "desktop.ini"
        hidden.write_text("data", encoding="ascii")
        subprocess.run(["attrib", "+h", str(hidden)], check=True, creationflags=_NO_WINDOW)
    elif extra == "pyc outside __pycache__":
        (target / "Lib" / "stray.pyc").write_bytes(b"pyc")
    elif extra == "junction":
        (target / "Lib" / "json").mkdir()
        subprocess.run(["cmd", "/c", "mklink", "/J", str(target / "Lib" / "json" / "__pycache__"), str(outside)],
                       check=True, capture_output=True, creationflags=_NO_WINDOW)
    before = sorted(str(p) for p in target.rglob("*"))
    body = (
        f"$Target = '{target}'\n" + _STOP_STUB
        + ("$script:StopResult = $false\n" if extra == "connector not stopped" else "")
        + f"Move-IntoPlace -Path '{staged}' -Destination $Target -Label 'test'\n"
    )
    completed = _connector_harness(tmp_path, tmp_path, body)
    output = completed.stdout + completed.stderr
    assert completed.returncode != 0
    assert ("did not stop" if extra == "connector not stopped" else "destination already exists") in output, output
    assert sorted(str(p) for p in target.rglob("*")) == before
    assert (outside / "keep.cpython-314.pyc").exists()
    assert (staged / "new.txt").exists()


@pytest.mark.skipif(os.name != "nt", reason="Windows updater")
def test_move_into_place_retries_when_bytecode_reappears_before_the_move(tmp_path: Path):
    target = tmp_path / "runtime" / "python"
    staged = tmp_path / "runtime" / "python.next.abcd1234"
    staged.mkdir(parents=True)
    (staged / "new.txt").write_text("staged", encoding="ascii")
    body = (
        f"$Target = '{target}'\n" + _STOP_STUB
        + "$Real = ${function:Move-PathWithRetry}\n$script:Moves = 0\n"
        "function Move-PathWithRetry { param([string]$Path, [string]$Destination, [string]$Label)\n"
        "    $script:Moves++\n"
        "    if ($script:Moves -eq 1) { $Cache = Join-Path $Destination 'Lib\\__pycache__'; New-Item -ItemType Directory -Force -Path $Cache | Out-Null; "
        "Set-Content -LiteralPath (Join-Path $Cache 'late.cpython-314.pyc') -Value 'x' }\n"
        "    & $Real -Path $Path -Destination $Destination -Label $Label\n}\n"
        f"Move-IntoPlace -Path '{staged}' -Destination $Target -Label 'test'\n"
        "Write-Output ('MOVES ' + $script:Moves)\n"
    )
    completed = _connector_harness(tmp_path, tmp_path, body)
    assert completed.returncode == 0, completed.stdout + completed.stderr
    assert "MOVES 2" in completed.stdout
    assert (target / "new.txt").read_text(encoding="ascii") == "staged"
    assert not list(target.rglob("*.pyc"))


def test_only_moves_into_the_live_path_clear_recreated_bytecode():
    payload = _worker_payload()
    swap = payload[payload.index("function Invoke-ComponentSwap") : payload.index("function Undo-ComponentSwaps")]
    undo = payload[payload.index("function Undo-ComponentSwaps") : payload.index("function Remove-SwapLeftovers")]
    assert "Move-IntoPlace -Path $Component.Staged -Destination $Component.Target" in swap
    assert "Move-PathWithRetry -Path $Component.Target -Destination $Component.Previous" in swap
    assert "Move-IntoPlace -Path $Component.Previous -Destination $Component.Target" in undo
    assert 'Move-PathWithRetry -Path $Component.Target -Destination ($Component.Target + ".rollback." + $SwapToken)' in undo
    assert payload.count("Move-IntoPlace -Path") == 2


def test_updater_counts_only_the_app_for_drain_and_relaunch_and_cleans_after_finalize():
    payload = _worker_payload()
    relaunch = payload[payload.index("function Start-MvHubAfterFailure") : payload.index("$SourceFile = Join-Path")]
    assert "Get-MvHubProcessIds -ResolvedRoot $ResolvedRoot -Kind App" in relaunch
    drain = payload[payload.index("function Wait-WorkerDrain") : payload.index("function Finalize-FailedInstall")]
    assert "-Kind App" in drain
    finalize = payload[payload.index("function Finalize-FailedInstall") : payload.index("function Install-Package")]
    cleanup = finalize.index("Remove-SwapLeftovers")
    assert finalize.index("Commit-VersionMarker -Version $script:InstallJournal.previous_version") < cleanup
    assert finalize.index("return", finalize.index("$script:HadRecoveryAssets -or")) < cleanup
    # The stop flag still flips only after a successful stop, so a failed stop restores the control record.
    assert "if ($script:PreviousControl -and -not $script:ProcessesStopped)" in finalize
    install = payload[payload.index("function Install-Package") :]
    assert "Stop-MvHubProcesses -Root $TargetDir\n    $script:ProcessesStopped = $true" in install


def test_first_installer_delegates_to_the_verified_package_updater():
    project_root = Path(__file__).resolve().parents[2]
    installer = (project_root / "release" / "MVHub_Install.bat").read_text(encoding="utf-8")
    builder = (project_root / "release" / "make_release.ps1").read_text(encoding="utf-8")

    assert 'if exist "%~dp0packages\\latest.json"' in installer
    assert 'Join-Path $ExtractDir "update_release.bat"' in installer
    assert '$env:MVHUB_UPDATE_TARGET_DIR = $TargetDir' in installer
    assert "latest.json contains an unsafe release filename" in installer


def test_release_builder_publishes_only_an_immutable_candidate():
    """B안: 빌드는 후보만 올린다 — 공개 표지(latest.json)·공용 설치기는 [공지] 전엔 그대로."""
    builder = (Path(__file__).resolve().parents[2] / "release" / "make_release.ps1").read_text(encoding="utf-8-sig")
    # 한 번 만든 zip 은 다시 만들지 않는다(빌드 전에 멈춤), 출력 폴더=게시 폴더 금지
    assert builder.index("Package already exists") < builder.index('Write-Host "[1/8]')
    assert "OutputDir must not be the publish folder" in builder
    assert "$PublishTarget = if ($SkipPublish)" in builder  # 안전 비교는 -SkipPublish 여도 한다
    # 지우는 곳은 방금 만든 zip 의 검증 실패 정리뿐 — 만들기 전에 옛 zip 을 지우지 않는다
    assert builder.index("Remove-Item -LiteralPath $ZipPath") > builder.index("Compress-Archive")
    # 게시: 같은 이름 다른 지문 거부 → .part 복사 → 덮어쓰기 없는 Move → 잠금 안 후보 표지
    publisher = (Path(__file__).resolve().parents[2] / 'release/release_manifest_io.ps1').read_text(encoding='utf-8-sig')
    assert 'Publish-QualifiedRelease -CandidatePath $PublishCandidatePath' in builder
    assert 'Immutable published file differs.' in publisher
    move = publisher.index('[System.IO.File]::Move($Part, $Destination)')
    candidate = publisher.index('Write-ManifestAtomic -Path $SelectedPath -Bytes $Evidence.Bytes')
    assert publisher.index('Open-ReleaseLock -Directory $Directory') < candidate and move < candidate
    assert "-Destination $PublishTarget" not in builder  # 설치기·latest.json 을 공개 폴더에 복사하지 않는다
    assert 'Join-Path $PublishTarget "latest.json"' not in builder
    assert "Move-Item" not in builder  # PS 5.1 Move-Item -Force 는 '삭제 후 이동'(Codex r3)


@pytest.mark.skipif(os.name != "nt", reason="Windows batch bootstrap regression")
def test_manual_updater_survives_its_installed_batch_being_overwritten(tmp_path: Path):
    """The installed launcher and runner may both be replaced while TEMP keeps running."""
    project_root = Path(__file__).resolve().parents[2]
    installed = tmp_path / "installed"
    temp_dir = tmp_path / "temp"
    installed.mkdir()
    temp_dir.mkdir()
    (installed / "update_release.bat").write_text(
        (project_root / "update_release.bat").read_text(encoding="utf-8"), encoding="ascii"
    )
    (installed / "run_release_update.ps1").write_text(
        (project_root / "run_release_update.ps1").read_text(encoding="utf-8"), encoding="ascii"
    )
    (installed / "update_release_worker.bat").write_text(
        """@echo off
>"%MVHUB_UPDATE_TARGET_DIR%\\update_release.bat" echo @echo off
>"%MVHUB_UPDATE_TARGET_DIR%\\run_release_update.ps1" echo exit 99
>"%MVHUB_UPDATE_TARGET_DIR%\\update_release_worker.bat" echo @exit /b 99
>"%MVHUB_UPDATE_TARGET_DIR%\\update-finished.txt" echo safe
echo [3/3] Update complete.
exit /b 0
""",
        encoding="ascii",
    )

    env = os.environ.copy()
    env["TEMP"] = str(temp_dir)
    env["TMP"] = str(temp_dir)
    env["MVHUB_NO_PAUSE"] = "1"
    env.pop("MVHUB_UPDATE_TARGET_DIR", None)
    completed = subprocess.run(
        ["cmd.exe", "/d", "/c", str(installed / "update_release.bat")],
        cwd=installed,
        env=env,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=15,
        check=False,
    )

    output = completed.stdout + completed.stderr
    assert completed.returncode == 0, output
    assert "[3/3] Update complete." in output
    assert (installed / "update-finished.txt").read_text(encoding="ascii").strip() == "safe"
    assert "not recognized" not in output
    assert "Failed to prepare MV Hub updater" not in output
    assert not list(temp_dir.glob("mvhub-release-update-*.bat"))


@pytest.mark.skipif(os.name != "nt", reason="Windows temporary-folder fallback regression")
def test_manual_updater_uses_local_app_data_when_temp_variables_are_empty(tmp_path: Path):
    project_root = Path(__file__).resolve().parents[2]
    installed = tmp_path / "설치 폴더 with spaces"
    local_app_data = tmp_path / "로컬 앱 데이터"
    installed.mkdir()
    (installed / "update_release.bat").write_text(
        (project_root / "update_release.bat").read_text(encoding="utf-8"), encoding="ascii"
    )
    (installed / "run_release_update.ps1").write_text(
        (project_root / "run_release_update.ps1").read_text(encoding="utf-8"), encoding="utf-8-sig"
    )
    (installed / "update_release_worker.bat").write_text(
        '@echo off\r\n>"%MVHUB_UPDATE_TARGET_DIR%\\fallback-finished.txt" echo safe\r\nexit /b 0\r\n',
        encoding="ascii",
    )

    env = os.environ.copy()
    env["TEMP"] = ""
    env["TMP"] = ""
    env["LOCALAPPDATA"] = str(local_app_data)
    env["MVHUB_NO_PAUSE"] = "1"
    env.pop("MVHUB_UPDATE_TARGET_DIR", None)
    # ★런처는 전체 경로로 부른다. 이름만 주면 cmd 가 '현재 폴더'에서 찾아야 하는데,
    # NoDefaultCurrentDirectoryInExePath=1 인 셸(보안 설정·일부 CI/도구 셸)에서는 그 탐색이
    # 꺼져 있어 이 테스트만 "not recognized" 로 실패했다 — 검증 대상(TEMP 비었을 때의 임시
    # 폴더 폴백)과 무관한 오탐이다. 실제 업데이트 경로도 %~dp0/전체 경로만 쓰므로(형제
    # 테스트들과 동일) 전체 경로 호출이 운영 동작에 더 가깝다. cwd 는 그대로 둔다.
    completed = subprocess.run(
        ["cmd.exe", "/d", "/c", "call", str(installed / "update_release.bat")],
        cwd=installed,
        env=env,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=15,
        check=False,
    )

    output = completed.stdout + completed.stderr
    assert completed.returncode == 0, output
    assert (installed / "fallback-finished.txt").read_text(encoding="ascii").strip() == "safe"
    fallback_temp = local_app_data / "Temp"
    assert fallback_temp.is_dir()
    assert not list(fallback_temp.glob("mvhub-release-update-*.bat"))


@pytest.mark.skipif(os.name != "nt", reason="Windows batch bootstrap regression")
def test_manual_updater_propagates_isolated_worker_failure(tmp_path: Path):
    """A real worker failure must remain visible to callers and automation."""
    project_root = Path(__file__).resolve().parents[2]
    installed = tmp_path / "installed"
    temp_dir = tmp_path / "temp"
    installed.mkdir()
    temp_dir.mkdir()
    (installed / "update_release.bat").write_text(
        (project_root / "update_release.bat").read_text(encoding="utf-8"), encoding="ascii"
    )
    (installed / "run_release_update.ps1").write_text(
        (project_root / "run_release_update.ps1").read_text(encoding="utf-8"), encoding="ascii"
    )
    (installed / "update_release_worker.bat").write_text(
        "@echo off\r\necho worker failed\r\nexit /b 23\r\n",
        encoding="ascii",
    )

    env = os.environ.copy()
    env["TEMP"] = str(temp_dir)
    env["TMP"] = str(temp_dir)
    env["MVHUB_NO_PAUSE"] = "1"
    env.pop("MVHUB_UPDATE_TARGET_DIR", None)
    completed = subprocess.run(
        ["cmd.exe", "/d", "/c", str(installed / "update_release.bat")],
        cwd=installed,
        env=env,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=15,
        check=False,
    )

    assert completed.returncode == 23
    assert "worker failed" in completed.stdout
    assert not list(temp_dir.glob("mvhub-release-update-*.bat"))


def _worker_payload() -> str:
    """update_release_worker.bat 의 PowerShell payload 부분(마커 아래)만 반환."""
    project_root = Path(__file__).resolve().parents[2]
    raw = (project_root / "update_release_worker.bat").read_text(encoding="utf-8")
    marker = "### MVHUB_" + "UPDATE_POWERSHELL ###"
    parts = raw.split(marker)
    assert len(parts) >= 2, "worker payload marker missing"
    return parts[-1]


def test_updater_transaction_stages_before_stopping_and_rolls_back_everything():
    """2026-09-02 실측 실패(백신 잠금 1회로 업데이트 전체 사망 + 혼합 트리) 재발 방지 계약."""
    payload = _worker_payload()

    # 재시도는 잠금 계열 Win32 코드(5/32/33)만 — 경로 없음·목적지 존재는 즉시 실패해야 한다.
    assert "$script:RetryableMoveCodes = @(5, 32, 33)" in payload
    # 모든 rename 은 재시도 헬퍼(Directory/File.Move)를 지나야 한다 — raw Rename-Item 금지.
    assert "Rename-Item" not in payload
    assert "[System.IO.Directory]::Move" in payload

    install_body = payload[payload.index("function Install-Package") :]
    # 스테이징(복사)은 앱이 살아 있는 동안 — 다운타임은 rename+검증으로 줄인다.
    assert install_body.index("New-StagedComponents -ExtractDir") < install_body.index(
        "Stop-MvHubProcesses -Root"
    )
    # 커밋 마커(VERSION)는 설치 검증이 전부 통과한 뒤에만 쓴다.
    assert install_body.index('Assert-BundledCli -Root $TargetDir') < install_body.index(
        "Commit-VersionMarker"
    )
    # 실패 시 완료된 스왑 전부 롤백, 롤백 미완이면 recovery_required 로 승급(백업 보존).
    assert "Undo-ComponentSwaps -Components" in install_body
    assert '"recovery_required"' in install_body

    # 루트·backend 메타 파일도 같은 스왑 트랜잭션을 지난다(Copy-Item -Force 직덮어쓰기 금지).
    assert "root/backend metadata" in payload
    assert '$_.Name -ne "VERSION.txt"' in payload
    assert '$_.Name -ne "app" -and $_.Name -ne "data"' in payload


def test_updater_restarts_the_app_after_failure_without_touching_state():
    payload = _worker_payload()

    fail_fn = payload[
        payload.index("function Start-MvHubAfterFailure") : payload.index("$SourceFile = Join-Path")
    ]
    # 실패 재기동은 상태를 절대 쓰지 않는다 — failed 기록이 화면에 남아야 한다(코덱스 검토).
    assert "Write-UpdateState" not in fail_fn
    # 이미 살아 있는 허브(new_committed 의 readiness 초과)에 launcher 를 겹치지 않는다.
    assert "Get-MvHubProcessIds" in fail_fn

    main_catch = payload[payload.index("$InstallFailure = $_") :]
    # 상태 기록은 best-effort — 기록 실패가 재기동을 막으면 앱이 죽은 채 남는다(코덱스 BLOCK).
    assert "could not record the failed state" in main_catch
    assert main_catch.index("could not record the failed state") < main_catch.index(
        "Start-MvHubAfterFailure"
    )
    assert "throw $InstallFailure" in main_catch
    # 새 코드의 DB 쓰기 가능 뒤에는 현재 DB 호환 판정·원상 복원 후에만 재기동한다.
    assert 'Finalize-FailedInstall' in main_catch
    assert '$script:RecoveryState -eq "rolled_back"' in main_catch
    assert '$script:RecoveryState -eq "new_committed"' not in main_catch


def test_updater_quarantines_leftovers_without_guessing_and_before_version_checks():
    """다중 컴포넌트 크래시에서 파일 존재만으로 방향 판별은 불가(코덱스 리뷰) —
    잔재는 추측·삭제 없이 격리 보존하고, 새 전체 설치가 트리를 확정한다."""
    payload = _worker_payload()

    quarantine_fn = payload[
        payload.index("function Move-LeftoversToQuarantine") : payload.index("function New-StagedComponents")
    ]
    # 백업(.previous/.rollback)은 삭제하지 않고 격리 폴더로 보존 이동한다.
    assert "preserving leftover backup in quarantine" in quarantine_fn
    assert "update-quarantine." in quarantine_fn
    # 삭제되는 것은 일회용 스테이징 사본(.next)뿐이다.
    assert "removing stale staging copy" in quarantine_fn
    # 토큰 형식(8자리 hex)이 맞는 우리 잔재만 다룬다 — 사용자 폴더 오폭 방지.
    assert "[0-9a-f]{8}" in quarantine_fn

    # 잔재 처리는 동버전 조기 반환(NeedsInstall 판정)보다 앞 — 동버전 recovery 진입점.
    main_body = payload[payload.index("[1/3] Checking MV Hub release server") :]
    assert main_body.index("Move-LeftoversToQuarantine") < main_body.index("$NeedsInstall = ")
    # 복구 자산이 있던 트리는 얕은 검증으로 up_to_date 확정 불가 — 무조건 전체 재설치.
    assert "-or $script:HadRecoveryAssets" in main_body

    # 복구 재설치가 또 실패하면: 격리 백업 보존(-IncludeQuarantine 은 성공 확정 후만),
    # 롤백이 됐어도 그 트리는 신뢰 불가라 recovery_required 로 부팅 금지(코덱스 리뷰).
    install_body = payload[payload.index("function Install-Package") :]
    assert "Recovery reinstall failed" in install_body
    cleanup_calls = [
        line.strip() for line in payload.splitlines() if "Remove-SwapLeftovers -Components" in line
    ]
    assert "Remove-SwapLeftovers -Components $script:InstalledComponents -IncludeQuarantine" in cleanup_calls
    assert "Remove-SwapLeftovers -Components $Components" in cleanup_calls  # 실패 경로: 격리 미포함

    swap_fn = payload[
        payload.index("function Invoke-ComponentSwap") : payload.index("function Undo-ComponentSwaps")
    ]
    # journal 최초 기록은 필수(-Required) — 첫 rename 전에 기록 불가면 트리 무변경 중단.
    assert "Write-UpdateJournal $Components -Required" in swap_fn
    # intent journal 이 정확하도록 HadPrevious 는 첫 rename 전에 전량 계산한다.
    assert swap_fn.index("$Component.HadPrevious = [bool]") < swap_fn.index("-Required")

    # 성공 확정 후에만 격리 백업을 정리한다.
    cleanup_fn = payload[
        payload.index("function Remove-SwapLeftovers") : payload.index("function Commit-VersionMarker")
    ]
    assert "update-quarantine.*" in cleanup_fn

    # INSTALL_SOURCE.txt 는 트랜잭션 밖 비원자 쓰기라 워커에서 다시 쓰지 않는다(코덱스 BLOCK).
    assert 'Set-Content -LiteralPath (Join-Path $TargetDir "INSTALL_SOURCE.txt")' not in payload

    # 설치 락은 공유 위반(32/33)만 "이미 실행 중"으로 판정 — ACL·디스크 오류는 일반 실패.
    assert "$Win32Code -eq 32 -or $Win32Code -eq 33" in payload


def test_updater_cleans_backups_only_after_the_new_version_is_confirmed():
    payload = _worker_payload()
    main_body = payload[payload.index("if ($NeedsInstall) {") :]
    # 자동 재시작 경로에선 readiness 확인 후에만 .previous 백업을 지운다.
    assert main_body.index("Restart-MvHubAndWaitReady") < main_body.index(
        "Remove-SwapLeftovers -Components $script:InstalledComponents"
    )


def test_updater_duplicate_run_exits_17_and_wrapper_preserves_live_state():
    project_root = Path(__file__).resolve().parents[2]
    raw = (project_root / "update_release_worker.bat").read_text(encoding="utf-8")
    payload = _worker_payload()
    # 설치 폴더 배타 잠금 — 수동 bat 이중 실행이 진행 중 업데이트를 방해하지 못한다.
    assert "[Environment]::Exit(17)" in payload
    bat_part = raw.split("### MVHUB_" + "UPDATE_POWERSHELL ###")[0]
    assert 'if "%UPDATE_EXIT%"=="17"' in bat_part
    # 17 분기는 generic failed 기록 분기보다 앞 — 살아 있는 업데이터의 상태를 덮지 않는다.
    assert bat_part.index('=="17"') < bat_part.index("Update script failed (exit")


def test_failed_state_survives_background_refresh_until_resolved(tmp_path: Path):
    """알림센터의 60초 refresh=true 가 실패 기록을 available 로 덮던 구멍(코덱스 검토)."""
    root, source = _release_root(tmp_path)
    _latest(source)

    release_update.write_state(
        "failed", "Update failed: swap died", root=root, latest_version="1.1.0"
    )
    path = release_update.state_path(root)
    value = json.loads(path.read_text("utf-8"))
    value["recovery"] = "rolled_back"  # 워커가 남기는 필드를 흉내낸다
    path.write_text(json.dumps(value), encoding="utf-8")

    status = release_update.get_status(refresh=True, root=root)
    assert status["state"] == "failed"
    assert status["recovery"] == "rolled_back"
    assert status["can_update"] is True  # 재시도는 가능해야 한다
    assert status["latest_version"] == "1.1.0"

    stored = release_update.get_status(refresh=False, root=root)
    assert stored["state"] == "failed"
    assert stored["can_update"] is True


def test_failed_state_blocks_retry_when_manual_recovery_is_required(tmp_path: Path):
    root, source = _release_root(tmp_path)
    _latest(source)
    release_update.write_state(
        "failed", "Update failed: rollback incomplete", root=root, latest_version="1.1.0"
    )
    path = release_update.state_path(root)
    value = json.loads(path.read_text("utf-8"))
    value["recovery"] = "recovery_required"
    path.write_text(json.dumps(value), encoding="utf-8")

    status = release_update.get_status(refresh=True, root=root)
    assert status["state"] == "failed"
    assert status["can_update"] is False


def test_recovery_required_survives_even_when_versions_match(tmp_path: Path):
    """동버전 repair 실패(코덱스 리뷰): current==latest 라도 반쯤 스왑된 트리는
    up_to_date/available 로 둔갑하면 안 된다."""
    root, source = _release_root(tmp_path, version="1.1.0")
    _latest(source)  # latest == current == 1.1.0
    release_update.write_state(
        "failed", "Update failed: rollback incomplete", root=root, latest_version="1.1.0"
    )
    path = release_update.state_path(root)
    value = json.loads(path.read_text("utf-8"))
    value["recovery"] = "recovery_required"
    path.write_text(json.dumps(value), encoding="utf-8")

    for refresh in (True, False):
        status = release_update.get_status(refresh=refresh, root=root)
        assert status["state"] == "failed", refresh
        assert status["recovery"] == "recovery_required"
        assert status["can_update"] is False


def test_start_update_runs_the_worker_for_same_version_recovery(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    """recovery_required 는 동버전+health 통과여도 워커를 실행해야 실제 복구 진입점이 생긴다
    (코덱스 리뷰: up_to_date 조기 반환이 복구 경로를 막던 구멍)."""
    root, source = _release_root(tmp_path, version="1.1.0")
    _latest(source)  # latest == current == 1.1.0
    release_update.write_state(
        "failed", "Update failed: rollback incomplete", root=root, latest_version="1.1.0"
    )
    path = release_update.state_path(root)
    value = json.loads(path.read_text("utf-8"))
    value["recovery"] = "recovery_required"
    path.write_text(json.dumps(value), encoding="utf-8")

    launched: list[Path] = []
    monkeypatch.setattr(
        release_update,
        "_launch_bootstrap",
        lambda script, _env, _log: launched.append(script) or 123,
    )

    status = release_update.start_update(activity_check=lambda: 0, root=root)

    assert launched, "동버전 recovery_required 인데 워커가 실행되지 않았다"
    assert status.get("accepted") is True


def test_failed_state_resolves_once_the_new_version_is_actually_installed(tmp_path: Path):
    root, source = _release_root(tmp_path, version="1.1.0")
    _latest(source)  # latest == current → 이전 실패 기록은 낡은 것
    release_update.write_state(
        "failed",
        "Update failed: restart timed out",
        root=root,
        latest_version="1.1.0",
        current_version="1.0.0",
    )

    status = release_update.get_status(refresh=True, root=root)
    assert status["state"] == "up_to_date"


def _move_retry_harness(tmp_path: Path) -> Path:
    payload = _worker_payload()
    helper = payload[
        payload.index("$script:RetryableMoveCodes =") : payload.index("function Invoke-CheckedProcess")
    ]
    harness = tmp_path / "move_retry.ps1"
    harness.write_text(
        "param([string]$Path, [string]$Destination)\n$ErrorActionPreference = 'Stop'\n"
        + helper
        + "\nMove-PathWithRetry -Path $Path -Destination $Destination -Label 'test'\n",
        encoding="utf-8-sig",
    )
    return harness


@pytest.mark.skipif(os.name != "nt", reason="Windows rename-retry regression")
def test_move_with_retry_survives_a_transient_directory_lock(tmp_path: Path):
    """열린 핸들(백신 스캔 모사)로 rename 이 잠깐 실패해도 재시도로 성공해야 한다."""
    import threading

    source_dir = tmp_path / "swap-src"
    source_dir.mkdir()
    locked_file = source_dir / "locked.bin"
    locked_file.write_bytes(b"x" * 16)
    dest_dir = tmp_path / "swap-dst"
    harness = _move_retry_harness(tmp_path)

    handle = open(locked_file, "rb")  # 열린 핸들 → 부모 폴더 rename 이 ACCESS_DENIED
    release = threading.Timer(2.0, handle.close)
    release.start()
    try:
        completed = subprocess.run(
            [
                "powershell.exe",
                "-NoProfile",
                "-ExecutionPolicy",
                "Bypass",
                "-File",
                str(harness),
                "-Path",
                str(source_dir),
                "-Destination",
                str(dest_dir),
            ],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=60,
            check=False,
        )
    finally:
        release.cancel()
        if not handle.closed:
            handle.close()

    output = completed.stdout + completed.stderr
    assert completed.returncode == 0, output
    assert "move recovered" in output, output
    assert dest_dir.is_dir()
    assert not source_dir.exists()


@pytest.mark.skipif(os.name != "nt", reason="Windows rename-retry regression")
def test_move_with_retry_fails_fast_when_destination_exists(tmp_path: Path):
    source_dir = tmp_path / "swap-src"
    source_dir.mkdir()
    dest_dir = tmp_path / "swap-dst"
    dest_dir.mkdir()  # 목적지 존재 → 재시도 없이 즉시 실패해야 한다
    harness = _move_retry_harness(tmp_path)

    completed = subprocess.run(
        [
            "powershell.exe",
            "-NoProfile",
            "-ExecutionPolicy",
            "Bypass",
            "-File",
            str(harness),
            "-Path",
            str(source_dir),
            "-Destination",
            str(dest_dir),
        ],
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=30,
        check=False,
    )

    output = completed.stdout + completed.stderr
    assert completed.returncode != 0
    assert "destination already exists" in output
    assert "move retry" not in output
    assert source_dir.is_dir()


def _quarantine_harness(tmp_path: Path) -> Path:
    payload = _worker_payload()
    move_helper = payload[
        payload.index("$script:RetryableMoveCodes =") : payload.index("function Invoke-CheckedProcess")
    ]
    quarantine_fn = payload[
        payload.index("function Move-LeftoversToQuarantine") : payload.index("function New-StagedComponents")
    ]
    harness = tmp_path / "quarantine_leftovers.ps1"
    harness.write_text(
        "param([string]$Root)\n$ErrorActionPreference = 'Stop'\n"
        "$TargetDir = $Root\n$SwapToken = 'feedc0de'\n"
        "$JournalPath = Join-Path $TargetDir 'update-journal.json'\n"
        "$script:HadRecoveryAssets = $false\n"
        + move_helper
        + quarantine_fn
        + "\nMove-LeftoversToQuarantine\nWrite-Host ('had=' + $script:HadRecoveryAssets)\n",
        encoding="utf-8-sig",
    )
    return harness


def _run_ps(harness: Path, *args: str) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        ["powershell.exe", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", str(harness), *args],
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=60,
        check=False,
    )


@pytest.mark.skipif(os.name != "nt", reason="Windows leftover-recovery regression")
def test_leftover_backups_are_preserved_in_quarantine_never_deleted(tmp_path: Path):
    """반쯤 스왑된 트리의 .previous 백업과 journal 은 삭제 대신 격리 폴더로 보존돼야 한다."""
    root = tmp_path / "installed"
    (root / "backend").mkdir(parents=True)
    previous = root / "backend" / "app.previous.deadbeef"
    previous.mkdir()
    (previous / "marker.txt").write_text("old-tree", encoding="ascii")
    (root / "update-journal.json").write_text("{}", encoding="utf-8")

    completed = _run_ps(_quarantine_harness(tmp_path), "-Root", str(root))

    output = completed.stdout + completed.stderr
    assert completed.returncode == 0, output
    assert "preserving leftover backup in quarantine" in output
    assert "had=True" in output  # 복구 자산 발견 → 동버전이어도 전체 재설치 강제
    assert not previous.exists()
    quarantine = root / "update-quarantine.feedc0de"
    preserved = quarantine / "backend.app.previous.deadbeef" / "marker.txt"
    assert preserved.read_text(encoding="ascii") == "old-tree"
    assert (quarantine / "update-journal.json").is_file()
    assert not (root / "update-journal.json").exists()


@pytest.mark.skipif(os.name != "nt", reason="Windows leftover-recovery regression")
def test_leftover_staging_copies_are_deleted_and_live_targets_untouched(tmp_path: Path):
    root = tmp_path / "installed"
    (root / "backend" / "app").mkdir(parents=True)
    (root / "backend" / "app" / "marker.txt").write_text("current", encoding="ascii")
    staging = root / "backend" / "app.next.deadbeef"
    staging.mkdir()
    (staging / "marker.txt").write_text("staged", encoding="ascii")

    completed = _run_ps(_quarantine_harness(tmp_path), "-Root", str(root))

    output = completed.stdout + completed.stderr
    assert completed.returncode == 0, output
    assert "removing stale staging copy" in output
    assert "had=False" in output  # 일회용 스테이징 사본만으론 재설치를 강제하지 않는다
    assert not staging.exists()
    assert (root / "backend" / "app" / "marker.txt").read_text(encoding="ascii") == "current"


@pytest.mark.skipif(os.name != "nt", reason="Windows process-timeout helper regression")
def test_checked_process_handles_spaced_paths_and_captures_output(tmp_path: Path):
    """검증 실행 헬퍼 — 공백 경로 실행 파일과 인자 quoting, stdout 캡처 실측(코덱스 요청)."""
    import shutil

    payload = _worker_payload()
    helper = payload[
        payload.index("function Invoke-CheckedProcess") : payload.index("function Restart-MvHubAndWaitReady")
    ]
    spaced_dir = tmp_path / "spaced dir"
    spaced_dir.mkdir()
    shell_copy = spaced_dir / "my shell.exe"
    shutil.copyfile(Path(os.environ.get("ComSpec", r"C:\Windows\System32\cmd.exe")), shell_copy)

    harness = tmp_path / "checked_process.ps1"
    harness.write_text(
        "param([string]$Exe)\n$ErrorActionPreference = 'Stop'\n"
        + helper
        + "\n$Result = Invoke-CheckedProcess -FilePath $Exe -ArgumentList @('/d', '/c', 'echo hello world') -Label 'test' -TimeoutSeconds 30\n"
        + "if ($Result.ExitCode -ne 0) { throw ('exit=' + $Result.ExitCode) }\n"
        + "if ($Result.StdOut.Trim() -ne 'hello world') { throw ('stdout=[' + $Result.StdOut + ']') }\n"
        + "Write-Host 'checked-process-ok'\n",
        encoding="utf-8-sig",
    )

    completed = _run_ps(harness, "-Exe", str(shell_copy))

    output = completed.stdout + completed.stderr
    assert completed.returncode == 0, output
    assert "checked-process-ok" in output


# ── 강제 업데이트 — 막힌 상태를 푸는 수단(Jay 2026-09-28) ──────────────────────────
# 실패 뒤 상태 파일이 'installing' 인 채 남으면 30분 동안 다시 시작할 수 없었다. 그 30분을
# 못 기다려 재설치하는 일이 있어, 강제는 **죽은 진행 상태**를 뚫도록 했다.


def _stale_state(root: Path, state: str, *, age_seconds: float) -> None:
    at = datetime.now(timezone.utc) - timedelta(seconds=age_seconds)
    release_update.state_path(root).parent.mkdir(parents=True, exist_ok=True)
    release_update.state_path(root).write_text(
        json.dumps(
            {
                "state": state,
                "message": "",
                "updated_at": at.isoformat().replace("+00:00", "Z"),
            }
        ),
        encoding="utf-8",
    )


def test_force_starts_over_a_dead_in_progress_state(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    root, source = _release_root(tmp_path)
    _latest(source)
    _stale_state(root, "installing", age_seconds=120)  # 2분 전에 멈춘 업데이트
    monkeypatch.setattr(release_update, "_launch_bootstrap", lambda *_a, **_k: 111)

    # 평소 업데이트는 그대로 막힌다 — 진짜로 돌고 있을 수도 있으니.
    with pytest.raises(release_update.ReleaseUpdateError, match="이미 진행 중"):
        release_update.start_update(activity_check=lambda: 0, root=root)

    result = release_update.start_update(activity_check=lambda: 0, root=root, force=True)
    assert result["accepted"] is True
    assert result["state"] == "starting"


def test_force_still_respects_a_live_worker(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    root, source = _release_root(tmp_path)
    _latest(source)
    _stale_state(root, "downloading", age_seconds=2)  # 방금 갱신 — 워커가 살아 있다
    monkeypatch.setattr(release_update, "_launch_bootstrap", lambda *_a, **_k: 222)

    # 실행기에는 동시 실행 보호가 없다 — 둘이 같은 파일을 건드리면 설치가 깨진다.
    with pytest.raises(release_update.ReleaseUpdateError, match="방금 시작"):
        release_update.start_update(activity_check=lambda: 0, root=root, force=True)


def test_force_reinstalls_even_when_version_already_matches(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    root, source = _release_root(tmp_path, version="1.1.0")
    _latest(source, version="1.1.0")  # 같은 버전 + 건강 검사 통과(fixture)
    launched: dict[str, object] = {}

    def fake_launch(_script: Path, env: dict[str, str], _log: Path) -> int:
        launched.update(env)
        return 333

    monkeypatch.setattr(release_update, "_launch_bootstrap", fake_launch)

    # 평소에는 '이미 최신'으로 끝난다.
    assert release_update.start_update(activity_check=lambda: 0, root=root)["state"] == "up_to_date"

    # 강제는 다시 설치한다 — 버전은 맞는데 설치가 망가진 경우가 바로 강제를 누르는 상황이다.
    forced = release_update.start_update(activity_check=lambda: 0, root=root, force=True)
    assert forced["accepted"] is True
    assert forced["state"] == "starting"
    # ★워커에도 닿아야 한다. 안 닿으면 워커가 '버전 같음'으로 설치를 건너뛰어 강제가 헛돈다
    #  (Codex 2026-09-28 — update_release_worker.bat 의 $NeedsInstall).
    assert launched["MVHUB_UPDATE_FORCE"] == "1"


def test_normal_update_does_not_tell_the_worker_to_force(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    root, source = _release_root(tmp_path)
    _latest(source)
    launched: dict[str, object] = {}
    monkeypatch.setattr(
        release_update, "_launch_bootstrap", lambda _s, env, _l: (launched.update(env), 444)[1]
    )

    release_update.start_update(activity_check=lambda: 0, root=root)
    assert launched["MVHUB_UPDATE_FORCE"] == "0"


def test_lock_probe_tells_a_held_lock_from_a_permission_problem(tmp_path: Path):
    """PermissionError 라고 다 잠금이 아니다 — ACL 거부까지 '워커가 살아 있다'로 보면
    그런 설치에서는 강제가 영영 거절된다(Codex 2026-09-28)."""
    root = tmp_path / "installed"
    root.mkdir()
    assert release_update._updater_lock_held(root) is False  # 잠금 파일 자체가 없다

    (root / ".update.lock").write_bytes(b"")
    assert release_update._updater_lock_held(root) is False  # 있지만 아무도 안 쥐었다

    original = Path.open

    def refuse(self: Path, *args: object, **kwargs: object):
        if self.name == ".update.lock":
            raise PermissionError(13, "Access is denied", str(self), 5)  # ACL 거부
        return original(self, *args, **kwargs)  # type: ignore[arg-type]

    with pytest.MonkeyPatch.context() as mp:
        mp.setattr(Path, "open", refuse)
        assert release_update._updater_lock_held(root) is False  # 잠금이 아니다 → 강제 허용

    def share_violation(self: Path, *args: object, **kwargs: object):
        if self.name == ".update.lock":
            raise PermissionError(13, "being used by another process", str(self), 32)
        return original(self, *args, **kwargs)  # type: ignore[arg-type]

    with pytest.MonkeyPatch.context() as mp:
        mp.setattr(Path, "open", share_violation)
        assert release_update._updater_lock_held(root) is True  # 워커가 쥐고 있다 → 거절


def test_force_is_refused_while_the_worker_holds_the_install_lock(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    """워커가 .update.lock 을 쥐고 있으면 강제도 거절한다 — 상태 나이보다 정확한 신호다."""
    root, source = _release_root(tmp_path)
    _latest(source)
    _stale_state(root, "downloading", age_seconds=600)  # 나이만 보면 '죽은' 것으로 보인다
    monkeypatch.setattr(release_update, "_updater_lock_held", lambda _root: True)
    monkeypatch.setattr(release_update, "_launch_bootstrap", lambda *_a, **_k: 555)

    with pytest.raises(release_update.ReleaseUpdateError, match="방금 시작"):
        release_update.start_update(activity_check=lambda: 0, root=root, force=True)


def _worker_payload() -> str:
    raw = (Path(__file__).resolve().parents[2] / "update_release_worker.bat").read_text(encoding="utf-8")
    return raw.split("### MVHUB_" + "UPDATE_POWERSHELL ###")[-1]


def test_worker_extracts_with_zipfile_and_marks_the_stopped_window():
    """-File 로 도는 워커에선 범위 안 진행 표시 끄기가 Expand-Archive 에 안 닿는다(2105 패키지 63.5초 → ZipFile 5.1초)."""
    payload = _worker_payload()
    assert "[System.IO.Compression.ZipFile]::ExtractToDirectory($ZipPath, $ExtractDir)" in payload
    assert "Expand-Archive -" not in payload
    install = payload[payload.index("function Install-Package"):payload.index("function Invoke-InstallCheckpoint")]
    for marker in ('Write-StepTime "Stopping MV Hub for the file swap"', 'Write-StepTime "MV Hub stopped"',
                   'Write-StepTime "Database checkpoint done"', 'Write-StepTime "Installed files verified"'):
        assert marker in install
    # The stop is recorded before any display line, so recovery always knows the app was stopped.
    assert install.index("$script:ProcessesStopped = $true") < install.index('Write-StepTime "MV Hub stopped"')


@pytest.mark.skipif(os.name != "nt", reason="Windows updater")
def test_a_console_that_cannot_print_never_breaks_the_update_records(tmp_path: Path):
    payload = _worker_payload()
    block = payload[payload.index('$script:RecoveryState = "not_started"'):payload.index("function Move-PathWithRetry")]
    state = tmp_path / "state.json"
    harness = tmp_path / "harness.ps1"
    harness.write_text(
        "$ErrorActionPreference = 'Stop'\n"
        f"$TargetDir = '{tmp_path}'\n$StateFile = '{state}'\n$LatestVersion = ''\n"
        + block
        + "\nfunction Write-Host { throw 'console broke' }\n"
        "Write-StepTime 'MV Hub stopped'\n"
        "Write-UpdateState -State 'installing' -Message 'Installing verified files...' -Percent 80\n"
        "[Console]::Out.WriteLine('SURVIVED')\n",
        encoding="utf-8-sig",
    )
    done = subprocess.run(["powershell.exe", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", str(harness)],
                          capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=60, check=False)
    assert done.returncode == 0 and "SURVIVED" in done.stdout, done.stdout + done.stderr
    assert json.loads(state.read_text(encoding="utf-8-sig"))["state"] == "installing"


@pytest.mark.skipif(os.name != "nt", reason="Windows updater")
@pytest.mark.parametrize("with_state", [True, False])
def test_every_update_state_also_prints_a_clock_line(tmp_path: Path, with_state: bool):
    """update.log 에는 화면 글만 남는다 — 상태 기록마다 시각 줄이 있어야 느린 구간을 찾는다(상태 파일이 없어도)."""
    payload = _worker_payload()
    block = payload[payload.index('$script:RecoveryState = "not_started"'):payload.index("function Move-PathWithRetry")]
    state = tmp_path / "state.json"
    harness = tmp_path / "harness.ps1"
    harness.write_text(
        "$ErrorActionPreference = 'Stop'\n"
        f"$TargetDir = '{tmp_path}'\n$StateFile = '{state if with_state else ''}'\n$LatestVersion = ''\n"
        + block
        + "\nWrite-UpdateState -State 'checking' -Message 'Checking the release server...' -Percent 5\n"
        "Write-UpdateState -State 'failed' -Message 'Update failed: fixture' -Recovery 'rolled_back'\n",
        encoding="utf-8-sig",
    )
    done = subprocess.run(["powershell.exe", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", str(harness)],
                          capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=60, check=False)
    assert done.returncode == 0, done.stderr
    assert re.search(r"^\[\d\d:\d\d:\d\d\] Checking the release server\.\.\.$", done.stdout, re.M), done.stdout
    assert re.search(r"^\[\d\d:\d\d:\d\d\] Update failed: fixture$", done.stdout, re.M), done.stdout
    if with_state:
        assert json.loads(state.read_text(encoding="utf-8-sig"))["message"] == "Update failed: fixture"
    else:
        assert not state.exists()


def test_bell_only_reads_local_version(tmp_path, monkeypatch):
    root, _ = _release_root(tmp_path)
    def forbidden(*args, **kwargs):
        pytest.fail("expensive release check")
    for name in ("fetch_latest", "_installation_health", "_installation_health_cached", "_base_status"):
        monkeypatch.setattr(release_update, name, forbidden)
    for name in ("_activity", "_admin_candidate_version"):
        monkeypatch.setattr(release_update_router, name, forbidden)
    monkeypatch.setattr(release_update_router, "get_bell_status", lambda: release_update.get_bell_status(root))
    request = Request({"type": "http", "method": "GET", "path": "/", "headers": [], "client": ("127.0.0.1", 5000)})
    result = asyncio.run(release_update_router.release_update_status(request, refresh=True, view="bell"))
    assert set(result) == {"current_version", "updated_at"}
    assert result["current_version"] == "1.0.0"


def test_bell_cache_expiry_changes_and_failures(tmp_path, monkeypatch):
    from unittest.mock import Mock
    root, _ = _release_root(tmp_path)
    load = Mock(wraps=release_update._load_state)
    monkeypatch.setattr(release_update, "_load_state", load)
    now = 10
    monkeypatch.setattr(release_update.time, "monotonic", lambda: now)
    bell = lambda: release_update.get_bell_status(root)
    bell()
    now += 299
    bell()
    assert load.call_count == 1
    now += 1
    bell()
    assert load.call_count == 2
    (root / "VERSION.txt").write_text("2.0.0")
    assert bell()["current_version"] == "2.0.0"
    path = release_update.state_path(root)
    path.parent.mkdir(exist_ok=True)
    path.write_text("broken")
    bell()
    bell()
    assert load.call_count == 5
    path.write_text('{"updated_at":"new"}')
    assert bell()["updated_at"] == "new"
