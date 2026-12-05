"""Offline tests for the gateway transport. A fake opener stands in for HTTP."""
from __future__ import annotations

import json
import unittest
import urllib.error

from decision_client import DecisionClient, DecisionUnavailable
from v2_fixtures import page


class Response:
    def __init__(self, payload):
        self.payload = payload

    def read(self):
        return json.dumps(self.payload).encode()

    def __enter__(self):
        return self

    def __exit__(self, *_args):
        return False


def client(opener, **options):
    return DecisionClient('https://gateway.test', 'runtime-token', opener=opener, sleep=lambda _s: None, **options)


class DecisionClientTest(unittest.TestCase):
    def test_an_unconfigured_worker_cannot_build_a_client(self):
        # The one call site that wires v2 in catches this and keeps its
        # model-driven path; nothing half-configured can be constructed.
        with self.assertRaises(DecisionUnavailable):
            DecisionClient('', '')

    def test_the_request_goes_to_the_gateway_with_the_runtime_token(self):
        seen = {}

        def opener(request, timeout=None):
            seen['url'] = request.full_url
            seen['authorization'] = request.get_header('Authorization')
            return Response({'model': 'jev-1.13.0', 'answers': {}, 'usage': {}})

        client(opener).post({'model': 'jev-latest'})
        self.assertEqual(seen['url'], 'https://gateway.test/v1/systemone')
        self.assertEqual(seen['authorization'], 'Bearer runtime-token')

    def test_a_transient_status_is_retried_and_then_succeeds(self):
        calls = []

        def opener(request, timeout=None):
            calls.append(1)
            if len(calls) == 1:
                raise urllib.error.HTTPError(request.full_url, 429, 'slow down', {}, None)
            return Response({'model': 'jev-1.13.0', 'answers': {}})

        self.assertEqual(client(opener).post({})['model'], 'jev-1.13.0')
        self.assertEqual(len(calls), 2)

    def test_a_connection_failure_is_retried_and_then_reported(self):
        calls = []

        def opener(request, timeout=None):
            calls.append(1)
            raise urllib.error.URLError('connection refused')

        with self.assertRaises(DecisionUnavailable):
            client(opener).post({})
        self.assertEqual(len(calls), 3)

    def test_a_permanent_status_executes_nothing_and_is_not_retried(self):
        calls = []

        def opener(request, timeout=None):
            calls.append(1)
            raise urllib.error.HTTPError(request.full_url, 403, 'denied', {}, None)

        with self.assertRaises(DecisionUnavailable) as raised:
            client(opener).post({})
        self.assertEqual(len(calls), 1)
        self.assertIn('HTTP 403', str(raised.exception))

    def test_decide_builds_the_space_once_and_validates_against_it(self):
        seen = {}

        def opener(request, timeout=None):
            seen['body'] = json.loads(request.data.decode())
            operations = seen['body']['questions']['operation']['criteria']
            return Response({
                'model': 'typesafe/jev-1.13-20260917',
                'answers': {'operation': {
                    'choice': 'WAIT', 'confidence': 0.9,
                    'probabilities': {name: (0.9 if name == 'WAIT' else 0.1 / (len(operations) - 1)) for name in operations},
                }},
                'usage': {'input_tokens': 300, 'output_tokens': 4, 'cost': 1.3e-05},
            })

        decision = client(opener, model='typesafe/jev-1.13').decide(page(text='Results for London'), 'goal')
        self.assertEqual(seen['body']['model'], 'typesafe/jev-1.13')
        self.assertEqual(seen['body']['state']['page']['text'], 'Results for London')
        self.assertEqual((decision['operation'], decision['model']), ('WAIT', 'typesafe/jev-1.13-20260917'))
        self.assertEqual(decision['usage']['input_tokens'], 300)


if __name__ == '__main__':
    unittest.main()
