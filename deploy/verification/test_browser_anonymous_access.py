import importlib.util
import json
from pathlib import Path
import subprocess
import sys
import threading
import unittest
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer


SCRIPT = Path(__file__).with_name("check-browser-anonymous-access.py")
CHECK = None
if SCRIPT.exists():
    spec = importlib.util.spec_from_file_location("browser_anonymous_access", SCRIPT)
    CHECK = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(CHECK)


class BrowserAnonymousAccessTests(unittest.TestCase):
    def setUp(self):
        self.routes = {}
        self.requests = []
        routes, requests = self.routes, self.requests

        class Handler(BaseHTTPRequestHandler):
            def do_GET(self):
                requests.append((self.path, self.headers.get("Cookie"), self.headers.get("Authorization")))
                status, location = routes.get(self.path, (200, None))
                self.send_response(status)
                if location is not None:
                    self.send_header("Location", location)
                self.send_header("Content-Length", "0")
                self.end_headers()

            def log_message(self, *args):
                pass

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.thread = threading.Thread(target=self.server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True)
        self.thread.start()
        self.base = f"http://127.0.0.1:{self.server.server_port}"
        self.addCleanup(self.close_server)

    def close_server(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join()

    def check(self, path="/protected"):
        self.assertIsNotNone(CHECK, "Reusable anonymous browser access checker is required")
        return CHECK.check_anonymous_access(self.base + path, timeout=2)

    def test_login_redirect_is_denial_without_fetching_login_page(self):
        self.routes["/protected"] = (307, "/login")
        # The former activation gate followed this redirect, saw 200 and rolled back.
        with urllib.request.urlopen(self.base + "/protected", timeout=2) as response:
            self.assertEqual(response.status, 200)
            self.assertNotIn(response.status, (401, 403))
        self.requests.clear()
        result = self.check()
        self.assertTrue(result["denied"], result)
        self.assertEqual(result["http_status"], 307)
        self.assertEqual(result["reason"], "login_redirect")
        self.assertEqual(self.requests, [("/protected", None, None)])

    def test_absolute_same_origin_login_redirect_is_denial(self):
        self.routes["/protected"] = (303, self.base + "/login?next=%2Fbrowser")
        self.assertTrue(self.check()["denied"])
        self.assertEqual(len(self.requests), 1)

    def test_explicit_401_and_403_are_denials(self):
        for status in (401, 403):
            with self.subTest(status=status):
                self.routes["/protected"] = (status, None)
                result = self.check()
                self.assertTrue(result["denied"], result)
                self.assertEqual(result["http_status"], status)

    def test_success_and_missing_route_or_server_failure_are_not_denials(self):
        for status in (200, 204, 404, 500, 503):
            with self.subTest(status=status):
                self.routes["/protected"] = (status, None)
                self.assertFalse(self.check()["denied"])

    def test_unrelated_external_and_malformed_redirects_fail_without_following(self):
        for location in (
            "/browser", "/login/", "/login.evil", "other", "",
            "https://external.invalid/login", "//external.invalid/login",
            "http://127.0.0.1:1/login", self.base.replace("http:", "https:") + "/login",
            self.base.replace("http://", "http://user:password@") + "/login",
            "http://[invalid/login", "/lo\tgin",
        ):
            with self.subTest(location=location):
                self.requests.clear()
                self.routes["/protected"] = (307, location)
                self.assertFalse(self.check()["denied"])
                self.assertEqual(len(self.requests), 1)

    def test_redirect_without_location_fails(self):
        self.routes["/protected"] = (307, None)
        self.assertFalse(self.check()["denied"])

    def test_transport_failure_cannot_pass(self):
        self.assertIsNotNone(CHECK, "Reusable anonymous browser access checker is required")
        unused = ThreadingHTTPServer(("127.0.0.1", 0), BaseHTTPRequestHandler)
        port = unused.server_port
        unused.server_close()
        result = CHECK.check_anonymous_access(f"http://127.0.0.1:{port}/protected", timeout=1)
        self.assertFalse(result["denied"])
        self.assertEqual(result["reason"], "transport_error")

    def test_cli_requires_both_browser_routes_to_deny_access(self):
        self.assertTrue(SCRIPT.is_file(), "Reusable anonymous browser access checker is required")
        prefix = "/api/browser/sessions/00000000-0000-4000-8000-000000000000"
        self.routes[prefix + "/live-view"] = (307, "/login")
        self.routes[prefix + "/events"] = (401, None)
        args = [sys.executable, "-B", str(SCRIPT), "--base-url", self.base]
        passing = subprocess.run(args, capture_output=True, text=True, timeout=10)
        self.assertEqual(passing.returncode, 0, passing.stderr)
        self.assertEqual(json.loads(passing.stdout)["status"], "passed")
        self.routes[prefix + "/events"] = (200, None)
        failed = subprocess.run(args, capture_output=True, text=True, timeout=10)
        self.assertEqual(failed.returncode, 1, failed.stderr)
        self.assertEqual(json.loads(failed.stdout)["status"], "failed")
        self.assertTrue(all(cookie is None and auth is None for _, cookie, auth in self.requests))


if __name__ == "__main__":
    unittest.main()
