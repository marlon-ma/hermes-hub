from contextlib import contextmanager
import unittest
from unittest.mock import Mock, patch

from browser_use_cloud import CloudBrowser, CloudError
from test_browser_use_cloud import SESSION


class TrialTests(unittest.TestCase):
    def setUp(self):
        import trial_browser_use_cloud
        self.module = trial_browser_use_cloud
        self.client = Mock()
        self.client.create.return_value = CloudBrowser(SESSION, 'wss://private.example/secret')
        self.client.stop.return_value = {'id': SESSION, 'status': 'stopped', 'browserCost': '0.000333', 'proxyCost': '0'}
        self.closed = False
        self.page = object()

    @contextmanager
    def connect(self, session):
        try:
            yield self.page
        finally:
            self.closed = True

    def execute(self, page, observation, action, args):
        return {'navigate': {}, 'observe': {'controls': [{'ref': 'c1'}]}, 'extract': {'text': 'Example Domain'}}[action]

    def run_trial(self, **kwargs):
        with patch.object(self.module, 'BrowserObservation'), patch.object(self.module, 'execute_page_action', side_effect=self.execute):
            return self.module.run_trial(client=self.client, connect=self.connect, **kwargs)

    def test_smoke_asserts_page_and_stops_browser(self):
        report = self.run_trial()
        self.assertEqual(report['outcome'], 'completed')
        self.assertTrue(report['checks_passed'])
        self.assertTrue(report['browser_stopped'])
        self.assertTrue(self.closed)
        self.client.stop.assert_called_once_with(SESSION)
        self.assertEqual(report['provider_usage']['browserCost'], '0.000333')
        self.assertNotIn('wss:', str(report))

    def test_assertion_failure_still_stops_and_is_not_success(self):
        report = self.run_trial(expect_text='Missing result')
        self.assertEqual(report['outcome'], 'assertion_failed')
        self.assertFalse(report['checks_passed'])
        self.assertTrue(report['browser_stopped'])

    def test_connection_failure_stops_and_redacts_cdp_error(self):
        @contextmanager
        def broken(session):
            raise RuntimeError('wss://private.example/secret')
            yield
        report = self.module.run_trial(client=self.client, connect=broken)
        self.assertEqual(report['outcome'], 'failed')
        self.assertTrue(report['browser_stopped'])
        self.assertNotIn('private.example', str(report))

    def test_interrupt_stops_browser(self):
        self.execute = Mock(side_effect=KeyboardInterrupt())
        report = self.run_trial()
        self.assertEqual(report['outcome'], 'interrupted')
        self.client.stop.assert_called_once_with(SESSION)

    def test_failed_cleanup_overrides_success(self):
        self.client.stop.side_effect = CloudError('Cloud stop not confirmed')
        report = self.run_trial()
        self.assertEqual(report['outcome'], 'cleanup_failed')
        self.assertFalse(report['browser_stopped'])
        self.assertEqual(report['browser_id'], SESSION)

    def test_interrupt_during_stop_reconciles_the_same_browser(self):
        self.client.stop.side_effect = [KeyboardInterrupt(), {'id': SESSION, 'status': 'stopped'}]
        report = self.run_trial()
        self.assertTrue(report['browser_stopped'])
        self.assertEqual(self.client.stop.call_count, 2)
        for call in self.client.stop.call_args_list:
            self.assertEqual(call.args, (SESSION,))

    def test_repeated_interrupt_during_stop_still_returns_recovery_id(self):
        self.client.stop.side_effect = KeyboardInterrupt()
        report = self.run_trial()
        self.assertEqual(report['outcome'], 'cleanup_failed')
        self.assertEqual(report['browser_id'], SESSION)

    def test_done_claimed_is_never_verified_goal(self):
        with patch.object(self.module, 'run_pursuit', return_value={
            'outcome': 'done_claimed', 'verified': False, 'steps': 2,
            'usage': {'input_tokens': 12, 'output_tokens': 3, 'requests': 2},
            'trace': [{'text': 'private field data'}],
        }) as pursue:
            report = self.run_trial(goal='Inspect the public page')
        self.assertEqual(report['agent_outcome'], 'done_claimed')
        self.assertFalse(report['goal_verified'])
        self.assertNotIn('private field data', str(report))
        self.assertEqual(pursue.call_args.args[0], {'goal': 'Inspect the public page', 'max_steps': 15})

    def test_stuck_goal_does_not_report_completed_even_if_text_matches(self):
        with patch.object(self.module, 'run_pursuit', return_value={'outcome': 'stuck', 'verified': False}):
            report = self.run_trial(goal='Inspect the public page')
        self.assertEqual(report['outcome'], 'incomplete')
        self.assertTrue(report['browser_stopped'])

    def test_bad_target_rejected_before_paid_creation(self):
        with self.assertRaises(ValueError):
            self.run_trial(url='file:///etc/passwd')
        self.client.create.assert_not_called()

    def test_missing_configuration_preflight_has_no_secret_values(self):
        with patch.dict('os.environ', {}, clear=True):
            report = self.module.preflight(goal=True)
        self.assertFalse(report['ready'])
        self.assertIn('BROWSER_USE_API_KEY', report['missing'])
        self.assertIn('MODEL_GATEWAY_TOKEN', report['missing'])

    def test_cloud_creation_failure_is_not_retried(self):
        self.client.create.side_effect = CloudError('Uncertain creation; inspect trial ID')
        report = self.run_trial()
        self.assertEqual(report['outcome'], 'failed')
        self.assertIsNone(report['browser_stopped'])
        self.client.create.assert_called_once()
        self.client.stop.assert_not_called()


class LocalChromiumTrialTests(unittest.TestCase):
    def test_real_executor_observes_page(self):
        import trial_browser_use_cloud as trial
        from playwright.sync_api import sync_playwright
        client = Mock()
        client.create.return_value = CloudBrowser(SESSION, 'wss://unused.example')
        client.stop.return_value = {'id': SESSION, 'status': 'stopped'}
        with sync_playwright() as playwright:
            browser = playwright.chromium.launch(headless=True)
            try:
                page = browser.new_page()
                page.route('https://trial.example/**', lambda route: route.fulfill(
                    content_type='text/html', body='<h1>Cloud trial fixture</h1><input aria-label="Query"><button>Search</button>'))
                @contextmanager
                def connect(session):
                    yield page
                report = trial.run_trial(client=client, connect=connect,
                    url='https://trial.example/', expect_text='Cloud trial fixture')
                self.assertTrue(report['checks_passed'])
                self.assertGreaterEqual(report['observed_controls'], 2)
                self.assertTrue(report['browser_stopped'])
            finally:
                browser.close()

    def test_actual_connector_uses_cdp_and_disconnects_without_killing_browser(self):
        import json
        import urllib.request
        import trial_browser_use_cloud as trial
        from test_browser_connection import BrowserConnectionTests
        # Reuse the existing isolated local Chromium process/CDP fixture.
        fixture = BrowserConnectionTests
        fixture.setUpClass()
        try:
            with urllib.request.urlopen(f'http://127.0.0.1:{fixture.port}/json/version') as response:
                cdp_url = json.load(response)['webSocketDebuggerUrl']
            client = Mock()
            client.create.return_value = CloudBrowser(SESSION, cdp_url)
            client.stop.return_value = {'id': SESSION, 'status': 'stopped'}
            @contextmanager
            def connect(session):
                with trial.connect_browser(session) as page:
                    page.route('https://trial.example/**', lambda route: route.fulfill(
                        content_type='text/html', body='<h1>CDP connection works</h1>'))
                    yield page
            report = trial.run_trial(client=client, connect=connect,
                url='https://trial.example/', expect_text='CDP connection works')
            self.assertEqual(report['outcome'], 'completed')
            self.assertTrue(report['checks_passed'])
            self.assertIsNone(fixture.process.poll(), 'CDP disconnect must not terminate the provider browser')
            client.stop.assert_called_once_with(SESSION)
        finally:
            fixture.tearDownClass()


if __name__ == '__main__':
    unittest.main()
