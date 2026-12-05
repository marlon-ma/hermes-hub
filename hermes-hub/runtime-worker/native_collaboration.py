"""Bounded adapters for Hermes' native collaboration, never a scheduler."""
from __future__ import annotations
import re
from typing import Any
from native_scope import ProfileScope


def swarm_arguments(payload: dict[str, Any], authorized: set[str]) -> list[str]:
    title = payload.get('title')
    if not isinstance(title, str) or not title.strip() or len(title) > 4000:
        raise ValueError('Provide a goal of at most 4000 characters')
    workers = payload.get('workers')
    if not isinstance(workers, list) or not 1 <= len(workers) <= 8:
        raise ValueError('Choose between one and eight workers')

    def profile(value: Any) -> str:
        name = ProfileScope(value).name
        if name not in authorized:
            raise PermissionError('Agent is not authorized and actively registered')
        return name

    args = ['swarm']
    for worker in workers:
        if not isinstance(worker, dict): raise ValueError('Invalid worker')
        name = profile(worker.get('profile'))
        task = worker.get('title')
        if not isinstance(task, str) or not task.strip() or len(task) > 300 or any(c in task for c in ':\r\n'):
            raise ValueError('Worker task must be one line without a colon')
        skills = worker.get('skills', [])
        if not isinstance(skills, list) or len(skills) > 8 or any(not isinstance(s, str) or not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_/-]{0,127}', s) for s in skills):
            raise ValueError('Invalid worker skills')
        specification = f'{name}:{task.strip()}'
        if skills: specification += ':' + ','.join(skills)
        args += ['--worker', specification]
    args += ['--verifier', profile(payload.get('verifier')),
             '--synthesizer', profile(payload.get('synthesizer'))]
    key = payload.get('idempotency_key')
    if not isinstance(key, str) or not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}', key):
        raise ValueError('Provide a stable request identifier')
    return [*args, '--created-by', 'default', '--idempotency-key', key,
            '--json', '--', title.strip()]


def swarm_progress(topology: dict[str, Any], statuses: dict[str, str]) -> dict[str, Any]:
    """A view over native card states; the synthetic planning root is excluded."""
    workers = topology.get('worker_ids')
    if not isinstance(workers, list) or not workers or any(not isinstance(i, str) for i in workers):
        raise ValueError('Invalid native topology')
    identifiers = list(dict.fromkeys([*workers, topology.get('verifier_id'), topology.get('synthesizer_id')]))
    if any(not isinstance(i, str) or not i for i in identifiers):
        raise ValueError('Incomplete native topology')
    missing = [i for i in identifiers if i not in statuses]
    completed = sum(statuses.get(i) == 'done' for i in identifiers)
    return {'complete': not missing and completed == len(identifiers),
            'completed': completed, 'total': len(identifiers), 'missing': missing}
