#!/usr/bin/env python3
"""Read-only browser route denial check; never follows login redirects.

This checks anonymous access only. A proxy can deny a route before it exists,
so candidate artifact identity and authenticated owner access need separate gates.
"""

import argparse
import json
import math
import urllib.error
import urllib.parse
import urllib.request


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def origin(url):
    if any(ord(char) < 32 or ord(char) == 127 for char in url):
        raise ValueError("URL contains control characters")
    parsed = urllib.parse.urlsplit(url)
    if parsed.scheme not in ("http", "https") or not parsed.hostname or parsed.username is not None or parsed.password is not None:
        raise ValueError("Expected an HTTP(S) URL without credentials")
    port = parsed.port if parsed.port is not None else (443 if parsed.scheme == "https" else 80)
    return parsed.scheme, parsed.hostname, port


def is_login_redirect(url, location):
    if not location or any(ord(char) < 32 or ord(char) == 127 for char in location):
        return False
    try:
        target = urllib.parse.urljoin(url, location)
        return origin(target) == origin(url) and urllib.parse.urlsplit(target).path == "/login"
    except ValueError:
        return False


def check_anonymous_access(url, *, timeout=12):
    """Return a fixed, non-sensitive result without reading any response body."""
    status, location = None, None
    try:
        origin(url)
        request = urllib.request.Request(url, headers={"Accept": "application/json"}, method="GET")
        opener = urllib.request.build_opener(NoRedirect())
        try:
            with opener.open(request, timeout=timeout) as response:
                status, location = response.status, response.headers.get("Location")
        except urllib.error.HTTPError as error:
            status, location = error.code, error.headers.get("Location")
            error.close()
    except (OSError, ValueError, urllib.error.URLError):
        return {"denied": False, "http_status": status, "reason": "transport_error"}
    if status in (401, 403):
        return {"denied": True, "http_status": status, "reason": "http_denial"}
    if status in (301, 302, 303, 307, 308) and is_login_redirect(url, location):
        return {"denied": True, "http_status": status, "reason": "login_redirect"}
    return {"denied": False, "http_status": status, "reason": "unexpected_response"}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--base-url", required=True, help="Hub origin, for example http://127.0.0.1:3001")
    parser.add_argument("--timeout", type=float, default=12, help="Seconds per request")
    args = parser.parse_args()
    try:
        origin(args.base_url)
        parsed = urllib.parse.urlsplit(args.base_url)
        if parsed.path not in ("", "/") or parsed.query or parsed.fragment:
            raise ValueError("Base URL must contain only the Hub origin")
        if not math.isfinite(args.timeout) or args.timeout <= 0:
            raise ValueError("Timeout must be finite and positive")
    except ValueError as error:
        parser.error(str(error))
    prefix = "/api/browser/sessions/00000000-0000-4000-8000-000000000000"
    checks = {suffix: check_anonymous_access(args.base_url.rstrip("/") + prefix + "/" + suffix, timeout=args.timeout)
              for suffix in ("live-view", "events")}
    passed = all(result["denied"] for result in checks.values())
    print(json.dumps({"status": "passed" if passed else "failed", "scope": "anonymous_browser_access", "checks": checks}))
    return 0 if passed else 1


if __name__ == "__main__":
    raise SystemExit(main())
