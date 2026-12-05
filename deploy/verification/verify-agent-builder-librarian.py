#!/usr/bin/env python3
"""Rebuild marlon's Librarian with the fixed builder and verify a task runs."""
from __future__ import annotations
import base64, json, os, pathlib, re, subprocess, time, urllib.error, urllib.parse, urllib.request, uuid

HUB_ENV = pathlib.Path(os.environ.get("VERIFY_HUB_ENV", "/home/hermes/.config/hermes-hub/hub-test.env"))
BASE = os.environ.get("VERIFY_BASE_URL", "http://127.0.0.1:3001").rstrip("/")
EMAIL = os.environ.get("VERIFY_EMAIL", "").strip()
CONTAINER = os.environ.get("VERIFY_CONTAINER", "").strip()
DOCKER = ["sudo", "-u", "hermes", "env", "XDG_RUNTIME_DIR=/run/user/1000", "DOCKER_HOST=unix:///run/user/1000/docker.sock", "docker"]
HERMES = DOCKER + ["exec", "--user", "10000:10000", "--env", "HERMES_HOME=/opt/data", CONTAINER, "hermes"]
BRIEF = ("A personal Librarian with a strong recall habit: you send it links, PDFs, and notes; it files them into a "
         "searchable library and summarizes each with key arguments, action items, and quotes, then links back to the "
         "original. It works plan-first and when a source is missing it says so instead of guessing. Tools: web reading "
         "+ file storage. Boundaries: read-only; never posts or shares; asks before anything external.")

def log(msg): print(msg, flush=True)
def read_env(path):
    out = {}
    for raw in path.read_text().splitlines():
        line = raw.strip()
        if not line or line.startswith("#") or "=" not in line: continue
        k, v = line.split("=", 1); out[k] = v.strip().strip("\"'")
    return out
HUB = read_env(HUB_ENV)
SUPABASE = HUB["NEXT_PUBLIC_SUPABASE_URL"]
PUBLISHABLE = HUB["NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY"]
SECRET = HUB["SUPABASE_SECRET_KEY"]
REF = urllib.parse.urlparse(SUPABASE).hostname.split(".", 1)[0]

def req(url, body=None, headers=None, method=None, timeout=60):
    data = json.dumps(body).encode() if body is not None else None
    r = urllib.request.Request(url, data=data, headers=headers or {}, method=method)
    try:
        with urllib.request.urlopen(r, timeout=timeout) as resp:
            return resp.status, resp.read().decode(errors="replace")
    except urllib.error.HTTPError as e:
        return e.code, e.read().decode(errors="replace")

def login(email):
    st, raw = req(f"{SUPABASE}/auth/v1/admin/generate_link", {"type": "magiclink", "email": email},
                  {"apikey": SECRET, "Authorization": f"Bearer {SECRET}", "Content-Type": "application/json"})
    gen = json.loads(raw)
    th = gen.get("hashed_token") or gen.get("properties", {}).get("hashed_token")
    st, raw = req(f"{SUPABASE}/auth/v1/verify", {"type": "magiclink", "token_hash": th},
                  {"apikey": PUBLISHABLE, "Content-Type": "application/json"})
    session = json.loads(raw)
    enc = "base64-" + base64.urlsafe_b64encode(json.dumps(session, separators=(",", ":")).encode()).decode().rstrip("=")
    chunks = [enc[i:i+3180] for i in range(0, len(enc), 3180)]
    return f"sb-{REF}-auth-token={chunks[0]}" if len(chunks) == 1 else "; ".join(f"sb-{REF}-auth-token.{i}={c}" for i, c in enumerate(chunks))

def profiles():
    out = subprocess.run(DOCKER + ["exec", CONTAINER, "sh", "-c", "ls /opt/data/profiles 2>/dev/null"], capture_output=True, text=True, timeout=30)
    return set(out.stdout.split()) if out.returncode == 0 else set()

def chat_turn(cookie, conv_id, message, title, timeout=240):
    body = json.dumps({"conversationId": conv_id, "message": message, "workspaceMode": "personal", "title": title}).encode()
    r = urllib.request.Request(f"{BASE}/api/hermes/chat", data=body,
                               headers={"Cookie": cookie, "Content-Type": "application/json"}, method="POST")
    try:
        with urllib.request.urlopen(r, timeout=timeout) as resp:
            stream = resp.read().decode(errors="replace")
    except urllib.error.HTTPError as e:
        return "", f"HTTP {e.code}: {e.read().decode(errors='replace')[:300]}"
    text, err = "", None
    for frame in stream.split("\n\n"):
        event, data = "", ""
        for line in frame.split("\n"):
            if line.startswith("event:"): event = line[6:].strip()
            if line.startswith("data:"): data += line[5:].strip()
        if not data: continue
        try: payload = json.loads(data)
        except Exception: continue
        if event == "assistant.delta" and isinstance(payload.get("delta"), str):
            text += payload["delta"]
        elif event == "assistant.completed" and isinstance(payload.get("content"), str):
            text = payload["content"]
        elif event == "error":
            err = payload.get("message") or "runtime error"
    return text, err

def main():
    if not EMAIL or not CONTAINER:
        raise SystemExit("Set VERIFY_EMAIL and VERIFY_CONTAINER before running this production verification.")
    log(f"login {EMAIL} ...")
    cookie = login(EMAIL)
    before = profiles()
    log(f"profiles before: {sorted(before)}")
    conv = "agent-setup-" + str(uuid.uuid4())
    text, err = chat_turn(cookie, conv, f"/create-agent {BRIEF}", "New Librarian agent")
    if err: log(f"FAIL first turn: {err}"); return
    answered = 0
    new_profile = None
    for turn in range(1, 9):
        log(f"  [builder] turn {turn}: {text[:150]!r}")
        new_profile = next(iter(profiles() - before), None)
        if new_profile: break
        if "?" in text:
            low = text.lower()
            ans = ("On demand, UTC." if any(k in low for k in ["timezone","schedule","cron","when"])
                   else "Output in chat, no email." if any(k in low for k in ["output","email","where"])
                   else "No credentials needed, skip credential setup." if any(k in low for k in ["account","credential","token","oauth","connection"])
                   else "Keep your suggested name." if any(k in low for k in ["name","slug"])
                   else "Yes, go ahead.")
            text, err = chat_turn(cookie, conv, ans, "New Librarian agent")
            answered += 1
            if err: log(f"FAIL: {err}"); return
            continue
        time.sleep(20)
        new_profile = next(iter(profiles() - before), None)
        if new_profile: break
        text, err = chat_turn(cookie, conv, "Please proceed and finish building it now.", "New Librarian agent")
        answered += 1
        if err: log(f"FAIL: {err}"); return
    if not new_profile:
        log("FAIL: no new profile created"); return
    log(f"new profile: {new_profile}")
    env_out = subprocess.run(DOCKER + ["exec", CONTAINER, "sh", "-c", f"grep -c MODEL_GATEWAY_RUNTIME_TOKEN /opt/data/profiles/{new_profile}/.env 2>/dev/null"],
                             capture_output=True, text=True, timeout=30)
    log(f".env token lines: {env_out.stdout.strip() or env_out.stderr.strip()}")
    out = subprocess.run(HERMES + ["kanban", "create",
                                   f"Test task for Librarian: produce a one-paragraph summary of what you do and one example output. Read-only.",
                                   "--assignee", new_profile, "--json"],
                         capture_output=True, text=True, timeout=60)
    try: task_id = json.loads(out.stdout).get("id")
    except Exception: task_id = None
    if not task_id:
        m = re.search(r'[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}', out.stdout)
        task_id = m.group(0) if m else None
    log(f"task: {task_id}")
    if not task_id:
        log(f"FAIL task create: {out.stderr[:200]}"); return
    for _ in range(36):
        time.sleep(10)
        show = subprocess.run(HERMES + ["kanban", "show", task_id, "--json"], capture_output=True, text=True, timeout=40)
        try: task = json.loads(show.stdout).get("task", {})
        except Exception: continue
        status = task.get("status")
        log(f"  task status: {status}")
        if status in ("done", "completed", "failed", "cancelled", "blocked"):
            return
    log("task timeout")

if __name__ == "__main__":
    main()
