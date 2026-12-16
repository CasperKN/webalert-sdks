"""A Webalert to send to, in this process: it keeps what it was sent and answers what a test tells it to."""
import gzip
import json
import os
import subprocess
import sys
import textwrap
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest

SRC = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "src")
sys.path.insert(0, SRC)

import webalert  # noqa: E402
from webalert import _client  # noqa: E402


class Webalert:
    def __init__(self):
        self.requests, self.answers, self.delay = [], [], 0
        outer = self

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self):
                body = self.rfile.read(int(self.headers["Content-Length"]))
                events = json.loads(gzip.decompress(body))["events"]
                status, headers = outer.answers.pop(0) if outer.answers else (202, {})
                outer.requests.append((status, events, dict(self.headers), self.path))
                time.sleep(outer.delay)
                data = json.dumps({"error": "said why"} if status != 202 else {"ids": []}).encode()
                self.send_response(status)
                for k, v in dict(headers, **{"Content-Length": str(len(data))}).items():
                    self.send_header(k, v)
                self.end_headers()
                try:
                    self.wfile.write(data)
                except OSError:
                    pass

            def log_message(self, *args):
                pass

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.server.daemon_threads = True
        self.address = "http://wep_key@127.0.0.1:{}/app1".format(self.server.server_address[1])
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    @property
    def events(self):
        """What was taken."""
        return [e for status, events, _, _ in self.requests if status == 202 for e in events]

    def wait(self, n=1, seconds=8):
        until = time.time() + seconds
        while len(self.events) < n and time.time() < until:
            time.sleep(0.02)
        assert len(self.events) >= n, "{} of {} events came".format(len(self.events), n)
        return self.events


@pytest.fixture
def server():
    s = Webalert()
    yield s
    s.server.shutdown()
    s.server.server_close()


@pytest.fixture
def sdk(server):
    """webalert, sending to `server`, as in an app that just started."""
    def start(**options):
        _client._process.__init__()
        webalert.init(server.address, **options)
        return webalert
    start()
    webalert.start = start
    yield webalert
    webalert.init("")


@pytest.fixture
def run(server, tmp_path):
    """Run a program of its own that has called init(). Returns the finished process."""
    def go(code, init=True, env=None, timeout=40):
        path = tmp_path / "app.py"
        head = "import webalert\nwebalert.init({!r})\n".format(server.address) if init else ""
        path.write_text(head + textwrap.dedent(code))
        return subprocess.run([sys.executable, str(path)], stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=timeout,
                              cwd=str(tmp_path), universal_newlines=True,
                              env=dict(os.environ, PYTHONPATH=SRC + os.pathsep + str(tmp_path), **(env or {})))
    return go
