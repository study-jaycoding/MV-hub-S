"""화면 회귀 도구(tools/browser_measure/regress.py)의 안전 장치와 판정 — 브라우저·서버는 띄우지 않는다."""
import importlib.util
import json
import re
import subprocess
import sys
from pathlib import Path

import pytest

TOOL = Path(__file__).resolve().parents[2] / "tools" / "browser_measure"


@pytest.fixture
def tools(monkeypatch):
    monkeypatch.setattr(sys, "path", [str(TOOL), *sys.path])  # regress 가 앞에 붙이는 경로도 함께 되돌아간다
    for name in ("cdp", "walk", "regress_env", "regress"):
        monkeypatch.delitem(sys.modules, name, raising=False)
    loaded = {}
    for name in ("cdp", "walk", "regress_env", "regress"):
        spec = importlib.util.spec_from_file_location(name, TOOL / f"{name}.py")
        module = loaded[name] = importlib.util.module_from_spec(spec)
        monkeypatch.setitem(sys.modules, name, module)
        spec.loader.exec_module(module)
    return loaded


def row(name, verdict):
    return name, verdict, "", 0.0


def test_only_a_complete_clean_run_passes(tools):
    code = tools["regress"].exit_code
    names = ["a", "b"]
    assert code(names, [row("a", "통과"), row("b", "통과")], []) == 0
    assert code(names, [row("a", "통과"), row("b", "결함")], []) == 1
    # 낡음은 결함과 함께 있어도 '재현됨'(1)이 아니다
    assert code(names, [row("a", "낡음"), row("b", "결함")], []) == 2
    assert code(names, [row("a", "통과")], []) == 2  # 빠진 실행
    assert code(names, [row("a", "통과"), row("a", "통과")], []) == 2  # 두 번 센 실행
    assert code(names, [row("a", "통과"), row("b", "통과")], ["예상 밖의 차단"]) == 2
    assert code([], [], []) == 2


def test_unknown_scenario_is_refused(tools):
    with pytest.raises(SystemExit) as stopped:
        tools["regress"].main(["--only", "없는 이름"])
    assert stopped.value.code == 2


def test_setup_failure_is_not_a_pass(tools, tmp_path, capsys):
    assert tools["regress"].main(["--code", str(tmp_path)]) == 2  # 빌드가 없는 폴더
    assert "격리·정리 실패" in capsys.readouterr().out
    (tmp_path / "backend").mkdir()
    (tmp_path / "backend/content_hub.db").write_bytes(b"user data")
    with pytest.raises(RuntimeError, match="옛 DB"):
        tools["regress_env"].Rig(tmp_path)
    assert (tmp_path / "backend/content_hub.db").read_bytes() == b"user data"


def test_a_failed_seed_leaves_no_other_seed_running(tools, tmp_path, monkeypatch):
    env = tools["regress_env"]
    (tmp_path / "frontend/dist").mkdir(parents=True)
    (tmp_path / "frontend/dist/index.html").write_text("x", encoding="utf-8")
    started, real = [], subprocess.Popen

    def fake(args, **kw):  # S 는 바로 실패하고 H 는 오래 걸린다
        code = "raise SystemExit(3)" if len(started) == 0 else "import time; time.sleep(60)"
        started.append(real([sys.executable, "-c", f"import time; time.sleep(.5); {code}"], **kw))
        return started[-1]

    rig = env.Rig(tmp_path)
    monkeypatch.setattr(env.subprocess, "Popen", fake)
    with pytest.raises(RuntimeError, match="S 자료 만들기 실패"):
        rig.__enter__()
    monkeypatch.undo()
    assert len(started) == 2 and all(p.poll() is not None for p in started)
    assert not rig.work.exists()


def test_expected_refusals_never_cover_a_generation(tools):
    def expected(command):
        return any(event == "subprocess.Popen" and re.fullmatch(pattern, command) for event, pattern in tools["regress_env"].EXPECTED)

    drag = r"D:\hub\backend\app\services\windows_drag.py --resident 123"
    for command in (r"C:\tools\higgsfield.exe generate create nano_banana_3 --prompt x", r"C:\Python\python.exe D:\hub\agent_push.py",
                    r"C:\Python\python.exe -m app.services.resolve_probe --write", "cmd /c start chrome",
                    rf"C:\tools\higgsfield.exe generate {drag}", rf"C:\Python\python.exe D:\hub\agent_push.py {drag}"):
        assert not expected(command), command
    assert expected(rf"C:\Python\python.exe {drag}")
    assert expected(r'"C:\My Python\python.exe" "D:\my hub\backend\app\services\windows_drag.py" --resident 7')
    assert expected(r"C:\Python\python.exe -m app.services.resolve_probe")


def test_browser_opens_only_this_runs_servers(tools):
    class FakeRig:
        ports, dead_port = {"S": 41001, "H": 41002}, 41004

    class FakePage:
        _req = {str(i): {"method": "GET", "url": url} for i, url in enumerate((
            "http://127.0.0.1:41002/api/x", "ws://127.0.0.1:41002/ws", "data:image/png;base64,x", "blob:http://127.0.0.1:41002/1",
            "http://127.0.0.1:8010/api/x", "wss://example.com/ws"))}

    assert tools["regress"].browser_args(FakeRig) == ("--proxy-server=127.0.0.1:41004", "--proxy-bypass-list=<-loopback>;127.0.0.1:41001;127.0.0.1:41002")
    assert tools["regress"].strays(FakePage, FakeRig) == ["GET http://127.0.0.1:8010/api/x", "GET wss://example.com/ws"]


def test_child_refuses_programs_foreign_ports_and_outside_writes(tmp_path):
    runtime = tmp_path / "H"
    runtime.mkdir()
    outside = tmp_path / "victim.txt"
    script = f"""
import pathlib, socket, subprocess, sys
sys.path.insert(0, {str(TOOL)!r})
import regress_env as e
e.arm(pathlib.Path({str(runtime)!r}), 41001, 41002, 41003)
def refused(run):
    try: run()
    except PermissionError: return True
    except OSError: return False
def connect(host, port):
    with socket.socket() as s: s.settimeout(.2); s.connect((host, port))
assert refused(lambda: subprocess.run(["higgsfield", "generate"]))
assert refused(lambda: connect("127.0.0.1", 8010))
assert refused(lambda: connect("192.0.2.1", 41002))
assert refused(lambda: open({str(outside)!r}, "w"))
assert not refused(lambda: connect("127.0.0.1", 41002)), "함께 띄운 서버는 열려 있어야 한다"
open({str(runtime / 'ok.txt')!r}, "w").close()
print("ARMED")
"""
    done = subprocess.run([sys.executable, "-X", "utf8", "-c", script], capture_output=True, text=True, encoding="utf-8", timeout=60)
    assert "ARMED" in done.stdout, done.stderr
    assert not outside.exists() and not list(tmp_path.glob("outside-*"))
    rows = [json.loads(line) for line in (runtime / "denied.jsonl").read_text("utf-8").splitlines()]
    # 시작할 때 일부러 해 본 네 가지는 적지 않고, 그 뒤의 네 가지만 한 번씩 적는다
    assert len(rows) == 4 and any("higgsfield generate" in r["what"] for r in rows)
