#!/usr/bin/env python3
"""Test the installed Caddy logger using synthetic tickets on isolated loopback.

No real browser sessions, grants, credentials, or live configuration are used.
"""
import argparse
import json
from pathlib import Path
import socket
import subprocess
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request

POLICY = Path(__file__).resolve().parents[1] / "caddy" / "hermes-liveview-log-fields.caddy"
VIEW_ORIGIN = "https://browser.203-0-113-10.sslip.io"


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, request, fp, code, message, headers, target):
        return None


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--caddy", default="caddy")
    parser.add_argument("--baseline", action="store_true")
    parser.add_argument("--output-dir", type=Path)
    args = parser.parse_args()
    output = args.output_dir or Path(tempfile.mkdtemp(prefix="hermes-view-log-test-"))
    output.mkdir(mode=0o700, parents=True, exist_ok=True)
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    fields = "request>uri query {\n delete hubToken\n}" if args.baseline else POLICY.read_text()
    log = output / "access.jsonl"
    locations = {
        "/preview": [VIEW_ORIGIN + "/connect?ticket=FAKE_VIEW_TICKET_A&keep=visible"],
        "/multi": [VIEW_ORIGIN + "/connect?ticket=FAKE_VIEW_TICKET_B", VIEW_ORIGIN + "/connect?ticket=FAKE_VIEW_TICKET_C"],
        "/ordinary": ["/login?next=home"],
        "/other-origin": ["https://other.example/connect?keep=visible"],
    }
    config = "{\n admin off\n auto_https off\n}\n" + f"http://127.0.0.1:{port} {{\nlog {{\n output file {log}\n format filter {{\n wrap json\n fields {{\nrequest>headers>Cookie delete\nrequest>headers>Authorization delete\n{fields}\n}}\n}}\n}}\n"
    for path, headers in locations.items():
        config += f"handle {path} {{\n"
        for location in headers:
            config += f'header +Location "{location}"\n'
        config += 'respond "" 303\n}\n'
    config += "}\n"
    caddyfile = output / "Caddyfile"
    caddyfile.write_text(config)
    adapted = json.loads(subprocess.check_output([args.caddy, "adapt", "--config", str(caddyfile), "--adapter", "caddyfile"], text=True, stderr=subprocess.DEVNULL))
    adapted.setdefault("admin", {}).setdefault("config", {})["persist"] = False
    run_config = output / "caddy.json"
    run_config.write_text(json.dumps(adapted))
    subprocess.run([args.caddy, "validate", "--config", str(run_config)], check=True, capture_output=True)
    with (output / "process.log").open("w") as process_log:
        process = subprocess.Popen([args.caddy, "run", "--config", str(run_config)], stdout=process_log, stderr=subprocess.STDOUT)
    network = {}
    try:
        for _ in range(100):
            if process.poll() is not None:
                raise RuntimeError(f"isolated Caddy exited; inspect {output}")
            try:
                with socket.create_connection(("127.0.0.1", port), timeout=.1):
                    break
            except OSError:
                time.sleep(.05)
        else:
            raise RuntimeError("isolated Caddy listener unavailable")
        opener = urllib.request.build_opener(NoRedirect())
        for path in locations:
            query = "?ticket=FAKE_REQUEST_TICKET&hubToken=FAKE_HUB_TOKEN&keep=visible" if path == "/preview" else ""
            request = urllib.request.Request(f"http://127.0.0.1:{port}{path}{query}", headers={"Cookie": "fixture=FAKE_COOKIE", "Authorization": "Bearer FAKE_AUTH"})
            try:
                response = opener.open(request, timeout=5)
            except urllib.error.HTTPError as error:
                response = error
            with response:
                network[path] = response.status == 303 and response.headers.get_all("Location") == locations[path]
    finally:
        process.terminate()
        try:
            process.wait(timeout=5)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait()
    records = [json.loads(line) for line in log.read_text().splitlines()]
    results = []
    for record in records:
        request = record["request"]
        url = urllib.parse.urlsplit(request["uri"])
        expected = [VIEW_ORIGIN + "/connect"] * len(locations[url.path]) if url.path in ("/preview", "/multi") else locations[url.path]
        safe_query = urllib.parse.parse_qs(url.query)
        results.append({
            "path": url.path,
            "network_redirect_unchanged": network[url.path],
            "logged_location_sanitized": record.get("resp_headers", {}).get("Location") == expected,
            "request_ticket_absent": "ticket" not in safe_query,
            "request_hub_token_absent": "hubToken" not in safe_query,
            "useful_query_preserved": url.path != "/preview" or safe_query.get("keep") == ["visible"],
            "credentials_absent": not any(key.lower() in ("cookie", "authorization") for key in request.get("headers", {})),
            "useful_access_fields_preserved": record["status"] == 303 and "duration" in record and "ts" in record,
        })
    passed = len(results) == len(locations) and all(all(value for key, value in row.items() if key != "path") for row in results)
    report = {"passed": passed, "baseline": args.baseline, "caddy_version": subprocess.check_output([args.caddy, "version"], text=True).strip(), "live_config_changed": False, "results": results}
    (output / "results.json").write_text(json.dumps(report, indent=2) + "\n")
    print(json.dumps({**report, "report": str(output / "results.json")}, indent=2))
    return 0 if passed else 1


if __name__ == "__main__":
    raise SystemExit(main())
