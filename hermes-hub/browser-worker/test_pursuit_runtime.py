import unittest
from unittest import mock
import json

from browser_observation import ObservationError
import pursuit_runtime as runtime
from test_browser_pursue import decision
from v2_fixtures import page


class PursuitRuntimeTests(unittest.TestCase):
    def test_rejects_unbounded_or_invalid_arguments(self):
        for args in ({}, {'goal': 'x', 'max_steps': 0}, {'goal': 'x', 'max_steps': 41},
                     {'goal': 'x', 'max_steps': True}, {'goal': 'x', 'max_steps': 1.5},
                     {'goal': 'x', 'unknown': 1}, {'goal': ' '}, {'goal': 'x'*8001}):
            with self.subTest(args=args), self.assertRaises(ObservationError):
                runtime.validate_args(args)

    def test_defaults_are_bounded(self):
        self.assertEqual(runtime.validate_args({'goal': ' x '}), ('x', 15))

    def test_rechecks_before_mutation_after_model_returns(self):
        checks = []
        calls = []
        def guard():
            checks.append(1)
            if len(checks) == 3:
                raise ObservationError('session_not_running', 'Owner took over')
        def dispatch(action):
            calls.append(action['action'])
            return page()
        with mock.patch.object(runtime, 'DecisionClient') as client:
            client.return_value.decide.return_value = decision('CLICK', 'c2')
            result = runtime.run_pursuit({'goal': 'x'}, dispatch=dispatch, guard=guard)
            self.assertEqual(result['error_code'], 'session_not_running')
        self.assertNotIn('click', calls)

    def test_runs_through_existing_dispatch_and_returns_evidence(self):
        calls = []
        def dispatch(action):
            calls.append(action['action'])
            return page() if action['action'] == 'observe' else {'ok': True}
        with mock.patch.object(runtime, 'DecisionClient') as client:
            client.return_value.decide.side_effect = [decision('CLICK', 'c2'), decision('DONE')]
            result = runtime.run_pursuit({'goal': 'x'}, dispatch=dispatch, guard=lambda: None)
        self.assertEqual(calls, ['observe', 'click', 'observe'])
        self.assertEqual(result['outcome'], 'done_claimed')
        self.assertFalse(result['verified'])
        self.assertIn('controls', result['observation'])

    def test_text_client_uses_gateway_and_rejects_empty_response(self):
        from text_client import TextClient
        response = mock.MagicMock()
        response.__enter__.return_value.read.return_value = json.dumps({'choices':[{'message':{'content':'hello'}}]}).encode()
        opener = mock.Mock(return_value=response)
        client = TextClient('http://localhost:8787', 'runtime-token', model='text-model', opener=opener)
        self.assertEqual(client.write_text({'goal':'hello'}), 'hello')
        req = opener.call_args.args[0]
        self.assertEqual(req.full_url, 'http://localhost:8787/v1/browser/text')
        self.assertEqual(req.get_header('Authorization'), 'Bearer runtime-token')
        response.__enter__.return_value.read.return_value = b'{"choices": []}'
        with self.assertRaises(ObservationError):
            client.write_text({})

class WorkerWiringTests(unittest.TestCase):
    def test_both_dispatchers_route_pursue_to_guarded_loop(self):
        from test_browser_worker import RecordingWorker, make_session
        from test_local_chrome_runner import RecordingRunner, make_session as local_session
        for worker, session in [(RecordingWorker(), make_session(status='running', action_level=2)),
                                (RecordingRunner(), local_session(status='running', action_level=2))]:
            with self.subTest(worker=type(worker).__name__):
                worker.session_rows = [session]
                page_mock = mock.Mock(url='https://example.com')
                worker._page_for = lambda _: page_mock
                if hasattr(worker, '_connection_key'):
                    worker._connections[worker._connection_key(session)] = {'observation': mock.Mock()}
                module = __import__(worker.__class__.__mro__[1].__module__)
                with mock.patch.object(module, 'run_pursuit', create=True, return_value={'outcome':'done_claimed'}) as run:
                    result = worker._dispatch(session, {'action':'pursue', 'args':{'goal':'x'}})
                self.assertEqual(result['outcome'], 'done_claimed')
                self.assertTrue(callable(run.call_args.kwargs['guard']))

    def test_policy_denies_missing_or_disabled_level_or_domain(self):
        worker = mock.Mock()
        session = {'installation_id':'i', 'action_level':2}
        for policy in ({}, {'enabled':False}, {'enabled':True,'maximum_action_level':1},
                       {'enabled':True,'maximum_action_level':2,'allowed_domains':['other.test']}):
            worker.rest.return_value = [policy]
            with self.assertRaises(ObservationError):
                runtime.check_policy(worker, session, 'https://example.com')
        worker.rest.return_value = [{'enabled':True,'maximum_action_level':2,'allowed_domains':['example.com']}]
        runtime.check_policy(worker, session, 'https://example.com')

class InterruptedRunTests(unittest.TestCase):
    def test_midrun_failure_keeps_completed_step_and_observation(self):
        with mock.patch.object(runtime, 'DecisionClient') as client:
            client.return_value.decide.side_effect = [decision('CLICK', 'c2'), runtime.DecisionUnavailable('offline')]
            result = runtime.run_pursuit({'goal':'x'}, dispatch=lambda a: page(), guard=lambda:None)
        self.assertEqual(result['outcome'], 'interrupted')
        self.assertEqual(result['error_code'], 'decision_unavailable')
        self.assertEqual(result['trace'][0]['status'], 'executed')
        self.assertFalse(result['verified'])
        self.assertIn('controls', result['observation'])

    def test_local_pursue_rejects_restricted_policy_without_network_enforcement(self):
        worker = mock.Mock()
        worker.rest.return_value = [{'enabled':True,'maximum_action_level':2,'allowed_domains':['example.com']}]
        with self.assertRaises(ObservationError) as raised:
            runtime.check_policy(worker, {'installation_id':'i','action_level':2,'provider':'agent_browser'}, 'https://example.com')
        self.assertEqual(raised.exception.code, 'local_pursuit_requires_unrestricted_policy')
