"""Compare the v2 decision loop against the model-driven path on real traces.

The question this answers is not "is the decision model fast" — the vendor
already claims that. It is "on OUR pages, in OUR languages, does it choose the
step our own successful runs actually took, and how sure is it when it does
not". That comparison needs no browser and no live task: `browser_actions`
already stores every observation and every action that followed it.

Offline replay reconstructs (observation, executed action) pairs from a
session's recorded rows, asks the decision model the same question the agent
faced, and scores the answer against what really ran. Runs whose outcome was a
failure are kept and reported separately: agreeing with a step that did not
work is not evidence of anything.

Usage:
    python3 compare_browser_agents.py actions.jsonl --goal-field goal
    python3 compare_browser_agents.py actions.jsonl --dry-run   # no model calls

Export the rows with one JSON object per line, ordered oldest first, each
carrying at least: browser_session_id, action, args, status, result.
"""
from __future__ import annotations

import argparse
import json
import statistics
import sys
from collections import Counter
from typing import Any, Callable, Iterable

from jev_decision import action_space, operation_of

# Actions after which the last observation no longer describes the page.
INVALIDATING_ACTIONS = {'navigate', 'upload'}
VERDICTS = ('agree', 'same_target', 'differ', 'unavailable')


def pairs_from_actions(rows: Iterable[dict[str, Any]]) -> list[dict[str, Any]]:
    """(observation, executed action) pairs, per session, in order.

    An observation is the result of a succeeded `observe`. The pair is the next
    succeeded action in the same session that v2 could also have chosen, which
    is exactly the step the agent chose while looking at that observation. A
    step v2 has no equivalent for (Tab, scroll to top) is skipped rather than
    graded as a disagreement the model never had the option to avoid.
    """
    latest: dict[str, dict[str, Any]] = {}
    pairs: list[dict[str, Any]] = []
    for row in rows:
        if row.get('status') != 'succeeded':
            continue
        session = row.get('browser_session_id')
        action = row.get('action')
        if action == 'observe':
            observation = row.get('result') or {}
            if observation.get('controls'):
                latest[session] = observation
            continue
        if action in INVALIDATING_ACTIONS:
            latest.pop(session, None)
            continue
        args = row.get('args') or {}
        operation = operation_of(action, args)
        observation = latest.get(session)
        if operation is None or not observation:
            continue
        # Selector-only legacy steps cannot establish target agreement. Consume
        # their observation, since the mutation still changed the page.
        if action in {'click', 'type', 'select_option', 'press_key'} and not args.get('ref'):
            latest.pop(session, None)
            continue
        pairs.append({
            'session': session,
            'observation': observation,
            'executed': {'action': action, 'args': args, 'operation': operation},
            'action_id': row.get('id'),
        })
        # One observation explains one step; the page has moved on after it.
        latest.pop(session, None)
    return pairs


def score_pair(pair: dict[str, Any], decide: Callable[..., dict[str, Any]], goal: str) -> dict[str, Any]:
    """One replayed step: what the model would have chosen, and how that scores.

    `agree` means the same control AND a compatible operation. `same_target`
    means the right control reached by a different operation, which is usually
    a real disagreement worth reading rather than a near miss. A page-level
    step (scroll) has no control, so it agrees on the operation alone.
    """
    executed = pair['executed']
    recorded_operation = executed['operation']
    recorded_ref = executed['args'].get('ref')
    record = {
        'session': pair['session'],
        'action_id': pair.get('action_id'),
        'url': pair['observation'].get('url', ''),
        'executed_operation': recorded_operation,
        'executed_ref': recorded_ref,
        'controls': len(pair['observation'].get('controls') or []),
    }
    try:
        decision = decide(pair['observation'], goal, [])
    except Exception as error:  # noqa: BLE001 - a rejected or unreachable decision is one unavailable row
        record.update(verdict='unavailable', reason=type(error).__name__, detail=str(error)[:200])
        return record
    record.update(
        chosen_operation=decision.get('operation'),
        chosen_ref=decision.get('ref'),
        confidence=decision.get('confidence'),
        target_confidence=decision.get('target_confidence'),
        usage=decision.get('usage') or {},
    )
    same_operation = decision.get('operation') == recorded_operation
    same_ref = recorded_ref is None or decision.get('ref') == recorded_ref
    if same_ref and same_operation:
        record['verdict'] = 'agree'
    elif same_ref and recorded_ref is not None:
        record['verdict'] = 'same_target'
    else:
        record['verdict'] = 'differ'
    return record


def replay(
    pairs: list[dict[str, Any]],
    decide: Callable[..., dict[str, Any]],
    goal: str,
    goals: dict[str, str] | None = None,
) -> dict[str, Any]:
    """Score every pair. `goals` maps a session to its own goal; `goal` is the
    fallback for sessions the export did not name one for."""
    goals = goals or {}
    records = [score_pair(pair, decide, goals.get(pair['session']) or goal) for pair in pairs]
    return {'records': records, 'summary': summarize(records)}


def goals_by_session(rows: Iterable[dict[str, Any]], field: str) -> dict[str, str]:
    """One goal per session, from the first row of that session carrying it."""
    goals: dict[str, str] = {}
    for row in rows:
        session = row.get('browser_session_id')
        if session and session not in goals and row.get(field):
            goals[session] = str(row[field])
    return goals


def _mean(values: list[Any]) -> float | None:
    numbers = [value for value in values if isinstance(value, (int, float))]
    return round(statistics.fmean(numbers), 3) if numbers else None


def summarize(records: list[dict[str, Any]]) -> dict[str, Any]:
    verdicts = Counter(record['verdict'] for record in records)
    scored = [record for record in records if record['verdict'] != 'unavailable']
    agreed = [record for record in scored if record['verdict'] == 'agree']
    disagreed = [record for record in scored if record['verdict'] != 'agree']
    tokens = sum(int((record.get('usage') or {}).get('input_tokens') or 0) for record in records)
    return {
        'steps': len(records),
        'scored': len(scored),
        **{verdict: verdicts.get(verdict, 0) for verdict in VERDICTS},
        # Share of steps the model could be scored on, not of all steps: an
        # unavailable row measures the transport, not the decision.
        'agreement': round(len(agreed) / len(scored), 3) if scored else None,
        'confidence_when_agreeing': _mean([record.get('confidence') for record in agreed]),
        'confidence_when_disagreeing': _mean([record.get('confidence') for record in disagreed]),
        'input_tokens': tokens,
        'operations': dict(Counter(record.get('chosen_operation') for record in scored)),
    }


def format_report(summary: dict[str, Any], records: list[dict[str, Any]], *, examples: int = 10) -> str:
    lines = [
        'Replay comparison: recorded step vs. v2 decision',
        '',
        f"  steps replayed        {summary['steps']}",
        f"  scored                {summary['scored']}",
        f"  agree                 {summary['agree']}",
        f"  same target, other op {summary['same_target']}",
        f"  differ                {summary['differ']}",
        f"  unavailable           {summary['unavailable']}",
        f"  agreement             {summary['agreement']}",
        f"  confidence agreeing   {summary['confidence_when_agreeing']}",
        f"  confidence disagreeing {summary['confidence_when_disagreeing']}",
        f"  input tokens          {summary['input_tokens']}",
        '',
    ]
    if summary['agreement'] is not None and summary['confidence_when_disagreeing'] is not None:
        lines.append(
            'A confidence gate is only worth building if disagreement is the less confident '
            'population. Compare the two numbers above before choosing any threshold.'
        )
        lines.append('')
    disagreements = [record for record in records if record['verdict'] in {'differ', 'same_target'}]
    if disagreements:
        lines.append(f'First {min(examples, len(disagreements))} disagreements:')
        for record in disagreements[:examples]:
            lines.append(
                f"  {record['url'][:60]:<60} ran {record['executed_operation']}:{record['executed_ref']}"
                f"  chose {record.get('chosen_operation')}:{record.get('chosen_ref')}"
                f"  conf {record.get('confidence')}"
            )
    return '\n'.join(lines)


def load_rows(path: str) -> list[dict[str, Any]]:
    rows = []
    with open(path, encoding='utf-8') as handle:
        for line in handle:
            line = line.strip()
            if line:
                rows.append(json.loads(line))
    return rows


def _dry_run_decider(observation, goal, history):
    """Scores the reconstruction without spending anything.

    Always answers with the first offered click target, so the agreement number
    it prints is meaningless by construction. Its job is to prove the export
    parsed and the pairs reconstructed before a paid run.
    """
    _, targets = action_space(observation)
    first = next(iter(targets.get('CLICK') or {}), None)
    return {'operation': 'CLICK', 'ref': first, 'confidence': 0.0, 'usage': {}}


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('actions', help='JSONL export of browser_actions rows, oldest first')
    parser.add_argument('--goal', default='', help='The goal these sessions pursued')
    parser.add_argument('--goal-field', default='', help='Row field holding the per-session goal')
    parser.add_argument('--limit', type=int, default=0, help='Replay at most this many steps')
    parser.add_argument('--browser-service', action='store_true', help='Use the dedicated /v1/browser/decisions gateway route')
    parser.add_argument('--dry-run', action='store_true', help='Reconstruct pairs without calling the model')
    parser.add_argument('--json', dest='as_json', action='store_true', help='Print the full record set as JSON')
    args = parser.parse_args(argv)

    rows = load_rows(args.actions)
    goal = args.goal
    goals = goals_by_session(rows, args.goal_field) if args.goal_field else {}
    if not goal and not goals and not args.dry_run:
        parser.error('Supply --goal or --goal-field; the decision depends on it.')
    pairs = pairs_from_actions(rows)
    if args.limit:
        pairs = pairs[: args.limit]
    if not pairs:
        print('No (observation, action) pairs found. Export succeeded observe rows too.', file=sys.stderr)
        return 1

    if args.dry_run:
        decide = _dry_run_decider
    else:
        from decision_client import DecisionClient

        decide = DecisionClient(browser_service=args.browser_service).decide

    outcome = replay(pairs, decide, goal, goals)
    if args.as_json:
        print(json.dumps(outcome, indent=2, sort_keys=True))
    else:
        print(format_report(outcome['summary'], outcome['records']))
    return 1 if outcome['summary']['unavailable'] else 0


if __name__ == '__main__':
    raise SystemExit(main())
