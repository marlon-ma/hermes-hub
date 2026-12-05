"""Offline tests for the replay comparison. No model calls, no browser."""
from __future__ import annotations

import io
import json
import unittest
from unittest import mock
from contextlib import redirect_stdout

import compare_browser_agents as compare
from decision_client import DecisionUnavailable
from v2_fixtures import page


def row(action, *, session='s1', status='succeeded', args=None, result=None, identifier=None, **extra):
    return {'id': identifier, 'browser_session_id': session, 'action': action,
            'status': status, 'args': args or {}, 'result': result, **extra}


def pair(action='click', ref='c2', operation='CLICK', observation=None):
    return {'session': 's1', 'observation': observation or page(), 'action_id': 'a1',
            'executed': {'action': action, 'args': {'ref': ref} if ref else {}, 'operation': operation}}


def decider(operation, ref, confidence=0.8):
    def decide(_observation, _goal, _history):
        return {'operation': operation, 'ref': ref, 'confidence': confidence,
                'target_confidence': confidence, 'usage': {'input_tokens': 500}}
    return decide


class PairReconstructionTest(unittest.TestCase):
    def test_an_observation_is_paired_with_the_step_that_followed_it(self):
        rows = [row('observe', result=page()), row('click', args={'ref': 'c2', 'snapshot_id': 'snap-1'}, identifier='a1')]
        pairs = compare.pairs_from_actions(rows)
        self.assertEqual(len(pairs), 1)
        self.assertEqual(pairs[0]['executed'],
                         {'action': 'click', 'args': {'ref': 'c2', 'snapshot_id': 'snap-1'}, 'operation': 'CLICK'})
        self.assertEqual(pairs[0]['action_id'], 'a1')

    def test_selector_only_actions_are_not_scored_as_target_wildcards(self):
        rows = [row('observe', result=page()), row('click', args={'selector': 'button'})]
        self.assertEqual(compare.pairs_from_actions(rows), [])

    def test_unscorable_mutation_consumes_its_observation(self):
        rows = [row('observe', result=page()), row('click', args={'selector': 'button'}),
                row('click', args={'ref': 'c2'})]
        self.assertEqual(compare.pairs_from_actions(rows), [])

    def test_one_observation_explains_only_one_step(self):
        # After a step the page has moved; the second action was decided against
        # an observation this export does not contain.
        rows = [row('observe', result=page()), row('click', args={'ref': 'c2'}), row('click', args={'ref': 'c1'})]
        self.assertEqual(len(compare.pairs_from_actions(rows)), 1)

    def test_sessions_do_not_borrow_each_other_observations(self):
        rows = [row('observe', session='s1', result=page()), row('click', session='s2', args={'ref': 'c2'})]
        self.assertEqual(compare.pairs_from_actions(rows), [])

    def test_failed_rows_are_not_treated_as_evidence(self):
        rows = [row('observe', result=page()), row('click', status='failed', args={'ref': 'c2'})]
        self.assertEqual(compare.pairs_from_actions(rows), [])

    def test_untargeted_actions_are_not_replayed(self):
        rows = [row('observe', result=page()), row('screenshot'), row('extract')]
        self.assertEqual(compare.pairs_from_actions(rows), [])

    def test_navigation_discards_the_observation_it_left_behind(self):
        # The click happened on the page navigate() loaded, not the one observed.
        rows = [row('observe', result=page('https://a.test/')), row('navigate', args={'url': 'https://b.test/'}),
                row('click', args={'selector': 'button'})]
        self.assertEqual(compare.pairs_from_actions(rows), [])

    def test_a_scroll_is_paired_with_its_direction(self):
        rows = [row('observe', result=page()), row('scroll', args={'direction': 'up'})]
        self.assertEqual(compare.pairs_from_actions(rows)[0]['executed']['operation'], 'SCROLL_UP')

    def test_a_key_v2_cannot_press_is_skipped_rather_than_graded(self):
        rows = [row('observe', result=page()), row('press_key', args={'ref': 'c1', 'key': 'Tab'}),
                row('observe', result=page()), row('press_key', args={'ref': 'c1', 'key': 'Enter'})]
        pairs = compare.pairs_from_actions(rows)
        self.assertEqual([p['executed']['operation'] for p in pairs], ['PRESS_ENTER'])


class ScoringTest(unittest.TestCase):
    def test_same_control_and_operation_agrees(self):
        self.assertEqual(compare.score_pair(pair(), decider('CLICK', 'c2'), 'goal')['verdict'], 'agree')

    def test_same_control_by_another_operation_is_its_own_verdict(self):
        self.assertEqual(compare.score_pair(pair(), decider('TYPE_TEXT', 'c2'), 'goal')['verdict'], 'same_target')

    def test_a_different_control_differs(self):
        self.assertEqual(compare.score_pair(pair(), decider('CLICK', 'c1'), 'goal')['verdict'], 'differ')

    def test_a_page_level_step_agrees_on_the_operation_alone(self):
        scroll = pair('scroll', None, 'SCROLL_DOWN')
        self.assertEqual(compare.score_pair(scroll, decider('SCROLL_DOWN', None), 'goal')['verdict'], 'agree')
        self.assertEqual(compare.score_pair(scroll, decider('SCROLL_UP', None), 'goal')['verdict'], 'differ')

    def test_a_rejected_or_unreachable_decision_is_unavailable_not_a_disagreement(self):
        def broken(*_args):
            raise DecisionUnavailable('upstream down')
        record = compare.score_pair(pair(), broken, 'goal')
        self.assertEqual((record['verdict'], record['reason']), ('unavailable', 'DecisionUnavailable'))


class SummaryTest(unittest.TestCase):
    def records(self):
        return [
            {'verdict': 'agree', 'confidence': 0.9, 'chosen_operation': 'CLICK', 'usage': {'input_tokens': 100}},
            {'verdict': 'agree', 'confidence': 0.8, 'chosen_operation': 'CLICK', 'usage': {'input_tokens': 100}},
            {'verdict': 'differ', 'confidence': 0.4, 'chosen_operation': 'WAIT', 'usage': {'input_tokens': 100}},
            {'verdict': 'unavailable', 'reason': 'DecisionUnavailable'},
        ]

    def test_agreement_is_measured_over_scored_steps_only(self):
        # The unavailable row measures transport, not judgement, so counting it
        # as a disagreement would blame the model for an outage.
        summary = compare.summarize(self.records())
        self.assertEqual((summary['steps'], summary['scored']), (4, 3))
        self.assertEqual(summary['agreement'], round(2 / 3, 3))

    def test_confidence_is_split_by_verdict_so_a_gate_can_be_judged(self):
        summary = compare.summarize(self.records())
        self.assertEqual((summary['confidence_when_agreeing'], summary['confidence_when_disagreeing']), (0.85, 0.4))

    def test_tokens_are_totalled_for_a_cost_estimate(self):
        self.assertEqual(compare.summarize(self.records())['input_tokens'], 300)

    def test_an_empty_replay_reports_no_agreement_rather_than_zero(self):
        self.assertIsNone(compare.summarize([])['agreement'])


class PerSessionGoalTest(unittest.TestCase):
    def test_each_session_is_replayed_against_its_own_goal(self):
        rows = [
            row('observe', session='s1', result=page(), goal='book a flight'), row('click', session='s1', args={'ref': 'c2'}),
            row('observe', session='s2', result=page(), goal='cancel order'), row('click', session='s2', args={'ref': 'c2'}),
        ]
        goals = compare.goals_by_session(rows, 'goal')
        self.assertEqual(goals, {'s1': 'book a flight', 's2': 'cancel order'})
        asked = []

        def decide(_observation, goal, _history):
            asked.append(goal)
            return {'operation': 'CLICK', 'ref': 'c2', 'confidence': 0.9, 'usage': {}}

        compare.replay(compare.pairs_from_actions(rows), decide, '', goals)
        self.assertEqual(asked, ['book a flight', 'cancel order'])


class ReportTest(unittest.TestCase):
    def test_the_report_names_every_verdict_and_lists_disagreements(self):
        records = [
            {'verdict': 'agree', 'confidence': 0.9, 'chosen_operation': 'CLICK', 'usage': {}},
            {'verdict': 'differ', 'confidence': 0.3, 'chosen_operation': 'WAIT', 'chosen_ref': 'c1',
             'executed_operation': 'CLICK', 'executed_ref': 'c2', 'url': 'https://example.test/', 'usage': {}},
        ]
        text = compare.format_report(compare.summarize(records), records)
        self.assertIn('agreement', text)
        self.assertIn('disagreements', text)
        self.assertIn('https://example.test/', text)


class GatewayRouteTest(unittest.TestCase):
    def test_replay_can_use_dedicated_browser_service_credentials(self):
        rows = [row('observe', result=page()), row('click', args={'ref': 'c2'})]
        with mock.patch.object(compare, 'load_rows', return_value=rows), \
             mock.patch('decision_client.DecisionClient') as client, redirect_stdout(io.StringIO()):
            client.return_value.decide.side_effect = decider('CLICK', 'c2')
            code = compare.main(['unused.jsonl', '--goal', 'Open item', '--browser-service'])
        self.assertEqual(code, 0)
        client.assert_called_once_with(browser_service=True)

    def test_unavailable_decisions_return_failure_and_keep_the_report(self):
        rows = [row('observe', result=page()), row('click', args={'ref': 'c2'})]
        output = io.StringIO()
        with mock.patch.object(compare, 'load_rows', return_value=rows), \
             mock.patch('decision_client.DecisionClient') as client, redirect_stdout(output):
            client.return_value.decide.side_effect = DecisionUnavailable('offline')
            code = compare.main(['unused.jsonl', '--goal', 'Open item', '--json'])
        self.assertEqual(code, 1)
        self.assertEqual(json.loads(output.getvalue())['summary']['unavailable'], 1)


class DryRunTest(unittest.TestCase):
    def test_dry_run_reconstructs_pairs_without_calling_a_model(self):
        rows = [row('observe', result=page()), row('click', args={'ref': 'c2'})]
        path = '/tmp/compare-dry-run.jsonl'
        with open(path, 'w', encoding='utf-8') as handle:
            handle.write('\n'.join(json.dumps(item) for item in rows) + '\n')
        output = io.StringIO()
        with redirect_stdout(output):
            code = compare.main([path, '--dry-run'])
        self.assertEqual(code, 0)
        self.assertIn('steps replayed        1', output.getvalue())


if __name__ == '__main__':
    unittest.main()
