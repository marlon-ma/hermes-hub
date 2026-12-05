"""Offline tests for the v2 loop. Fakes stand in for browser, model and helper."""
from __future__ import annotations

import unittest

import browser_pursue
from browser_observation import REDACTED, ObservationError
from browser_pursue import PursuitError, pursue
from v2_fixtures import control, page


def decision(operation, ref=None, value=None, label='', control_=None):
    return {
        'operation': operation, 'ref': ref, 'value': value, 'label': label,
        'control': control_ if control_ is not None else ({'ref': ref, 'name': label or 'Query'} if ref else None),
        'confidence': 0.9, 'target_confidence': 0.9,
        'usage': {'input_tokens': 100, 'output_tokens': 5},
    }


class Clock:
    """Monotonic fake so elapsed timings are deterministic."""

    def __init__(self):
        self.now = 0.0

    def __call__(self):
        self.now += 0.01
        return self.now


class Harness:
    """Records every call so a test can assert what the loop actually did."""

    def __init__(self, decisions, pages=None, execute_errors=None, text='typed'):
        self.decisions = list(decisions)
        self.pages = list(pages or [])
        self.execute_errors = dict(execute_errors or {})
        self.text = text
        self.executed = []
        self.text_calls = []

    def observe(self):
        return self.pages.pop(0) if self.pages else page()

    def decide(self, observation, goal, history):
        return self.decisions.pop(0) if self.decisions else decision('BLOCKED')

    def execute(self, action):
        index = len(self.executed)
        self.executed.append(action)
        error = self.execute_errors.pop(index, None)
        if error is not None:
            raise error
        return {'ok': True}

    def write_text(self, context):
        self.text_calls.append(context)
        return self.text

    def run(self, goal='goal', **options):
        return pursue(goal, observe=self.observe, decide=self.decide, execute=self.execute,
                      write_text=self.write_text, clock=Clock(), **options)


def moved(*urls):
    """Pages that differ on every observation, so nothing looks stuck."""
    return [page(url=f'https://example.test/{url}') for url in urls]


class OutcomeTest(unittest.TestCase):
    def test_done_is_reported_as_a_claim_and_never_as_verified(self):
        harness = Harness([decision('DONE')])
        result = harness.run()
        self.assertEqual(result['outcome'], 'done_claimed')
        self.assertFalse(result['verified'])
        self.assertEqual(harness.executed, [])

    def test_blocked_stops_without_executing(self):
        harness = Harness([decision('BLOCKED')])
        self.assertEqual(harness.run()['outcome'], 'blocked')
        self.assertEqual(harness.executed, [])

    def test_a_credential_dialog_stops_before_any_decision(self):
        harness = Harness([decision('CLICK', 'c2')],
                          pages=[page(dialogs=[{'kind': 'login_required', 'name': 'Sign in'}])])
        result = harness.run()
        self.assertEqual(result['outcome'], 'takeover_required')
        self.assertEqual(result['decisions'], 0)
        self.assertEqual(harness.executed, [])

    def test_step_budget_bounds_the_loop(self):
        harness = Harness([decision('CLICK', 'c2') for _ in range(50)], pages=moved(*range(60)))
        result = harness.run(max_steps=5)
        self.assertEqual(result['outcome'], 'step_budget')
        self.assertEqual(len(harness.executed), 5)

    def test_decision_budget_bounds_the_spend(self):
        harness = Harness([decision('CLICK', 'c2') for _ in range(50)], pages=moved(*range(60)))
        result = harness.run(max_steps=50, max_decisions=3)
        self.assertEqual(result['outcome'], 'decision_budget')
        self.assertEqual(result['decisions'], 3)

    def test_a_page_that_stops_responding_ends_the_run(self):
        # Same page back every time: three executed steps change nothing.
        harness = Harness([decision('CLICK', 'c2') for _ in range(10)])
        result = harness.run(max_steps=20)
        self.assertEqual(result['outcome'], 'stuck')
        self.assertEqual(len(harness.executed), browser_pursue.STUCK_STEPS)

    def test_repeated_waits_are_not_mistaken_for_a_stuck_page(self):
        harness = Harness([decision('WAIT') for _ in range(4)] + [decision('DONE')])
        self.assertEqual(harness.run(max_steps=20)['outcome'], 'done_claimed')

    def test_a_stale_step_between_unchanged_steps_does_not_reset_the_count(self):
        harness = Harness([decision('CLICK', 'c2') for _ in range(10)],
                          execute_errors={1: ObservationError('stale_observation', 'observe again')})
        result = harness.run(max_steps=20)
        self.assertEqual(result['outcome'], 'stuck')
        self.assertEqual([entry['status'] for entry in result['trace']],
                         ['executed', 'stale', 'executed', 'executed'])


class StaleTest(unittest.TestCase):
    def test_a_stale_execution_re_observes_and_never_replays(self):
        harness = Harness(
            [decision('CLICK', 'c2'), decision('CLICK', 'c2'), decision('DONE')],
            pages=[page(), *moved('b', 'c')],
            execute_errors={0: ObservationError('stale_observation', 'observe again')},
        )
        result = harness.run()
        self.assertEqual(result['outcome'], 'done_claimed')
        self.assertEqual(result['trace'][0]['status'], 'stale')
        # One failed attempt plus one fresh attempt: never the same decision twice.
        self.assertEqual(len(harness.executed), 2)

    def test_a_non_stale_execution_error_is_not_swallowed(self):
        harness = Harness([decision('CLICK', 'c2')],
                          execute_errors={0: ObservationError('target_obscured', 'covered')})
        with self.assertRaises(ObservationError):
            harness.run()


class TextHelperTest(unittest.TestCase):
    def test_typing_asks_the_helper_and_sends_its_value(self):
        harness = Harness([decision('TYPE_TEXT', 'c1'), decision('DONE')], pages=[page(), *moved('b', 'c')])
        harness.run()
        self.assertEqual(harness.executed[0]['args']['text'], 'typed')

    def test_typing_without_a_helper_executes_nothing(self):
        harness = Harness([decision('TYPE_TEXT', 'c1')])
        with self.assertRaises(PursuitError) as raised:
            pursue('goal', observe=harness.observe, decide=harness.decide, execute=harness.execute, clock=Clock())
        self.assertEqual(raised.exception.code, 'text_helper_unavailable')
        self.assertEqual(harness.executed, [])

    def test_an_empty_helper_value_is_never_typed(self):
        harness = Harness([decision('TYPE_TEXT', 'c1')], text='   ')
        with self.assertRaises(PursuitError) as raised:
            harness.run()
        self.assertEqual(raised.exception.code, 'text_helper_empty')
        self.assertEqual(harness.executed, [])

    def test_generated_text_survives_a_stale_retry_on_an_unchanged_field(self):
        # The same field on the same page: regenerating would pay twice for an
        # identical answer.
        harness = Harness(
            [decision('TYPE_TEXT', 'c1'), decision('TYPE_TEXT', 'c1'), decision('DONE')],
            pages=[page(), page(), *moved('b', 'c')],
            execute_errors={0: ObservationError('stale_observation', 'observe again')},
        )
        harness.run()
        self.assertEqual(len(harness.text_calls), 1)

    def test_a_changed_field_context_regenerates_the_text(self):
        other = control('c1', 'textbox', 'Different field', value='')
        harness = Harness(
            [decision('TYPE_TEXT', 'c1'), decision('TYPE_TEXT', 'c1', control_=other), decision('DONE')],
            pages=[page(), page(controls=[other]), *moved('b', 'c')],
            execute_errors={0: ObservationError('stale_observation', 'observe again')},
        )
        harness.run()
        self.assertEqual(len(harness.text_calls), 2)

    def test_a_secret_typed_into_a_sensitive_field_never_reaches_history_or_trace(self):
        secret = control('c1', 'textbox', 'Password', type='password', value=REDACTED, sensitive=True)
        seen_history = []

        def decide(observation, goal, history):
            seen_history.append([dict(entry) for entry in history])
            return harness.decide(observation, goal, history)

        harness = Harness([decision('TYPE_TEXT', 'c1', control_=secret), decision('DONE')],
                          pages=[page(controls=[secret]), *moved('b', 'c')], text='hunter2')
        result = pursue('goal', observe=harness.observe, decide=decide, execute=harness.execute,
                        write_text=harness.write_text, clock=Clock())
        # The browser still receives the real value; the records do not.
        self.assertEqual(harness.executed[0]['args']['text'], 'hunter2')
        self.assertEqual(result['trace'][0]['text'], REDACTED)
        self.assertNotIn('hunter2', repr(result))
        self.assertNotIn('hunter2', repr(seen_history))

    def test_the_helper_sees_the_field_and_goal_but_not_the_control_table(self):
        harness = Harness([decision('TYPE_TEXT', 'c1'), decision('DONE')], pages=[page(), *moved('b', 'c')])
        harness.run('find flights')
        context = harness.text_calls[0]
        self.assertEqual(context['goal'], 'find flights')
        self.assertEqual(context['field']['name'], 'Query')
        self.assertNotIn('controls', context)


class TraceTest(unittest.TestCase):
    def test_the_trace_records_every_decision_and_its_cost(self):
        harness = Harness([decision('CLICK', 'c2', label='Search'), decision('DONE')], pages=[page(), *moved('b', 'c')])
        result = harness.run()
        self.assertEqual(result['usage'], {'input_tokens': 200, 'output_tokens': 10, 'requests': 2})
        first = result['trace'][0]
        self.assertEqual((first['operation'], first['ref'], first['label']), ('CLICK', 'c2', 'Search'))
        self.assertTrue(first['page_changed'])
        self.assertGreater(result['elapsed_ms'], 0)

    def test_the_control_object_is_not_serialised_into_the_record(self):
        harness = Harness([decision('CLICK', 'c2'), decision('DONE')], pages=[page(), *moved('b', 'c')])
        result = harness.run()
        self.assertNotIn('control', result['trace'][0])

    def test_an_executed_step_that_changes_nothing_is_recorded_as_such(self):
        harness = Harness([decision('CLICK', 'c2'), decision('DONE')])
        self.assertFalse(harness.run()['trace'][0]['page_changed'])


if __name__ == '__main__':
    unittest.main()
