"""Compare Hermes Playwright actions and an installed agent-browser CLI.

Requires Playwright/Chromium and Pillow. Pass the native agent-browser binary and
an unused short output directory (Unix socket path limits apply). Both browsers
are created by this script with fresh profiles, and visit only synthetic loopback
pages. No model, Steel, queue, login, or live-site latency is measured. Native date
failures are retained; text-date scenarios compare the commonly supported path.

Example:
  python3 -B benchmark_agent_browser.py --agent-browser /path/to/agent-browser \
    --output-dir /tmp/hermes-ab-run --runs 10 --native-runs 3
"""

import argparse, base64, contextlib, hashlib, html, http.server, importlib.metadata, json, os, pathlib, platform, random, statistics, subprocess, sys, threading, time, urllib.parse, urllib.request
from datetime import datetime, timezone
from playwright.sync_api import sync_playwright

WORKER = pathlib.Path(__file__).resolve().parent
SOURCES = (
    WORKER / "browser_actions.py",
    WORKER / "browser_observation.py",
    pathlib.Path(__file__).resolve(),
)
SOURCE_HASHES = {
    path.name: hashlib.sha256(path.read_bytes()).hexdigest() for path in SOURCES
}
ROOT = None
sys.path.insert(0, str(WORKER))
from browser_actions import execute_page_action
from browser_observation import BrowserObservation

AB = None
BASE = (WORKER / "fixtures/search-with-modal.html").read_text()
# Identical no-external-resource fixtures: a simple form and a modal + delayed replacement.
DYNAMIC = """<script>const f=document.querySelector('form');f.addEventListener('input',e=>{if(e.target.name==='destination'&&!f.dataset.once){f.dataset.once='1';const s=f.querySelector('select');s.disabled=true;setTimeout(()=>{const n=s.cloneNode(true);n.disabled=false;s.replaceWith(n);},120)}});</script>"""


class Handler(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_GET(self):
        u = urllib.parse.urlparse(self.path)
        q = urllib.parse.parse_qs(u.query)
        if u.path == "/results":
            text = "Search results | " + " | ".join(
                k + "=" + ",".join(v) for k, v in sorted(q.items())
            )
            body = (
                '<html lang="en"><meta charset="utf-8"><title>Search results</title><style>body{font:18px system-ui;padding:32px}</style><h1>Search results</h1><p id="result">'
                + html.escape(text)
                + "</p></html>"
            )
        elif u.path == "/dense":
            body = (
                "<html><title>Control density fixture</title><main>"
                + "".join(
                    "<label>Field " + str(i) + '<input name="f' + str(i) + '"></label>'
                    for i in range(40)
                )
                + "</main></html>"
            )
        else:
            body = (
                BASE
                if q.get("dates") == ["native"]
                else BASE.replace('type="date"', 'type="text"')
            )
            body += DYNAMIC if q.get("dynamic") == ["1"] else ""
        data = body.encode()
        self.send_response(200)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)


def require_success(result):
    """A batch containing an unsuccessful command must never count as success."""
    entries = result if isinstance(result, list) else [result]
    for entry in entries:
        if not isinstance(entry, dict) or entry.get("success") is not True:
            raise RuntimeError("CLI failure " + json.dumps(entry)[:800])


def validate_result(url, text):
    expected = {
        "destination": ["Los Angeles"],
        "checkin": ["2026-09-17"],
        "checkout": ["2026-09-20"],
        "adults": ["2"],
        "parking": ["on"],
        "type": ["home"],
    }
    parsed = urllib.parse.urlparse(url)
    if parsed.path != "/results" or urllib.parse.parse_qs(parsed.query) != expected:
        raise AssertionError("Final form values differ")
    if not all(k + "=" + v[0] in text for k, v in expected.items()):
        raise AssertionError("Result DOM differs")


def ms():
    return time.perf_counter_ns() / 1e6


def stats(a):
    b = sorted(a)
    return {
        "n": len(a),
        "median_ms": round(statistics.median(a), 3),
        "p95_ms": round(b[max(0, __import__("math").ceil(len(b) * 0.95) - 1)], 3),
        "min_ms": round(b[0], 3),
        "max_ms": round(b[-1], 3),
    }


class Chrome:
    def __init__(self, exe, name):
        self.directory = ROOT / name
        self.directory.mkdir(exist_ok=False)
        self.log = (self.directory / "stderr.log").open("w")
        t = ms()
        self.proc = subprocess.Popen(
            [
                exe,
                "--headless=new",
                "--remote-debugging-port=0",
                "--remote-debugging-address=127.0.0.1",
                "--user-data-dir=" + str(self.directory / "profile"),
                "--no-first-run",
                "--no-default-browser-check",
                "--disable-background-networking",
                "--disable-component-update",
                "--disable-sync",
                "--disable-default-apps",
                "--window-size=1280,720",
                "--force-device-scale-factor=1",
                "--hide-scrollbars",
                "about:blank",
            ],
            stdout=subprocess.DEVNULL,
            stderr=self.log,
        )
        f = self.directory / "profile/DevToolsActivePort"
        deadline = time.monotonic() + 15
        while not f.exists():
            if self.proc.poll() is not None or time.monotonic() > deadline:
                raise RuntimeError("Owned Chrome startup failed")
            time.sleep(0.025)
        self.port = int(f.read_text().splitlines()[0])
        self.endpoint = "http://127.0.0.1:" + str(self.port)
        with urllib.request.urlopen(self.endpoint + "/json/version", timeout=5) as r:
            self.version = json.load(r)["Browser"]
        self.startup_ms = ms() - t

    def close(self):
        if self.proc.poll() is None:
            self.proc.terminate()
            try:
                self.proc.wait(8)
            except subprocess.TimeoutExpired:
                self.proc.kill()
                self.proc.wait(5)
        self.log.close()


class AgentCLI:
    def __init__(self, port, name):
        self.name = name
        self.config = ROOT / (name + ".json")
        self.config.write_text("{}")
        self.env = {
            k: v
            for k, v in os.environ.items()
            if k in ["PATH", "HOME", "TMPDIR", "USER", "LOGNAME", "LANG", "LC_ALL"]
        }
        self.env.update(
            {
                "AGENT_BROWSER_SOCKET_DIR": str(ROOT / "sockets"),
                "AGENT_BROWSER_DEFAULT_TIMEOUT": "3000",
                "AGENT_BROWSER_RESTORE_SAVE": "never",
                "AGENT_BROWSER_PLUGINS": "[]",
            }
        )
        self.prefix = [
            str(AB),
            "--config",
            str(self.config),
            "--namespace",
            "hab",
            "--session",
            name,
            "--json",
        ]
        t = ms()
        self.run(["connect", str(port)])
        self.attach_ms = ms() - t
        self.run(["stream", "disable"])
        self.run(["set", "viewport", "1280", "720", "1"])

    def run(self, args):
        p = subprocess.run(
            self.prefix + args,
            cwd=ROOT,
            env=self.env,
            text=True,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            timeout=35,
        )
        try:
            r = json.loads(p.stdout)
        except Exception:
            raise RuntimeError(
                "CLI invalid JSON " + p.stdout[:500] + " " + p.stderr[:200]
            )
        if p.returncode:
            raise RuntimeError("CLI failure " + json.dumps(r)[:800])
        require_success(r)
        return r

    def close(self):
        try:
            self.run(["close"])
        except Exception:
            pass


class PW:
    def __init__(self, driver, endpoint):
        t = ms()
        self.browser = driver.chromium.connect_over_cdp(endpoint)
        self.page = self.browser.contexts[0].pages[0]
        self.page.set_viewport_size({"width": 1280, "height": 720})
        self.obs = BrowserObservation(self.page)
        self.attach_ms = ms() - t

    def act(self, name, args):
        return execute_page_action(self.page, self.obs, name, args)

    def close(self):
        self.obs.invalidate()
        self.browser.close()


def compact_size(x):
    return len(json.dumps(x, ensure_ascii=False, separators=(",", ":")).encode())


def flow(arm, pw, ab, base, scenario, iteration, batch=False):
    steps = []
    outputs = {}
    st = ms()
    shot = ROOT / (arm + "-" + scenario + "-" + str(iteration) + ".jpg")

    def timed(name, fn):
        t = ms()
        r = fn()
        steps.append({"name": name, "ms": round(ms() - t, 3)})
        return r

    dynamic = scenario == "dynamic_text"
    url = (
        base
        + "/?modal="
        + ("notice&dynamic=1" if dynamic else "none")
        + "&dates="
        + ("native" if scenario == "native_date" else "text")
    )
    try:
        if arm == "hermes_playwright":
            timed("navigate", lambda: pw.act("navigate", {"url": url}))
            o = timed("observe", lambda: pw.act("observe", {}))
            outputs["snapshot_bytes"] = compact_size(o)
            if dynamic:
                timed(
                    "dismiss_modal",
                    lambda: pw.act("click", {"selector": "dialog button"}),
                )
            timed(
                "fill_destination",
                lambda: pw.act(
                    "type", {"selector": "[name=destination]", "text": "Los Angeles"}
                ),
            )
            timed(
                "fill_checkin",
                lambda: pw.act(
                    "type", {"selector": "[name=checkin]", "text": "2026-09-17"}
                ),
            )
            timed(
                "fill_checkout",
                lambda: pw.act(
                    "type", {"selector": "[name=checkout]", "text": "2026-09-20"}
                ),
            )
            timed(
                "select_adults",
                lambda: pw.act(
                    "select_option", {"selector": "[name=adults]", "value": "2"}
                ),
            )
            timed(
                "click_parking", lambda: pw.act("click", {"selector": "[name=parking]"})
            )
            timed("click_home", lambda: pw.act("click", {"selector": "[name=type]"}))
            dates = timed(
                "verify_dates",
                lambda: {
                    name: pw.page.locator("[name=" + name + "]").input_value()
                    for name in ("checkin", "checkout")
                },
            )
            if dates != {"checkin": "2026-09-17", "checkout": "2026-09-20"}:
                raise AssertionError("Date input values differ: " + str(dates))
            timed(
                "submit", lambda: pw.act("click", {"selector": "button[type=submit]"})
            )
            result = timed(
                "verify_result", lambda: pw.act("extract", {"selector": "#result"})
            )
            got = result["text"]
            final = pw.page.url
            screenshot = timed("screenshot", lambda: pw.act("screenshot", {}))
            shot.write_bytes(base64.b64decode(screenshot["screenshot_base64"]))
            outputs["screenshot_bytes"] = screenshot["bytes"]
        else:
            timed("navigate", lambda: ab.run(["open", url]))
            o = timed("observe", lambda: ab.run(["snapshot", "-i"]))
            outputs["snapshot_bytes"] = compact_size(o)
            commands = []
            if dynamic:
                commands.append(("dismiss_modal", ["click", "dialog button"]))
            commands += [
                ("fill_destination", ["fill", "[name=destination]", "Los Angeles"]),
                ("fill_checkin", ["fill", "[name=checkin]", "2026-09-17"]),
                ("fill_checkout", ["fill", "[name=checkout]", "2026-09-20"]),
                ("select_adults", ["select", "[name=adults]", "2"]),
                ("click_parking", ["click", "[name=parking]"]),
                ("click_home", ["click", "[name=type]"]),
            ]
            if batch:
                r = timed(
                    "batch_form",
                    lambda: ab.run(
                        ["batch", "--bail"]
                        + [__import__("shlex").join(args) for _, args in commands]
                    ),
                )
                outputs["batch_result"] = r
            else:
                for name, args in commands:
                    timed(name, lambda args=args: ab.run(args))
            dates = timed(
                "verify_dates",
                lambda: {
                    name: ab.run(["get", "value", "[name=" + name + "]"])["data"][
                        "value"
                    ]
                    for name in ("checkin", "checkout")
                },
            )
            if dates != {"checkin": "2026-09-17", "checkout": "2026-09-20"}:
                raise AssertionError("Date input values differ: " + str(dates))
            timed("submit", lambda: ab.run(["click", "button[type=submit]"]))
            timed("wait_result", lambda: ab.run(["wait", "#result"]))
            r = timed("verify_result", lambda: ab.run(["get", "text", "#result"]))
            got = r["data"]["text"]
            final = ab.run(["get", "url"])["data"]["url"]
            timed(
                "screenshot",
                lambda: ab.run(
                    [
                        "screenshot",
                        str(shot),
                        "--screenshot-format",
                        "jpeg",
                        "--screenshot-quality",
                        "70",
                    ]
                ),
            )
            outputs["screenshot_bytes"] = shot.stat().st_size
        total = ms() - st
        validate_result(final, got)
        from PIL import Image

        with Image.open(shot) as im:
            assert im.format == "JPEG" and im.size == (1280, 720), str(im.size)
        return {
            "arm": arm,
            "scenario": scenario,
            "iteration": iteration,
            "ok": True,
            "total_ms": round(total, 3),
            "steps": steps,
            **outputs,
        }
    except Exception as e:
        failed_total = ms() - st
        if arm != "hermes_playwright":
            with contextlib.suppress(Exception):
                outputs["failure_url"] = ab.run(["get", "url"])["data"]["url"]
                if urllib.parse.urlparse(outputs["failure_url"]).path != "/results":
                    outputs["failure_dates"] = {
                        name: ab.run(["get", "value", "[name=" + name + "]"])["data"][
                            "value"
                        ]
                        for name in ("checkin", "checkout")
                    }
        return {
            "arm": arm,
            "scenario": scenario,
            "iteration": iteration,
            "ok": False,
            "total_ms": round(failed_total, 3),
            "error": str(e)[:1000],
            "steps": steps,
            **outputs,
        }


def main():
    global ROOT, AB
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--runs", type=int, default=10)
    parser.add_argument("--native-runs", type=int, default=3)
    parser.add_argument("--agent-browser", type=pathlib.Path, required=True)
    parser.add_argument("--output-dir", type=pathlib.Path, required=True)
    args = parser.parse_args()
    if args.runs < 1 or args.native_runs < 1:
        parser.error("run counts must be positive")
    AB = args.agent_browser.resolve()
    ROOT = args.output_dir.resolve()
    ROOT.mkdir(parents=True, exist_ok=False)
    import PIL.Image  # Fail fast, before launching browsers, if image verification is unavailable.

    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    base = "http://127.0.0.1:" + str(server.server_port)
    rows = []
    driver = None
    pw = None
    ab = None
    chromes = []
    try:
        t = ms()
        driver = sync_playwright().start()
        driver_start = ms() - t
        exe = driver.chromium.executable_path
        for name in ("pw", "ab"):
            chromes.append(Chrome(exe, name))
        pw = PW(driver, chromes[0].endpoint)
        ab = AgentCLI(chromes[1].port, "ab")
        print(
            json.dumps(
                {
                    "phase": "ready",
                    "browser": chromes[0].version,
                    "playwright_driver_ms": round(driver_start, 3),
                    "pw_attach_ms": round(pw.attach_ms, 3),
                    "ab_attach_ms": round(ab.attach_ms, 3),
                }
            ),
            flush=True,
        )
        # Warmup retained separately, not counted in steady-state timing.
        warmups = [
            flow(arm, pw, ab, base, "simple_text", -1)
            for arm in ["hermes_playwright", "agent_browser_cli"]
        ]
        print(json.dumps({"phase": "warmup", "results": warmups}), flush=True)
        if not all(r["ok"] for r in warmups):
            raise RuntimeError("Warmup failed; do not produce passing timings")
        for scenario in ["simple_text", "dynamic_text", "native_date"]:
            for i in range(
                args.native_runs if scenario == "native_date" else args.runs
            ):
                order = [
                    "hermes_playwright",
                    "agent_browser_cli",
                    "agent_browser_batch",
                ]
                random.Random(i).shuffle(order)
                for arm in order:
                    r = flow(
                        arm,
                        pw,
                        ab,
                        base,
                        scenario,
                        i,
                        batch=arm == "agent_browser_batch",
                    )
                    rows.append(r)
                    print(
                        json.dumps(
                            {
                                "phase": "sample",
                                "arm": arm,
                                "scenario": scenario,
                                "iteration": i,
                                "ok": r["ok"],
                                "total_ms": r["total_ms"],
                                **({"error": r["error"]} if not r["ok"] else {}),
                            }
                        ),
                        flush=True,
                    )
        density = {}
        pw.act("navigate", {"url": base + "/dense"})
        ab.run(["open", base + "/dense"])
        for arm in ["hermes_playwright", "agent_browser_cli"]:
            snaps = []
            sizes = []
            output = None
            for _ in range(10):
                t = ms()
                output = (
                    pw.act("observe", {})
                    if arm == "hermes_playwright"
                    else ab.run(["snapshot", "-i"])
                )
                snaps.append(ms() - t)
                sizes.append(compact_size(output))
            density[arm] = {
                "latency": stats(snaps),
                "median_output_bytes": statistics.median(sizes),
                "output": output,
            }
        summary = {}
        for scenario in ["simple_text", "dynamic_text", "native_date"]:
            summary[scenario] = {}
            for arm in [
                "hermes_playwright",
                "agent_browser_cli",
                "agent_browser_batch",
            ]:
                entries = [
                    r for r in rows if r["arm"] == arm and r["scenario"] == scenario
                ]
                good = [r for r in entries if r["ok"]]
                summary[scenario][arm] = {
                    "successes": len(good),
                    "attempts": len(entries),
                    "total": stats([r["total_ms"] for r in good]) if good else None,
                    "steps": {
                        name: stats(
                            [
                                s["ms"]
                                for r in good
                                for s in r["steps"]
                                if s["name"] == name
                            ]
                        )
                        for name in sorted(
                            {s["name"] for r in good for s in r["steps"]}
                        )
                    },
                    "snapshot_bytes": (
                        statistics.median(r["snapshot_bytes"] for r in good)
                        if good
                        else None
                    ),
                }
        report = {
            "at": datetime.now(timezone.utc).isoformat(),
            "platform": platform.platform(),
            "python": platform.python_version(),
            "playwright": importlib.metadata.version("playwright"),
            "agent_browser": subprocess.check_output(
                [str(AB), "--version"], text=True
            ).strip(),
            "chromium": chromes[0].version,
            "scope": "Synthetic loopback pages; browser-control layer only; no LLM, remote queue, Steel lifecycle, login, or Airbnb. Existing Hermes Playwright action implementation vs native agent-browser CLI (persistent daemon), and CLI batch.",
            "conditions": {
                "viewport": [1280, 720],
                "jpeg_quality": 70,
                "stream": "disabled for agent-browser; no live viewer attached",
                "playwright_navigation": "domcontentloaded (existing worker default)",
                "agent_navigation": "load (CLI default); no subresources in either fixture",
                "fixed_selectors": True,
                "action_timeout_ms": 3000,
                "native_date_scenario": "required input type=date; failures count as failures, no JavaScript value injection",
                "text_scenarios": "date fields explicitly use input type=text to compare the common supported form path",
                "fresh_profiles": True,
                "balanced_random_order": True,
                "warmups_excluded": True,
            },
            "startup": {
                "chrome_start_ms": [round(c.startup_ms, 3) for c in chromes],
                "playwright_driver_ms": round(driver_start, 3),
                "playwright_attach_ms": round(pw.attach_ms, 3),
                "agent_browser_attach_ms": round(ab.attach_ms, 3),
                "samples": 1,
            },
            "summary": summary,
            "density": density,
            "warmups": warmups,
            "rows": rows,
            "source_hashes": SOURCE_HASHES,
            "fixture_sha256": hashlib.sha256((BASE + DYNAMIC).encode()).hexdigest(),
        }
        if SOURCE_HASHES != {
            path.name: hashlib.sha256(path.read_bytes()).hexdigest() for path in SOURCES
        }:
            raise RuntimeError(
                "Source changed during benchmark; rerun with stable files"
            )
        dest = ROOT / "results.json"
        dest.write_text(json.dumps(report, indent=2))
        print(
            json.dumps({"phase": "complete", "report": str(dest), "summary": summary}),
            flush=True,
        )
    finally:
        if ab:
            ab.close()
        if pw:
            with contextlib.suppress(Exception):
                pw.close()
        if driver:
            with contextlib.suppress(Exception):
                driver.stop()
        for chrome in chromes:
            chrome.close()
        server.shutdown()
        server.server_close()


if __name__ == "__main__":
    main()
