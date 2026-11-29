"""Live verifier submission headers against a disposable local HTTP receiver."""
import importlib.util
import json
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path


def test_live_submission_sends_protocol_2():
    path = Path(__file__).resolve().parents[2] / "tools" / "verify_comfy_live.py"
    spec = importlib.util.spec_from_file_location("verify_comfy_live_protocol", path)
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    try:
        spec.loader.exec_module(module)
    finally:
        sys.modules.pop(spec.name, None)
    received = []

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self):
            received.append((self.path, self.headers, self.rfile.read(int(self.headers["Content-Length"]))))
            body = json.dumps({"job_id": "fake-job"}).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *_args):
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        assert module._start_run(f"http://127.0.0.1:{server.server_port}", False) == "fake-job"
    finally:
        server.shutdown()
        server.server_close()
        thread.join(3)
    assert len(received) == 1
    url, headers, body = received[0]
    assert url == "/api/comfy/run"
    assert headers["X-MVHub-Comfy-Protocol"] == "2"
    assert headers["Content-Type"].startswith("multipart/form-data;")
    assert b'name="content"' in body and b'name="media"' in body
