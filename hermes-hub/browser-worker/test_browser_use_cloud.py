import io
import json
import unittest
import urllib.error
from unittest.mock import patch


SESSION = 'b9533c24-035b-4eb3-996f-86a8fe08b895'


class Reply(io.BytesIO):
    def __init__(self, value):
        super().__init__(json.dumps(value).encode())


class CloudClientTests(unittest.TestCase):
    def setUp(self):
        import browser_use_cloud
        self.module = browser_use_cloud
        self.calls = []
        self.replies = []

    def open(self, request, timeout):
        self.calls.append((request, timeout))
        value = self.replies.pop(0)
        if isinstance(value, Exception):
            raise value
        return Reply(value)

    def client(self):
        return self.module.BrowserUseCloud('secret-key', opener=self.open)

    def active(self, **updates):
        return {'id': SESSION, 'status': 'active', 'cdpUrl': 'wss://cdp.browser-use.com/token-secret',
                'liveUrl': 'https://live.browser-use.com/token-secret', **updates}

    def test_missing_key_fails_before_network(self):
        with patch.dict('os.environ', {}, clear=True):
            with self.assertRaisesRegex(self.module.CloudError, 'BROWSER_USE_API_KEY'):
                self.module.BrowserUseCloud(opener=self.open)
        self.assertEqual(self.calls, [])

    def test_create_uses_v4_short_lifetime_no_proxy_recording_or_agent(self):
        self.replies = [self.active()]
        session = self.client().create(timeout_minutes=5, trial_id='trial-123')
        req, timeout = self.calls[0]
        self.assertEqual(req.full_url, 'https://api.browser-use.com/api/v4/browsers')
        self.assertEqual(req.get_method(), 'POST')
        self.assertEqual(req.get_header('X-browser-use-api-key'), 'secret-key')
        self.assertEqual(json.loads(req.data), {'timeout': 5, 'proxyCountryCode': None,
            'enableRecording': False, 'browserScreenWidth': 1440, 'browserScreenHeight': 900,
            'metadata': {'application': 'saad-browser-trial', 'trial_id': 'trial-123'}})
        self.assertEqual(timeout, 30)
        self.assertEqual(session.id, SESSION)
        self.assertNotIn('token-secret', repr(session))

    def test_explicit_residential_proxy(self):
        self.replies = [self.active()]
        self.client().create(proxy_country='us')
        self.assertEqual(json.loads(self.calls[0][0].data)['proxyCountryCode'], 'us')

    def test_https_cdp_discovery_url_returned_by_live_api_is_supported(self):
        url = 'https://session.cdp.browser-use.com'
        self.replies = [self.active(cdpUrl=url), {'id': SESSION, 'status': 'stopped'}]
        session = self.client().create()
        self.assertEqual(session.cdp_url, url)
        self.assertEqual(len(self.calls), 1)

    def test_uncertain_create_is_not_retried_and_error_is_redacted(self):
        self.replies = [TimeoutError('secret-key cdp-token')]
        with self.assertRaises(self.module.CloudError) as caught:
            self.client().create(trial_id='recovery-123')
        self.assertEqual(len(self.calls), 1)
        self.assertIn('recovery-123', str(caught.exception))
        self.assertIn('may', str(caught.exception))
        self.assertNotIn('secret-key', str(caught.exception))

    def test_http_error_body_is_never_exposed(self):
        self.replies = [urllib.error.HTTPError('https://api.browser-use.com', 402, 'secret-key', {}, io.BytesIO(b'private response'))]
        with self.assertRaises(self.module.CloudError) as caught:
            self.client().create()
        self.assertIn('402', str(caught.exception))
        self.assertNotIn('secret-key', str(caught.exception))
        self.assertNotIn('private response', str(caught.exception))

    def test_invalid_cdp_response_stops_known_browser(self):
        self.replies = [self.active(cdpUrl=None), {'id': SESSION, 'status': 'stopped'}]
        with self.assertRaises(self.module.CloudError):
            self.client().create()
        self.assertEqual(self.calls[-1][0].get_method(), 'PATCH')
        self.assertEqual(json.loads(self.calls[-1][0].data), {'action': 'stop'})

    def test_stop_requires_confirmed_stopped_status(self):
        self.replies = [{'id': SESSION, 'status': 'active'}]
        with self.assertRaisesRegex(self.module.CloudError, 'not confirmed'):
            self.client().stop(SESSION)

    def test_stop_returns_only_confirmed_session(self):
        self.replies = [{'id': SESSION, 'status': 'stopped', 'browserCost': '0.002'}]
        self.assertEqual(self.client().stop(SESSION)['status'], 'stopped')
        self.assertTrue(self.calls[0][0].full_url.endswith('/browsers/' + SESSION))

    def test_lost_stop_response_reconciles_with_get(self):
        self.replies = [TimeoutError(), {'id': SESSION, 'status': 'stopped'}]
        self.assertEqual(self.client().stop(SESSION)['status'], 'stopped')
        self.assertEqual([req.get_method() for req, _ in self.calls], ['PATCH', 'GET'])

    def test_unknown_stop_outcome_exposes_only_recovery_id(self):
        self.replies = [TimeoutError('secret'), TimeoutError('secret')]
        with self.assertRaises(self.module.CloudError) as caught:
            self.client().stop(SESSION)
        self.assertIn(SESSION, str(caught.exception))
        self.assertNotIn('secret', str(caught.exception))

    def test_cdp_redirect_or_insecure_endpoint_is_rejected_and_cleaned_up(self):
        for url in ['ws://cdp.browser-use.com/token', 'http://cdp.browser-use.com/token', 'wss://user:pass@host/token']:
            self.replies = [self.active(cdpUrl=url), {'id': SESSION, 'status': 'stopped'}]
            with self.subTest(url=url), self.assertRaises(self.module.CloudError):
                self.client().create()

    def test_invalid_timeout_or_id_never_reaches_api(self):
        for value in [0, 16, True, '5']:
            with self.subTest(value=value), self.assertRaises(ValueError):
                self.client().create(timeout_minutes=value)
        with self.assertRaises(ValueError):
            self.client().stop('../runs')
        self.assertEqual(self.calls, [])


if __name__ == '__main__':
    unittest.main()
