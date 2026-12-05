#!/usr/bin/env python3
"""Phase 2: fix missing agents, then create + run one task per template agent."""
from __future__ import annotations
import base64, json, os, pathlib, re, subprocess, time, urllib.error, urllib.parse, urllib.request, uuid

HUB_ENV = pathlib.Path(os.environ.get("VERIFY_HUB_ENV", "/home/hermes/.config/hermes-hub/hub-test.env"))
BASE = os.environ.get("VERIFY_BASE_URL", "http://127.0.0.1:3001").rstrip("/")
EMAIL = os.environ.get("VERIFY_EMAIL", "").strip()
CONTAINER = os.environ.get("VERIFY_CONTAINER", "").strip()
DOCKER = ["sudo", "-u", "hermes", "env", "XDG_RUNTIME_DIR=/run/user/1000", "DOCKER_HOST=unix:///run/user/1000/docker.sock", "docker"]
HERMES = DOCKER + ["exec", "--user", "10000:10000", "--env", "HERMES_HOME=/opt/data", CONTAINER, "hermes"]

AGENTS = [
    ("librarian", "Librarian", "personal-librarian",
     "A personal Librarian with a strong recall habit: you send it links, PDFs, and notes; it files them into a searchable library and summarizes each with key arguments, action items, and quotes, then links back to the original. It works plan-first and when a source is missing it says so instead of guessing. Tools: web reading + file storage. Boundaries: read-only; never posts or shares."),
    ("researcher", "Researcher", "researcher",
     "A Researcher for market, company, or topic investigations, expert at separating verified facts from inference. It plans the search, gathers primary sources, checks each claim, and delivers a structured brief with links and confidence notes. Tools: web search + page reading. Boundaries: cites every claim; never posts or shares results without approval."),
    ("executive-assistant", "Executive Assistant", "executive-assistant", None),
    ("analyst", "Analyst", "analyst", None),
    ("operations", "Operations", "operations", None),
    ("customer-support", "Support Triage", "support-triage", None),
    ("communications", "Communications", "communications", None),
]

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

def rebuild(cookie, tid, name, brief, before_ids, before_profiles):
    conv = "agent-setup-" + str(uuid.uuid4())
    text, err = chat_turn(cookie, conv, f"/create-agent {brief}", f"New {name} agent")
    if err: return None, err
    answered = 0
    for turn in range(1, 9):
        log(f"  [builder] turn {turn}: {text[:140]!r}")
        def fresh():
            return next((a for a in agents_recent(cookie) if a.get("id") not in before_ids), None)
        if fresh(): break
        if "?" in text:
            low = text.lower()
            ans = ("On demand - no schedule, UTC if needed." if any(k in low for k in ["timezone","schedule","cron","when"])
                   else "Output in chat, no email." if any(k in low for k in ["output","email","where"])
                   else "No credentials needed, skip credential setup." if any(k in low for k in ["account","credential","token","oauth","connection"])
                   else "Keep your suggested name." if any(k in low for k in ["name","slug"])
                   else "Yes, go ahead.")
            text, err = chat_turn(cookie, conv, ans, f"New {name} agent")
            answered += 1
            if err: return None, err
            continue
        time.sleep(20)
        if fresh(): break
        text, err = chat_turn(cookie, conv, "Please proceed and finish building it now.", f"New {name} agent")
        answered += 1
        if err: return None, err
    agent = None
    for _ in range(48):
        agent = next((a for a in agents_recent(cookie) if a.get("id") not in before_ids), None)
        if agent: break
        time.sleep(5)
    new_profiles = profiles() - before_profiles
    slug = next(iter(new_profiles), None)
    return agent, None if agent else "no agent after rebuild", slug

def create_and_wait_task(slug, label):
    task_text = f"Test task for {label}: produce a one-paragraph summary of what you do and one example output. Read-only."
    out = subprocess.run(HERMES + ["kanban", "create", task_text, "--assignee", slug, "--triage", "--json"],
                         capture_output=True, text=True, timeout=60)
    if out.returncode != 0:
        return None, f"create failed: {out.stderr[:250]}"
    try: task_id = json.loads(out.stdout).get("id")
    except Exception: task_id = None
    if not task_id:
        m = re.search(r'[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}', out.stdout)
        task_id = m.group(0) if m else None
    if not task_id: return None, f"no id: {out.stdout[:200]}"
    for _ in range(40):
        time.sleep(10)
        show = subprocess.run(HERMES + ["kanban", "show", task_id, "--json"], capture_output=True, text=True, timeout=40)
        if show.returncode != 0:
            return task_id, f"show err: {show.stderr[:150]}"
        try: task = json.loads(show.stdout)
        except Exception: return task_id, f"show unparsed"
        status = task.get("status")
        if status in ("done", "completed", "failed", "cancelled", "blocked"):
            return task_id, f"status={status} result={str(task.get('result'))[:220]}"
    return task_id, "timeout"

def main():
    if not EMAIL or not CONTAINER:
        raise SystemExit("Set VERIFY_EMAIL and VERIFY_CONTAINER before running this production verification.")
    log(f"login {EMAIL} ...")
    cookie = login(EMAIL)
    results = []
    existing = agents_recent(cookie)
    by_name = {a.get("name", "").strip().lower(): a for a in existing}
    for tid, name, slug, brief in AGENTS:
        log(f"=== {tid} ({name}) ===")
        agent = by_name.get(name.lower())
        if not agent:
            before_ids = {a.get("id") for a in agents_recent(cookie)}
            before_profiles = profiles()
            agent, err, newslug = rebuild(cookie, tid, name, brief, before_ids, before_profiles)
            if err or not agent:
                results.append((tid, "REBUILD_FAIL", err or "none", ""))
                log(f"  RESULT: REBUILD_FAIL {err}")
                continue
            slug = newslug or slug
            log(f"  rebuilt agent: {agent.get('name')} slug={slug}")
        else:
            log(f"  existing: {agent.get('name')} slug={slug}")
        task_id, task_result = create_and_wait_task(slug, name)
        log(f"  task {task_id}: {task_result}")
        results.append((tid, "OK" if task_id else "TASK_FAIL", f"slug={slug}", task_result or ""))
    log("\n===== SUMMARY =====")
    for tid, state, detail, task in results:
        log(f"{tid}: {state} | {detail} | {task}")

if __name__ == "__main__":
    main()
