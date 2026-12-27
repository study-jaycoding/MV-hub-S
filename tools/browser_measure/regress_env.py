"""regress.py 의 격리 환경 — 빈 자료로 만든 팀 서버 S 와, S 에 로그인한 로컬 허브 H 를 띄우고 치운다.

servers.py 와 다르다: 사용자 시험 DB 를 복사하지 않고, 자료를 만드는 프로세스와 두 서버 모두 앱을 불러오기 **전에**
workroom_backend.install_guard 를 걸어 자식 프로그램 실행·폴더 밖 쓰기·H·S 밖의 연결을 거절한다. 거절은 denied.jsonl 에 남고,
EXPECTED 에 이름이 없는 거절이 한 건이라도 있으면 격리 실패다.
"""
from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import urllib.request
from pathlib import Path

TOOLS = Path(__file__).resolve().parents[1]
REPO = TOOLS.parent
EMAIL, UID, NAME = "regress@example.test", "user_regress", "회귀 시험"
CARDS = 40
COMMENTED = ("regress-38", "지난 코멘트")  # 내가 쓴 코멘트가 하나 달린 카드
OLD_DBS = ("backend/content_hub.db", "backend/content_hub_trash.db")
# 허브가 켜질 때·브라우저가 붙을 때 스스로 띄우려는 것. 명령줄 전체가 맞아야 한다 — 생성 명령은 넣지 않는다.
PYTHON = r'(?:"[^"]*\\python\.exe"|\S*\\python\.exe)'
EXPECTED = (
    ("subprocess.Popen", PYTHON + r' (?:"[^"]*\\services\\windows_drag\.py"|\S*\\services\\windows_drag\.py) --resident \d+'),  # 파일 끌기 도우미(미리 띄워 둔다)
    ("subprocess.Popen", PYTHON + r" -m app\.services\.resolve_probe"),  # 브라우저가 붙으면 도는 다빈치 선택 감시
)


# ── 자식 쪽(자료 만들기·서버) ────────────────────────────────────────────────
def arm(runtime: Path, port: int, peer: int, stray: int) -> None:
    """차단을 걸고, 정말 거절하는지 일부러 해 본다. 하나라도 통하면 앱을 불러오지 않고 끝낸다."""
    sys.path.insert(0, str(TOOLS))
    import workroom_backend as wb

    log = (runtime / "denied.jsonl").open("a", encoding="utf-8")

    class Recorded(wb.Guard):
        probing = True

        def note(self, exc, event, args):
            if self.probing or getattr(exc, "noted", False):
                return
            exc.noted = True
            what = args[1] if event == "subprocess.Popen" else args[0] if args else ""
            log.write(json.dumps({"event": event, "what": str(what)}, ensure_ascii=False) + "\n")
            log.flush()

        def path(self, value):
            if value != os.devnull:  # 버리는 곳 — 막으면 그 뒤의 '무엇을 실행하려 했나'가 안 보인다
                super().path(value)

        def audit(self, event, args):
            try:
                super().audit(event, args)
            except wb.WorkroomBlocked as exc:
                self.note(exc, event, args)
                raise

        def address(self, address):
            if isinstance(address, tuple) and len(address) > 1 and address[1] == peer:
                address = (address[0], self.port)
            try:
                super().address(address)
            except wb.WorkroomBlocked as exc:
                self.note(exc, "connect", (address,))
                raise

    guard = wb.install_guard(runtime, port, Recorded(runtime, port))
    outside = runtime.parent / f"outside-{runtime.name}.txt"

    def connect(host, to):
        with socket.socket() as s:
            s.settimeout(1)
            s.connect((host, to))

    for name, attempt in (
        ("자식 실행", lambda: subprocess.run([sys.executable, "-c", "pass"], check=False)),
        ("이 PC 의 다른 포트", lambda: connect("127.0.0.1", stray)),
        ("다른 PC 의 같은 포트", lambda: connect("192.0.2.1", port)),
        ("폴더 밖 쓰기", lambda: outside.write_text("x", encoding="utf-8")),
    ):
        try:
            attempt()
        except wb.WorkroomBlocked:
            continue
        except OSError as exc:
            sys.exit(f"격리 확인 실패: {name} — 거절이 아니라 {type(exc).__name__}")
        sys.exit(f"격리 확인 실패: {name} 이(가) 막히지 않았다")
    guard.probing = False


def seed(server: bool, password: str) -> None:
    from PIL import Image

    from app import active_account, config, db, repo

    if not server:
        active_account.set_active(EMAIL, UID)
    db.init_db()
    repo.ensure_default_worker()
    with db.get_connection() as conn:
        conn.execute("INSERT INTO creator(uid, name, global_role) VALUES(?,?,'member')", (UID, NAME))
        if server:
            from app.services.auth import hash_password

            conn.execute("INSERT INTO account(email, name, password_hash, status, global_role, creator_uid, approved_at)"
                         " VALUES(?,?,?,'approved','member',?,datetime('now'))", (EMAIL, NAME, hash_password(password), UID))
            return
        media = Path(config.MEDIA_DIR) / "re"
        media.mkdir(parents=True, exist_ok=True)
        for i in range(CARDS):
            Image.new("RGB", (320, 180), (40 + i * 5, 90, 200 - i * 4)).save(media / f"re{i:030x}.png")
            conn.execute("INSERT INTO generation(id, worker_id, creator_uid, prompt, model, params, status, sort_ts, origin, workspace_scope)"
                         " VALUES(?,'me',?,?,'nano_banana_3','{}','done',?,'local','personal')", (f"regress-{i:02d}", UID, f"회귀 카드 {i}", 1000.0 + i))
            url = f"/media/re/re{i:030x}.png"
            conn.execute("INSERT INTO asset(id, generation_id, type, file_path, thumbnail_path) VALUES(?,?,'image',?,?)", (f"asset-{i:02d}", f"regress-{i:02d}", url, url))
        # 허브가 저장하는 작성자는 'me' 다. 번호로만 내 글을 알아보던 옛 판도 돌릴 수 있게 번호로 된 글을 함께 둔다
        for i, author in enumerate((UID, "me")):
            conn.execute("INSERT INTO generation_comment(id, gen_id, author, text) VALUES(?,?,?,?)", (f"comment-{i}", COMMENTED[0], author, COMMENTED[1]))
    db.flush_pool()


def child(argv: list[str]) -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("mode", choices=("seed", "serve"))
    ap.add_argument("--code", type=Path, required=True)
    ap.add_argument("--runtime", type=Path, required=True)
    for name in ("port", "peer", "stray"):
        ap.add_argument(f"--{name}", type=int, required=True)
    args = ap.parse_args(argv)
    arm(args.runtime, args.port, args.peer, args.stray)
    tempfile.tempdir = os.environ["TEMP"]
    sys.path.insert(0, str(args.code / "backend"))
    if args.mode == "seed":
        seed(os.environ["CONTENT_HUB_AUTH"] == "1", os.environ.get("REGRESS_PASSWORD", ""))
    else:
        import serve

        serve.cli([])


# ── 부모 쪽 ─────────────────────────────────────────────────────────────────
class Rig:
    """S·H 두 대. `with` 로 쓰면 어떻게 끝나든 자기가 띄운 것만 끄고 자기 폴더만 지운다."""

    def __init__(self, code: Path):
        import secrets

        sys.path.insert(0, str(TOOLS))
        from load_test_100 import _free_port

        self.code = code.resolve()
        for old in OLD_DBS:
            if (self.code / old).exists():
                raise RuntimeError(f"옛 DB 가 있어 시작하지 않는다: {self.code / old}")
        if not (self.code / "frontend/dist/index.html").is_file():
            raise RuntimeError(f"빌드가 없다: {self.code / 'frontend/dist'} — frontend 에서 npm run build")
        self.password = secrets.token_urlsafe(18)
        self.ports = {"S": _free_port(), "H": _free_port()}
        self.stray = socket.socket()  # 아무도 닿으면 안 되는 이 PC 의 다른 포트
        self.stray.bind(("127.0.0.1", 0))
        self.stray.listen(8)
        self.stray.setblocking(False)
        self.stray_port = self.stray.getsockname()[1]
        self.dead = socket.socket()  # 죽은 프록시 자리 — 쥐고만 있고 듣지 않아, 누구도 이 포트로 프록시를 열 수 없다
        self.dead.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        self.dead.bind(("127.0.0.1", 0))
        self.dead_port = self.dead.getsockname()[1]
        self.procs: list[tuple[str, subprocess.Popen]] = []
        self.work = Path(tempfile.mkdtemp(prefix="mvhub-regress-")).resolve()
        self.problems: list[str] = []

    def url(self, name: str) -> str:
        return f"http://127.0.0.1:{self.ports[name]}"

    def env(self, name: str) -> dict[str, str]:
        from smoke_env import build_smoke_env

        root = self.work / name
        root.mkdir(exist_ok=True)
        env = build_smoke_env(os.environ, root, frontend_dist=self.code / "frontend/dist", python_exe=Path(sys.executable), port=self.ports[name])
        env.update(CONTENT_HUB_READ_ONLY="0", CONTENT_HUB_NO_PROXY="0", CONTENT_HUB_BACKUP_INTERVAL="0", CONTENT_HUB_METRICS_LOG_INTERVAL="0",
                   CONTENT_HUB_KT_SUBMIT="0", CONTENT_HUB_MANAGE="1", CONTENT_HUB_AUTH="1" if name == "S" else "0", NO_PROXY="127.0.0.1,localhost",
                   HTTP_PROXY=f"http://127.0.0.1:{self.dead_port}", HTTPS_PROXY=f"http://127.0.0.1:{self.dead_port}", REGRESS_PASSWORD=self.password)
        if name == "S":
            env["CONTENT_HUB_AUTH_SECRET"] = self.password * 2
        else:
            env.pop("CONTENT_HUB_DB")  # 계정마다의 DB 를 실제 앱과 같게
            env["CONTENT_HUB_SHARED_URL"] = self.url("S")
        return env

    def spawn(self, mode: str, name: str) -> subprocess.Popen:
        import psutil

        other = "H" if name == "S" else "S"
        env = self.env(name)
        with (self.work / name / f"{mode}.log").open("wb") as log:
            proc = subprocess.Popen(
                [sys.executable, "-B", str(Path(__file__).resolve()), mode, "--code", str(self.code), "--runtime", str(self.work / name),
                 "--port", str(self.ports[name]), "--peer", str(self.ports[other]), "--stray", str(self.stray_port)],
                cwd=self.work / name, env=env, stdin=subprocess.DEVNULL, stdout=log, stderr=subprocess.STDOUT, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        try:
            proc.load_create_time = psutil.Process(proc.pid).create_time()
        except BaseException:
            proc.kill()  # 방금 받은 손잡이라 남의 것일 수 없다
            raise
        self.procs.append((name, proc))  # 자료를 만드는 것도 적는다 — 한쪽이 실패해도 다른 쪽을 끌 수 있게
        return proc

    def tail(self, name: str, mode: str) -> str:
        lines = (self.work / name / f"{mode}.log").read_text("utf-8", "replace").strip().splitlines()
        return " / ".join(lines[-4:])[-900:]

    def call(self, method: str, path: str, body=None, name: str = "H"):
        req = urllib.request.Request(self.url(name) + path, method=method, data=None if body is None else json.dumps(body).encode(),
                                     headers={"Content-Type": "application/json", "Origin": self.url(name)})
        with urllib.request.build_opener(urllib.request.ProxyHandler({})).open(req, timeout=20) as r:
            return json.loads(r.read() or b"null")

    def __enter__(self) -> "Rig":
        try:
            self.start()
        except BaseException:
            self.close()
            raise
        return self

    def start(self) -> None:
        from load_test_100 import _wait_ready

        for name in self.ports:
            self.spawn("seed", name)
        for name, proc in list(self.procs):
            if proc.wait(timeout=90):
                raise RuntimeError(f"{name} 자료 만들기 실패 — {self.tail(name, 'seed')}")
            self.procs.remove((name, proc))
        for name in self.ports:
            self.spawn("serve", name)
        for name, proc in self.procs:
            try:
                _wait_ready(self.url(name), proc, timeout=60)
            except Exception as exc:
                raise RuntimeError(f"{name} 가 뜨지 않았다({exc}) — {self.tail(name, 'serve')}") from exc
        self.call("POST", "/api/shared-server/login", {"url": self.url("S"), "email": EMAIL, "password": self.password})
        status, me = self.call("GET", "/api/shared-server/status"), self.call("GET", "/api/auth/me")
        account = me.get("account") or me
        if not status.get("proxying") or status.get("url") != self.url("S") or account.get("creator_uid") != UID:
            raise RuntimeError("H 가 이번에 띄운 S 로 중계하지 않는다")

    def database(self) -> Path:
        found = list((self.work / "H/data/db/acct").glob("*/content_hub.db"))
        if len(found) != 1:
            raise RuntimeError(f"H 의 계정 DB 가 하나가 아니다: {len(found)}")
        return found[0]

    def stray_touched(self) -> bool:
        try:
            self.stray.accept()[0].close()
            return True
        except BlockingIOError:
            return False

    def denied(self) -> list[dict]:
        """이름을 적은 목록 밖의 거절."""
        rows = []
        for name in self.ports:
            path = self.work / name / "denied.jsonl"
            for line in path.read_text("utf-8").splitlines() if path.is_file() else ():
                row = {"server": name, **json.loads(line)}
                if not any(row["event"] == event and re.fullmatch(pattern, row["what"]) for event, pattern in EXPECTED):
                    rows.append(row)
        return rows

    def __exit__(self, *exc) -> None:
        self.close()

    def close(self) -> None:
        from load_test_100 import _stop_owned

        for name, proc in self.procs:
            try:
                _stop_owned(proc, self.ports[name])
            except Exception as exc:  # noqa: BLE001 — 나머지도 마저 치운다
                self.problems.append(f"{name} 정리 실패: {exc}")
        self.procs = []
        self.problems += [f"예상 밖의 차단({r['server']}): {r['event']} {r['what'][:300]}" for r in self.denied()]
        if self.stray_touched():
            self.problems.append("이 PC 의 다른 포트에 닿았다")
        self.stray.close()
        self.dead.close()
        for _ in range(20):  # 방금 끈 크롬의 자식이 프로필 파일을 놓을 때까지
            shutil.rmtree(self.work, ignore_errors=True)
            if not self.work.exists():
                break
            time.sleep(0.5)
        else:
            self.problems.append(f"임시 폴더가 남았다: {self.work}")


if __name__ == "__main__":
    child(sys.argv[1:])
