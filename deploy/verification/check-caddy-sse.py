#!/usr/bin/env python3
"""Regression: real Caddy + deployed Next/Hermes SSE chain on ephemeral loopback ports.

Requires Caddy, Node >=22.18, and curl with zstd support. No authenticated requests,
Agent commands, production configuration changes, or application server startup.
--baseline uses the old global encode policy; on Caddy 2.6.2 it must fail.
"""
import argparse
import concurrent.futures
import json
import os
from pathlib import Path
import selectors
import socket
import subprocess
import tempfile
import time
from urllib.parse import urlencode

HERE = Path(__file__).resolve().parent
POLICY = HERE.parent / "caddy" / "hermes-streaming-encode.caddy"
STREAM_PATHS = [
    "/api/hermes/chat",
]


def free_port():
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        return listener.getsockname()[1]


def trial(curl, origin, output, index, path, encoding, ordinary=False, no_transform=False):
    query = {"ordinary": "1"} if ordinary else {}
    if no_transform:
        query["no_transform"] = "1"
    headers_file = output / f"response-{index}.headers"
    url = origin + path + ("?" + urlencode(query) if query else "")
    started = time.monotonic()
    process = subprocess.Popen([
        curl, "--http1.1", "--silent", "--show-error", "--no-buffer", "--compressed",
        "--max-time", "10", "-H", "Accept-Encoding: " + encoding,
        "-D", str(headers_file), url,
    ], stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    frames, chunks, buffer, content = [], [], b"", b""
    selector = selectors.DefaultSelector()
    selector.register(process.stdout, selectors.EVENT_READ)
    try:
        while selector.get_map():
            for key, _ in selector.select(.1):
                chunk = os.read(key.fileobj.fileno(), 65536)
                if not chunk:
                    selector.unregister(key.fileobj)
                    continue
                arrived = round((time.monotonic() - started) * 1000)
                chunks.append({"ms": arrived, "bytes": len(chunk)})
                content += chunk
                buffer += chunk
                while b"\n\n" in buffer and not ordinary:
                    block, buffer = buffer.split(b"\n\n", 1)
                    for line in block.splitlines():
                        if line.startswith(b"data: "):
                            event = json.loads(line[6:])
                            frames.append({"frame": event["frame"], "sent_ms": event["sent_ms"], "arrived_ms": arrived})
    finally:
        selector.close()
    rc = process.wait(timeout=12)
    error = process.stderr.read().decode()
    eof = round((time.monotonic() - started) * 1000)
    headers = {}
    for line in headers_file.read_text().splitlines():
        if ":" in line:
            key, value = line.split(":", 1)
            headers[key.lower()] = value.strip()
    content_encoding = headers.get("content-encoding")
    if ordinary:
        expected_encoding = "zstd" if "zstd" in encoding else "gzip"
        passed = rc == 0 and content_encoding == expected_encoding and json.loads(content)["marker"] == "normal-response"
    else:
        passed = (
            rc == 0 and [frame["frame"] for frame in frames] == [1, 2, 3]
            and (encoding != "zstd" or content_encoding is None)
            and max(frame["arrived_ms"] - frame["sent_ms"] for frame in frames) < 700
            and all(frames[i + 1]["arrived_ms"] - frames[i]["arrived_ms"] > 300 for i in range(2))
            and eof - frames[-1]["arrived_ms"] > 500
        )
    return {
        "path": path, "accept_encoding": encoding, "ordinary": ordinary,
        "no_transform": no_transform, "content_encoding": content_encoding,
        "upstream_accept_encoding": headers.get("x-repro-upstream-accept-encoding"),
        "frames": frames, "chunks": chunks, "eof_ms": eof,
        "passed": passed, "exit_code": rc, "error": error,
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--hub-dir", type=Path, required=True)
    parser.add_argument("--node", default="node")
    parser.add_argument("--caddy", default="caddy")
    parser.add_argument("--curl", default="curl")
    parser.add_argument("--baseline", action="store_true")
    parser.add_argument("--output-dir", type=Path)
    args = parser.parse_args()
    output = args.output_dir or Path(tempfile.mkdtemp(prefix="hermes-caddy-sse-"))
    output.mkdir(mode=0o700, parents=True, exist_ok=True)
    upstream, frontend = free_port(), free_port()
    policy = "encode zstd gzip" if args.baseline else POLICY.read_text()
    # admin off + persistence disabled prevent touching the live admin endpoint
    # or autosave config. All listeners are explicitly loopback-only.
    config = output / "Caddyfile"
    config.write_text("{\n admin off\n auto_https off\n}\n" +
        f"http://127.0.0.1:{frontend} {{\n{policy}\n" +
        f"reverse_proxy 127.0.0.1:{upstream} {{\nflush_interval -1\n}}\n}}\n")
    adapted = json.loads(subprocess.check_output([args.caddy, "adapt", "--config", str(config), "--adapter", "caddyfile"], text=True))
    adapted.setdefault("admin", {}).setdefault("config", {})["persist"] = False
    run_config = output / "caddy.json"
    run_config.write_text(json.dumps(adapted))
    subprocess.run([args.caddy, "validate", "--config", str(run_config)], check=True, capture_output=True)
    processes = []
    try:
        for command, name in [
            ([args.node, "--experimental-strip-types", str(HERE / "sse-timed-upstream.cjs"), str(args.hub_dir.resolve()), str(upstream)], "upstream"),
            ([args.caddy, "run", "--config", str(run_config)], "caddy"),
        ]:
            with (output / f"{name}.log").open("w") as log:
                processes.append(subprocess.Popen(command, stdout=log, stderr=subprocess.STDOUT))
        for target in [upstream, frontend]:
            for _ in range(100):
                if any(process.poll() is not None for process in processes):
                    raise RuntimeError(f"isolated process exited; inspect {output}")
                try:
                    with socket.create_connection(("127.0.0.1", target), timeout=.1):
                        break
                except OSError:
                    time.sleep(.05)
            else:
                raise RuntimeError("isolated listener failed to become ready")
        cases = [(path, encoding, False, False) for path in STREAM_PATHS
                 for encoding in ("zstd", "gzip", "identity", "gzip, deflate, br, zstd")]
        cases.append((STREAM_PATHS[0], "zstd", False, True))
        # Exact matching must retain compression for adjacent normal routes.
        cases += [(path, encoding, True, False) for path in ("/api/hermes/chatty", "/api/hermes/chat/id", "/api/browser/sessions/id/events", "/api/browser/sessions/id/live-view")
                  for encoding in ("zstd", "gzip")]
        with concurrent.futures.ThreadPoolExecutor(max_workers=8) as pool:
            futures = [pool.submit(trial, args.curl, f"http://127.0.0.1:{frontend}", output, i, *case)
                       for i, case in enumerate(cases)]
            results = [future.result() for future in futures]
        report = {
            "passed": all(result["passed"] for result in results), "baseline": args.baseline,
            "caddy_version": subprocess.check_output([args.caddy, "version"], text=True).strip(),
            "hub_dir": str(args.hub_dir.resolve()), "config": str(config),
            "live_config_changed": False, "results": results,
        }
        (output / "results.json").write_text(json.dumps(report, indent=2) + "\n")
        print(json.dumps({"passed": report["passed"], "baseline": args.baseline, "report": str(output / "results.json"),
            "failed": [{"path": item["path"], "encoding": item["accept_encoding"], "frames": item["frames"]}
                       for item in results if not item["passed"]]}, indent=2))
        return 0 if report["passed"] else 1
    finally:
        for process in processes:
            if process.poll() is None:
                process.terminate()
        for process in processes:
            try:
                process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait()


if __name__ == "__main__":
    raise SystemExit(main())
