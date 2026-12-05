#!/usr/bin/env python3
"""Verify the agent-builder credential fix on a NEW user."""
from __future__ import annotations
import base64, json, os, pathlib, re, subprocess, time, urllib.error, urllib.parse, urllib.request, uuid

HUB_ENV = pathlib.Path(os.environ.get("VERIFY_HUB_ENV", "/home/hermes/.config/hermes-hub/hub-test.env"))
BASE = os.environ.get("VERIFY_BASE_URL", "http://127.0.0.1:3001").rstrip("/")
EMAIL = os.environ.get("VERIFY_EMAIL", "").strip()
CONTAINER = os.environ.get("VERIFY_CONTAINER", "").strip()
DOCKER = ["sudo", "-u", "hermes", "env", "XDG_RUNTIME_DIR=/run/user/1000", "DOCKER_HOST=unix:///run/user/1000/docker.sock", "docker"]
HERMES = DOCKER + ["exec", "--user", "10000:10000", "--env", "HERMES_HOME=/opt/data", CONTAINER, "hermes"]

BRIEF = ("An Analyst that turns reports, tables, exports, and messy inputs into clear findings and recommendations. "
         "It checks the numbers, states assumptions, and flags uncertainty; when data is missing it says what is missing "
         "instead of filling the gap. Tools: file + terminal for data work. Boundaries: never invents data; every "
         "assumption explicit; no external action without approval.")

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

def agents_recent(cookie):
    st, raw = req(f"{BASE}/api/agents/recent?since=1970-01-01T00:00:00Z", headers={"Cookie": cookie})
    if st != 200: return []
    try: return json.loads(raw).get("agents", [])
    except Exception: return []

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
    before_profiles = profiles()
    before_ids = {a.get("id") for a in agents_recent(cookie)}
    log(f"profiles before: {sorted(before_profiles)}")
    conv = "agent-setup-" + str(uuid.uuid4())
    text, err = chat_turn(cookie, conv, f"/create-agent {BRIEF}", "New Analyst agent")
    if err: log(f"FAIL first turn: {err}"); return
    answered = 0
    for turn in range(1, 9):
        log(f"  [builder] turn {turn}: {text[:150]!r}")
        fresh = [a for a in agents_recent(cookie) if a.get("id") not in before_ids]
        if fresh: break
        if "?" in text:
            low = text.lower()
            ans = ("On demand, UTC." if any(k in low for k in ["timezone","schedule","cron","when"])
                   else "Output in chat, no email." if any(k in low for k in ["output","email","where"])
                   else "No credentials needed, skip credential setup." if any(k in low for k in ["account","credential","token","oauth","connection"])
                   else "Keep your suggested name." if any(k in low for k in ["name","slug"])
                   else "Yes, go ahead.")
            text, err = chat_turn(cookie, conv, ans, "New Analyst agent")
            answered += 1
            if err: log(f"FAIL: {err}"); return
            continue
        time.sleep(20)
        if [a for a in agents_recent(cookie) if a.get("id") not in before_ids]: break
        text, err = chat_turn(cookie, conv, "Please proceed and finish building it now.", "New Analyst agent")
        answered += 1
        if err: log(f"FAIL: {err}"); return
    agent = None
    for _ in range(48):
        fresh = [a for a in agents_recent(cookie) if a.get("id") not in before_ids]
        if fresh: agent = fresh[0]; break
        time.sleep(5)
    if not agent:
        log("FAIL: no agent registered"); return
    log(f"registered agent: {agent.get('name')} id={agent.get('id')}")
    new_profiles = profiles() - before_profiles
    slug = next(iter(new_profiles), None)
    if not slug:
        log("FAIL: no new profile found"); return
    log(f"new profile: {slug}")
    env_out = subprocess.run(DOCKER + ["exec", CONTAINER, "sh", "-c", f"cat /opt/data/profiles/{slug}/.env 2>/dev/null | cut -d= -f1"],
                             capture_output=True, text=True, timeout=30)
    keys = env_out.stdout.split()
    has_gateway = any(k in ("OPENAI_API_KEY", "MODEL_GATEWAY_RUNTIME_TOKEN", "OPENAI_BASE_URL") for k in keys)
    log(f"profile .env keys: {keys}")
    log(f"gateway credential present: {has_gateway}")
    task_text = f"Test task for {agent.get('name')}: produce a one-paragraph summary of what you do and one example output. Read-only."
    out = subprocess.run(HERMES + ["kanban", "create", task_text, "--assignee", slug, "--triage", "--json"],
                         capture_output=True, text=True, timeout=60)
    task_id = None
    if out.returncode == 0:
        try: task_id = json.loads(out.stdout).get("id")
        except Exception: pass
    if not task_id:
        m = re.search(r'[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}', out.stdout)
        task_id = m.group(0) if m else None
    log(f"task created: {task_id}")
    if not task_id:
        log(f"FAIL task create: {out.stderr[:200]}"); return
    for _ in range(48):
        time.sleep(10)
        show = subprocess.run(HERMES + ["kanban", "show", task_id, "--json"], capture_output=True, text=True, timeout=40)
        if show.returncode != 0: continue
        try: task = json.loads(show.stdout)
        except Exception: continue
        status = task.get("status")
        if status in ("done", "completed", "failed", "cancelled", "blocked"):
            log(f"TASK {status}: result={str(task.get('result'))[:300]}")
            return
    log("TASK timeout")

if __name__ == "__main__":
    main()
