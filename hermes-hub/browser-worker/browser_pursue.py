"""The v2 loop: observe, decide, execute, repeat, inside one worker turn.

v1 spends one agent turn and one queued action per browser step. This loop
spends one decision request per step and stays inside the worker, so the goal
costs one queued action instead of one per interaction. What it must not buy
with that speed is a weaker guarantee, so every invariant the model-driven path
relies on is enforced here too:

  - a dialog that needs the owner stops the loop before any model call;
  - a decision is consumed once, before any mutation, so no retry re-executes;
  - a decision that no longer matches the observed page is discarded, never
    replayed against a newer one;
  - generated text is reused across a stale retry only when its whole context
    is unchanged;
  - DONE is a claim, not evidence. The caller still verifies the outcome.

Transport lives in the caller. `pursue` takes plain callables so the whole loop
runs offline against fakes.
"""
from __future__ import annotations

import time
from typing import Any, Callable

from browser_observation import REDACTED, ObservationError
from jev_decision import DecisionError, plan_action, takeover_dialog

# Consecutive executed steps that changed nothing before the page is called stuck.
STUCK_STEPS = 3
DEFAULT_MAX_STEPS = 40
# A decision that yields no action still costs a request, so the request budget
# is its own ceiling rather than a multiple of the step budget.
DEFAULT_MAX_DECISIONS = 60
HISTORY_KEYS = ('operation', 'ref', 'label', 'text', 'page_changed')


class PursuitError(RuntimeError):
    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code, self.message = code, message


def _field_context(goal: str, observation: dict[str, Any], control: dict[str, Any], history: list[dict[str, Any]]) -> dict[str, Any]:
    """Everything the text helper is allowed to see, and the reuse key."""
    return {
        'goal': goal,
        'field': {key: control.get(key) for key in ('name', 'role', 'value')},
        'page': {'title': observation.get('title', ''), 'url': observation.get('url', '')},
        'recent_actions': [
            {key: entry.get(key) for key in ('operation', 'label', 'text')} for entry in history[-6:]
        ],
    }


def pursue(
    goal: str,
    *,
    observe: Callable[[], dict[str, Any]],
    decide: Callable[[dict[str, Any], str, list[dict[str, Any]]], dict[str, Any]],
    execute: Callable[[dict[str, Any]], dict[str, Any]],
    write_text: Callable[[dict[str, Any]], str] | None = None,
    max_steps: int = DEFAULT_MAX_STEPS,
    max_decisions: int = DEFAULT_MAX_DECISIONS,
    clock: Callable[[], float] = time.monotonic,
    return_errors: bool = False,
) -> dict[str, Any]:
    """Pursue one goal in the current session and return a trace of what ran.

    The trace is the record the comparison harness reads and the evidence the
    owner sees: every decision, its probability, what executed, and whether the
    page changed. `outcome` is never a claim that the goal succeeded.
    """
    started = clock()
    history: list[dict[str, Any]] = []
    trace: list[dict[str, Any]] = []
    usage = {'input_tokens': 0, 'output_tokens': 0, 'requests': 0}
    pending_text: tuple[dict[str, Any], str] | None = None
    observation = observe()

    def finish(outcome: str) -> dict[str, Any]:
        return {
            'outcome': outcome,
            'goal': goal,
            'steps': len(trace),
            'decisions': usage['requests'],
            'trace': trace,
            'usage': usage,
            'elapsed_ms': round((clock() - started) * 1000),
            'final': {'url': observation.get('url', ''), 'title': observation.get('title', '')},
            # v2 claims nothing about the goal. Verification is the caller's.
            'verified': False,
        }

    try:
        while len(trace) < max_steps:
            blocking = takeover_dialog(observation)
            if blocking is not None:
                trace.append({'step': len(trace) + 1, 'operation': 'TAKEOVER',
                              'dialog': blocking.get('kind'), 'label': blocking.get('name', ''),
                              'status': 'stopped', 'url': observation.get('url', '')})
                return finish('takeover_required')
            if usage['requests'] >= max_decisions:
                return finish('decision_budget')

            decision_started = clock()
            try:
                decision = decide(observation, goal, history)
                action = plan_action(decision, observation)
            except DecisionError as error:
                raise PursuitError('decision_rejected', str(error)) from error
            decision_ms = round((clock() - decision_started) * 1000)
            for key in ('input_tokens', 'output_tokens'):
                usage[key] += int((decision.get('usage') or {}).get(key) or 0)
            usage['requests'] += 1
            if action is None:
                return finish('done_claimed' if decision['operation'] == 'DONE' else 'blocked')

            # Consume the decision here, before any mutation or text call. Anything
            # below that fails re-observes and decides again; it never replays this.
            control = decision.get('control') or {}
            entry = {
                'step': len(trace) + 1,
                'operation': decision['operation'],
                'ref': decision.get('ref'),
                'label': decision.get('label') or '',
                'confidence': decision.get('confidence'),
                'target_confidence': decision.get('target_confidence'),
                'decision_ms': decision_ms,
                'text': None,
                'text_ms': 0,
                'url': observation.get('url', ''),
            }
            try:
                if action['action'] == 'type':
                    if write_text is None:
                        raise PursuitError('text_helper_unavailable',
                                           'Typing needs a text helper; no value is guessed by the executor.')
                    context = _field_context(goal, observation, control, history)
                    if pending_text is not None and pending_text[0] == context:
                        text = pending_text[1]
                    else:
                        text_started = clock()
                        text = write_text(context)
                        entry['text_ms'] = round((clock() - text_started) * 1000)
                        pending_text = (context, text)
                    if not isinstance(text, str) or not text.strip():
                        raise PursuitError('text_helper_empty', 'The text helper returned no value; nothing was typed.')
                    action = {**action, 'args': {**action['args'], 'text': text}}
                    # The browser gets the real value. What was typed into a field the
                    # observation redacts must not outlive the action: not in the
                    # history the model reads, not in the trace the owner keeps.
                    entry['text'] = REDACTED if control.get('sensitive') else text
                execute_started = clock()
                execute(action)
                entry['execute_ms'] = round((clock() - execute_started) * 1000)
                pending_text = None
            except ObservationError as error:
                if error.code != 'stale_observation':
                    raise
                # The page moved under the decision. Re-read it and decide again.
                entry.update(status='stale', execute_ms=0)
                trace.append(entry)
                observation = observe()
                continue

            entry['status'] = 'executed'
            trace.append(entry)
            previous = observation
            observation = observe()
            # snapshot_id is fresh on every observation, so it cannot report change.
            # Navigation or a different set of controls can.
            entry['page_changed'] = (
                observation.get('url') != previous.get('url')
                or observation.get('controls') != previous.get('controls')
            )
            entry['result_url'] = observation.get('url', '')
            history.append({key: entry[key] for key in HISTORY_KEYS})
            if _stuck(trace):
                return finish('stuck')
        return finish('step_budget')
    except Exception as error:
        if not return_errors:
            raise
        result = finish('interrupted')
        result['error_code'] = getattr(error, 'code', 'execution_failed')
        # Third-party exceptions may include page content or request details.
        result['error_message'] = ('The run stopped; earlier steps may have executed. '
                                   'Inspect the trace and a fresh observation before continuing.')
        return result


def _stuck(trace: list[dict[str, Any]]) -> bool:
    """The last STUCK_STEPS executed non-wait steps all changed nothing.

    A WAIT is excluded because not changing the page is what a WAIT does.
    """
    seen = 0
    for entry in reversed(trace):
        if entry.get('status') != 'executed':
            continue
        if entry.get('page_changed') is not False or entry['operation'] == 'WAIT':
            return False
        seen += 1
        if seen == STUCK_STEPS:
            return True
    return False
