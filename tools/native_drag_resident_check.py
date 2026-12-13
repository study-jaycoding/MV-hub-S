"""Screen-free product helper check: hwnd=0 cancels after IDataObject construction."""
from __future__ import annotations

import argparse
from contextlib import contextmanager
import hashlib
import json
import os
from pathlib import Path
import queue
import subprocess
import sys
import tempfile
import threading
import time

SOURCE = Path(__file__).resolve().parents[1] / "backend/app/services/windows_drag.py"
MIME = "application/x-mvhub-items"


@contextmanager
def worker():
    child = subprocess.Popen([sys.executable, str(SOURCE), "--resident", str(os.getpid())],
                             stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                             text=True, encoding="utf-8", creationflags=subprocess.CREATE_NO_WINDOW)
    messages = queue.Queue()
    reader = threading.Thread(target=lambda: [messages.put(line) for line in child.stdout], daemon=True)
    reader.start()
    try:
        assert json.loads(messages.get(timeout=10)) == {"event": "ready", "initialized": True}
        def exchange(seq, pairs, paths):
            request = {"event": "drag", "id": seq, "paths": paths, "payload": pairs,
                       "started": int(time.time()*1000), "source": [0, 0, 0]}
            started = time.perf_counter_ns()
            child.stdin.write(json.dumps(request, ensure_ascii=False) + "\n")
            child.stdin.flush()
            response = json.loads(messages.get(timeout=5))
            elapsed = (time.perf_counter_ns()-started)/1e6
            assert response == {"event": "result", "id": seq, "dropped": False}, response
            return round(elapsed, 4)
        yield exchange
    finally:
        child.stdin.close()
        try:
            child.wait(timeout=3)
        except subprocess.TimeoutExpired:
            child.kill(); child.wait()
            raise
        reader.join(timeout=3)
        for stream in (child.stdout, child.stderr):
            stream.close()
        assert child.returncode == 0


def summary(samples):
    ordered = sorted(samples)
    return {"n": len(samples), "p95_ms": ordered[(len(samples)*95+99)//100-1],
            "max_ms": max(samples), "samples_ms": samples}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path)
    args = parser.parse_args()
    result = {"helper_sha256": hashlib.sha256(SOURCE.read_bytes()).hexdigest(),
              "python": sys.version.split()[0], "combos": [], "scope": "hwnd=0; no OLE drag or mouse input"}
    temporary_root = SOURCE.parents[3] / ".tmp"
    temporary_root.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(dir=temporary_root, prefix="resident-check-") as folder:
        files = []
        for index in range(100):
            path = Path(folder) / f"sample-{index}.png"
            path.write_bytes(b"not-uploaded")
            files.append(str(path))
        for count, file_count in [(1, 0), (100, 0), (1, 1), (100, 1), (1, 100), (100, 100)]:
            marker = {"v": 1, "hub_id": "gate0hub", "account_id": "", "items": [
                {"kind": "asset", "project": "fixture", "path": f"sample-{i}.png", "type": "image", "name": "fixture"}
                for i in range(count)]}
            pairs = [["application/x-ch-asset", "[]"], [MIME, json.dumps(marker, ensure_ascii=False)]]
            with worker() as exchange:
                samples = [exchange(i+1, pairs, files[:file_count]) for i in range(30)]
            first = []
            for _ in range(5):
                with worker() as exchange:
                    first.append(exchange(1, pairs, files[:file_count]))
            row = {"items": count, "files": file_count, "resident": summary(samples), "restart_first": summary(first)}
            result["combos"].append(row)
    result["passed"] = all(row[key]["p95_ms"] <= 20 for row in result["combos"] for key in ("resident", "restart_first"))
    encoded = json.dumps(result, ensure_ascii=False, indent=2)
    if args.output:
        args.output.write_text(encoded+"\n", encoding="utf-8")
    print(encoded)
    return 0 if result["passed"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
