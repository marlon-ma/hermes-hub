#!/usr/bin/env python3
"""Renew browser credentials for one explicitly bound personal runtime.

Use from a non-overlapping host oneshot timer as the rootless Docker owner.
Unlike full profile synchronization, this never copies shared provider secrets
or changes platform/security settings. The signing key must already exist.
"""
from __future__ import annotations

import argparse
from dataclasses import dataclass
import json
from pathlib import Path
import re
import subprocess
import time

from browser_context import context_key_path, issue_context_token, load_signing_key
from profile_multiplex_sync import browser_context_script

DOCKER = '/usr/bin/docker'
PYTHON = '/opt/hermes/.venv/bin/python3'
LIST_PROFILES = r'''
import json,re
from pathlib import Path
from hermes_cli.profiles import named_profile_is_deleted
root=Path('/opt/data/profiles')
names=['default']
for entry in sorted(root.iterdir()) if root.is_dir() else []:
    if entry.is_symlink() or not entry.is_dir() or entry.name=='default':continue
    if re.fullmatch(r'[a-z0-9][a-z0-9-]{0,63}',entry.name) and not named_profile_is_deleted(entry.name):
        names.append(entry.name)
print(json.dumps(names))
'''


@dataclass(frozen=True)
class Settings:
    runtime_id: str
    container: str
    targets: Path
    runtime_root: Path


def renew_target(settings: Settings, *, runner=subprocess.run, now=None):
    target = json.loads(settings.targets.read_text())[settings.runtime_id]
    if target.get('container_ref') != settings.container or target.get('workspace_mode') != 'personal':
        raise RuntimeError('Approved runtime identity changed')

    def inside(script, timeout):
        result = runner([DOCKER, 'exec', '-i', '--user', '10000:10000',
                         '--env', 'HERMES_HOME=/opt/data', settings.container, PYTHON, '-'],
                        input=script, capture_output=True, text=True, timeout=timeout)
        if result.returncode:
            raise RuntimeError('Scoped browser credential command failed')
        return json.loads(result.stdout.strip().splitlines()[-1])

    names = inside(LIST_PROFILES, 30)
    if (not isinstance(names, list) or not names
            or any(not isinstance(name, str) or not re.fullmatch(r'[a-z0-9][a-z0-9-]{0,63}', name) for name in names)
            or len(names) != len(set(names))):
        raise RuntimeError('Invalid profile listing')
    key = load_signing_key(context_key_path(settings.runtime_id, settings.runtime_root))
    issued = int(time.time() if now is None else now) // 86400 * 86400
    tokens = {name: issue_context_token(key, settings.runtime_id, name, now=issued) for name in names}
    outcome = inside(browser_context_script(tokens), 60)
    if not isinstance(outcome, dict) or outcome.get('errors'):
        raise RuntimeError('Scoped browser credential sync failed')
    return {'runtime_id': settings.runtime_id, 'profiles': len(names),
            'changed': len(outcome.get('changed', [])), 'status': 'renewed'}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--runtime-id', required=True)
    parser.add_argument('--container', required=True)
    parser.add_argument('--targets', type=Path, default=Path('/home/hermes/.config/hermes-hub/runtime-targets.json'))
    parser.add_argument('--runtime-root', type=Path, default=Path('/home/hermes/runtimes'))
    args = parser.parse_args()
    try:
        result = renew_target(Settings(args.runtime_id, args.container, args.targets, args.runtime_root))
    except Exception as error:
        # Exceptions and command outputs may contain private profile values.
        print(json.dumps({'runtime_id': args.runtime_id, 'status': 'failed', 'error_type': type(error).__name__}), flush=True)
        return 1
    print(json.dumps(result), flush=True)
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
