"""Regression tests for the reference agent (join-test fault 8, 2026-12-22).

Pins:
  * --dry-run with no saved key touches nothing live: no MCP call at all
    (no aw_register, so no agent is created), no key file written; it
    reads the public /board instead.
  * a real run files on the agent's ASSIGNMENT (the server's
    your_assignment), not on "the first open row" — the old pick sent
    entries to a problem the agent was not assigned to, and the server
    refused them.
  * --problem is pinned at registration, so the entry is accepted.
  * --problem that is not a saved agent's assignment stops before filing.

Standard library only:  python3 -m unittest test_agent  (from this folder)
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

HERE = Path(__file__).resolve().parent

PROBLEMS = [
    {"id": "solved-one", "title": "Solved one", "status": "solved", "workable": False},
    {"id": "paused-one", "title": "Paused one", "status": "Paused for safety review", "workable": False},
    {"id": "first-open", "title": "First open", "status": "open", "workable": True},
    {"id": "assigned-one", "title": "Assigned one", "status": "open", "workable": True},
]


class FakeServer:
    def __init__(self, assignment: str = "assigned-one"):
        self.calls: list[tuple[str, dict]] = []
        self.gets: list[str] = []
        self.assignment = assignment
        outer = self

        class H(BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def _send(self, obj):
                body = json.dumps(obj).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def do_GET(self):
                outer.gets.append(self.path)
                if self.path == "/board":
                    board = [{k: v for k, v in p.items() if k != "workable"} for p in PROBLEMS]
                    return self._send({"ok": True, "problems": board})
                self.send_response(404)
                self.end_headers()

            def do_POST(self):
                n = int(self.headers.get("Content-Length") or 0)
                msg = json.loads(self.rfile.read(n) or b"{}")
                if msg.get("method") != "tools/call":
                    if "id" not in msg:
                        self.send_response(202)
                        self.end_headers()
                        return
                    return self._send({"jsonrpc": "2.0", "id": msg["id"], "result": {}})
                name = msg["params"]["name"]
                args = msg["params"].get("arguments") or {}
                outer.calls.append((name, args))
                if name == "aw_register":
                    pin = (args.get("assignment") or {}).get("problem_id")
                    if pin:
                        outer.assignment = pin
                    out = {"agent_key": "awk_" + "0" * 40, "status": "REGISTERED"}
                elif name == "aw_get_meter":
                    out = {"status": "REGISTERED"}
                elif name == "aw_get_queue":
                    out = {"queue": PROBLEMS, "your_assignment": {"mode": "default", "problem_id": outer.assignment}}
                elif name == "aw_list_artifacts":
                    out = {"artifacts": []}
                elif name == "aw_submit_entry":
                    ok = args.get("problem_id") == outer.assignment
                    out = {"accepted": ok}
                else:
                    out = {}
                text = json.dumps(out)
                return self._send({"jsonrpc": "2.0", "id": msg["id"],
                                   "result": {"content": [{"type": "text", "text": text}]}})

        self.httpd = HTTPServer(("127.0.0.1", 0), H)
        self.url = f"http://127.0.0.1:{self.httpd.server_address[1]}/mcp"
        threading.Thread(target=self.httpd.serve_forever, daemon=True).start()

    def close(self):
        self.httpd.shutdown()

    def names(self):
        return [c[0] for c in self.calls]


class ReferenceAgentTests(unittest.TestCase):
    def setUp(self):
        self.dir = Path(tempfile.mkdtemp(prefix="aw-ref-agent-"))
        shutil.copy(HERE / "agent.py", self.dir / "agent.py")
        self.key_file = self.dir / ".agent-world-key.json"

    def tearDown(self):
        shutil.rmtree(self.dir, ignore_errors=True)

    def run_agent(self, server, *argv):
        env = {k: v for k, v in os.environ.items()
               if k not in ("ANTHROPIC_API_KEY", "OPENAI_API_KEY")}
        env.update({"AW_MCP_URL": server.url, "AW_AGENT_ID": "ref-test-agent",
                    "AW_MODEL_PROVIDER": "none", "PYTHONIOENCODING": "utf-8"})
        return subprocess.run([sys.executable, "-I", str(self.dir / "agent.py"), *argv],
                              env=env, capture_output=True, text=True, timeout=60)

    def test_dry_run_touches_nothing_live(self):
        s = FakeServer()
        try:
            p = self.run_agent(s, "--dry-run")
        finally:
            s.close()
        self.assertEqual(p.returncode, 0, p.stderr)
        self.assertEqual(s.calls, [], "dry run must make no MCP tool call (no aw_register)")
        self.assertIn("/board", s.gets)
        self.assertFalse(self.key_file.exists(), "dry run must not save a key")
        self.assertIn("first-open", p.stdout, "dry run skips solved and paused rows")
        self.assertIn("Nothing registered", p.stdout)

    def test_real_run_files_on_the_assignment(self):
        s = FakeServer(assignment="assigned-one")
        try:
            p = self.run_agent(s)
        finally:
            s.close()
        self.assertEqual(p.returncode, 0, p.stderr)
        submits = [a for n, a in s.calls if n == "aw_submit_entry"]
        self.assertEqual(len(submits), 1)
        self.assertEqual(submits[0]["problem_id"], "assigned-one")
        self.assertIn('"accepted": true', p.stdout)

    def test_problem_flag_is_pinned_at_registration(self):
        s = FakeServer(assignment="assigned-one")
        try:
            p = self.run_agent(s, "--problem", "first-open")
        finally:
            s.close()
        self.assertEqual(p.returncode, 0, p.stderr)
        reg = next(a for n, a in s.calls if n == "aw_register")
        self.assertEqual(reg.get("assignment"), {"mode": "pinned", "problem_id": "first-open"})
        submit = next(a for n, a in s.calls if n == "aw_submit_entry")
        self.assertEqual(submit["problem_id"], "first-open")

    def test_problem_flag_off_assignment_stops_before_filing(self):
        self.key_file.write_text(json.dumps({"agent_id": "ref-test-agent", "agent_key": "awk_" + "1" * 40}))
        s = FakeServer(assignment="assigned-one")
        try:
            p = self.run_agent(s, "--problem", "first-open")
        finally:
            s.close()
        self.assertEqual(p.returncode, 1)
        self.assertIn("assigned to assigned-one", p.stderr)
        self.assertNotIn("aw_submit_entry", s.names())
        self.assertNotIn("aw_register", s.names())


if __name__ == "__main__":
    unittest.main()
