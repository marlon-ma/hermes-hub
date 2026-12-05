"""Bounded recovery receipts. Task contents and credentials never enter this store."""
from __future__ import annotations

import fcntl
import hashlib
import json
import os
import pathlib
import re
import tempfile


class RecoveryDeferred(RuntimeError):
    """Admission changed before any native execution was attempted."""


class CapabilityRecovery:
    MAX_ATTEMPTS = 3

    def __init__(self, directory: pathlib.Path):
        self.directory = directory

    def consider(self, scope, task, probe, resume):
        if (task.get('status') not in {'blocked', 'triage'} or task.get('block_kind') != 'capability'
                or task.get('current_run_id') is not None or not task.get('assignee')
                or not isinstance(task.get('blocked_at'), (int, float))
                or not task.get('block_id')):
            return 'ineligible'
        report = probe()  # Includes current roster authorization; failures cannot reserve/retry.
        fingerprint = report.get('fingerprint', '')
        if not re.fullmatch('[a-f0-9]{64}', fingerprint):
            raise ValueError('Missing capability fingerprint')
        self.directory.mkdir(mode=0o700, parents=True, exist_ok=True)
        if self.directory.is_symlink():
            raise ValueError('Unsafe recovery directory')
        key = hashlib.sha256((scope + '/' + task['id']).encode()).hexdigest()
        path = self.directory / (key + '.json')
        lock = os.open(self.directory / (key + '.lock'), os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
        try:
            fcntl.flock(lock, fcntl.LOCK_EX)
            if path.is_symlink():
                raise ValueError('Unsafe recovery receipt')
            state = json.loads(path.read_text()) if path.exists() else {'attempts': []}
            attempts = state['attempts']
            if not isinstance(attempts, list):
                raise ValueError('Invalid recovery receipt')
            before = json.loads(json.dumps(state))
            observation = state.get('observation', {})
            ready = report.get('ready') is True and not report.get('missing_skills')
            newly_ready = observation.get('block_id') == task['block_id'] and observation.get('ready') is False
            state['observation'] = {'block_id': task['block_id'], 'ready': ready}
            if not ready:
                decision = 'not_ready'
            elif fingerprint in attempts:
                decision = 'already_attempted'
            elif len(attempts) >= self.MAX_ATTEMPTS:
                decision = 'budget_exhausted'
            elif not newly_ready and report.get('changed_at', 0) <= task['blocked_at']:
                decision = 'unchanged'
            else:
                decision = 'resumed'
                attempts.append(fingerprint)
            # Reserve BEFORE a possibly uncertain native transition. A crash cannot replay it.
            self._store(path, state)
            if decision == 'resumed':
                try:
                    resume()  # Adapter rechecks deployment/authorization before native execution.
                except RecoveryDeferred:
                    self._store(path, before)
                    return 'deferred'
            return decision
        finally:
            os.close(lock)


    def _store(self, path, state):
        fd, tmp = tempfile.mkstemp(dir=self.directory, prefix='.recovery-')
        try:
            with os.fdopen(fd, 'w') as stream:
                json.dump(state, stream, sort_keys=True)
                stream.flush(); os.fsync(stream.fileno())
            os.replace(tmp, path)
            directory_fd = os.open(self.directory, os.O_RDONLY | os.O_DIRECTORY)
            try: os.fsync(directory_fd)
            finally: os.close(directory_fd)
        finally:
            if os.path.exists(tmp): os.unlink(tmp)


def recovery_task(detail):
    if not isinstance(detail, dict) or not isinstance(detail.get('task'), dict):
        return None
    raw = detail['task']
    skills = raw.get('skills') or []
    if isinstance(skills, str): skills = json.loads(skills)
    if not isinstance(skills, list) or any(not isinstance(s,str) or not re.fullmatch(r'[A-Za-z0-9_-]{1,128}',s) for s in skills):
        raise ValueError('Invalid pinned skills')
    for event in reversed(detail.get('events') or []):
        if event.get('kind') == 'unblocked': return None
        if event.get('kind') not in {'blocked', 'block_loop_detected'}: continue
        payload = event.get('payload') or {}
        if isinstance(payload,str): payload=json.loads(payload)
        return {key:raw.get(key) for key in ('id','status','assignee','current_run_id')} | {
            'block_kind':payload.get('kind'), 'blocked_at':event.get('created_at'),
            'block_id':event.get('id') or event.get('created_at'), 'skills':skills}
    return None


# Executed read-only as the runtime user, in a fresh process with profile scope.
CAPABILITY_PROBE_SCRIPT = r'''
import contextlib, hashlib, importlib.util, io, json, pathlib, sys
sys.path.insert(0, '/opt/hermes')
profile, required = sys.argv[1], json.loads(sys.argv[2])
root = pathlib.Path('/opt/data')
home = root if profile == 'default' else root / 'profiles' / profile
helper = root / '.hub/ensure-agent-reach.py'
spec = importlib.util.spec_from_file_location('capability_probe_helper', helper)
module = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = module
with contextlib.redirect_stdout(io.StringIO()):
    spec.loader.exec_module(module)
    report = module.verify_profile_tools(root, profile, ['terminal','file','cronjob','skills','kanban'])
    from hermes_constants import set_hermes_home_override, reset_hermes_home_override
    token = set_hermes_home_override(str(home))
    try:
        from tools.skills_tool import _find_all_skills
        from hermes_cli.config import load_config
        config = load_config()
        names = {s['name'] for s in _find_all_skills(skip_disabled=True)}
    finally:
        reset_hermes_home_override(token)
missing = sorted(set(required) - names)
files = [home / 'config.yaml', helper]
# Fingerprint the same local/external skill packages discoverable by this profile.
for directory in [home / 'skills', *[pathlib.Path(p) for p in config.get('skills',{}).get('external_dirs',[])]]:
    if directory.is_symlink(): continue
    files.extend(p for p in directory.rglob('SKILL.md') if not p.is_symlink())
digest = hashlib.sha256()
changed_at = 0
for path in sorted(set(files)):
    data = path.read_bytes()
    digest.update(str(path).encode()); digest.update(hashlib.sha256(data).digest())
    changed_at = max(changed_at, path.stat().st_mtime)
digest.update(json.dumps({'tools':report['capabilities'], 'skills':sorted(names)},sort_keys=True).encode())
print(json.dumps({'ready':report['ready'] and not missing, 'missing_skills':missing,
                  'fingerprint':digest.hexdigest(), 'changed_at':changed_at}))
'''


RESUME_SCRIPT = r'''
import json, sqlite3, sys
sys.path.insert(0, '/opt/hermes')
from hermes_cli import kanban_db as native
path, expected = sys.argv[1], json.loads(sys.argv[2])
class GuardedConnection(sqlite3.Connection):
    armed = True
    def execute(self, sql, parameters=()):
        result = super().execute(sql, parameters)
        if self.armed and sql.strip().upper() == 'BEGIN IMMEDIATE':
            row = super().execute('SELECT id,status,assignee,current_run_id,skills FROM tasks WHERE id=?',(expected['id'],)).fetchone()
            event = super().execute("SELECT id,kind,payload FROM task_events WHERE task_id=? AND kind IN ('blocked','block_loop_detected','unblocked') ORDER BY id DESC LIMIT 1",(expected['id'],)).fetchone()
            valid = row is not None and all(row[k] == expected.get(k) for k in ('id','status','assignee','current_run_id'))
            valid = valid and json.loads(row['skills'] or '[]') == expected.get('skills', [])
            valid = valid and event is not None and event['id'] == expected['block_id'] and event['kind'] != 'unblocked'
            valid = valid and json.loads(event['payload'] or '{}').get('kind') == 'capability'
            if not valid:
                super().execute('ROLLBACK')
                raise RuntimeError('Task changed after capability verification; no automatic transition')
            self.armed = False
        return result
conn = sqlite3.connect('file:' + path + '?mode=rw', uri=True, isolation_level=None, factory=GuardedConnection)
conn.row_factory = sqlite3.Row
try:
    native.add_comment(conn,expected['id'],author='system-recovery',body='System recovery verified a capability change and all pinned skills. Attempting to resume the existing authorized task; the next lifecycle event records whether the transition succeeded. Completion still requires inspecting actual output. No user reply is required.')
    conn.armed = True  # Guard the transition; allow native post-commit dependency recomputation.
    if expected['status'] == 'triage':
        ok = native.specify_triage_task(conn,expected['id'],author='system-recovery')
    else:
        ok = native.unblock_task(conn,expected['id'])
    if not ok: raise RuntimeError('Native recovery transition was refused')
    print(json.dumps({'resumed':True}))
finally:
    conn.close()
'''
