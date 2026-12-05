"""Operator-only Browser Use infrastructure trial; leaves the Hub on Steel.

python3 -B trial_browser_use_cloud.py --check
python3 -B trial_browser_use_cloud.py
python3 -B trial_browser_use_cloud.py --url https://example.com --goal 'Read the page'
"""
from __future__ import annotations

import argparse
from contextlib import contextmanager
from decimal import Decimal, InvalidOperation
import importlib.util
import json
import os
import signal
import sys
import time
from urllib.parse import urlsplit
from uuid import uuid4

from browser_use_cloud import BrowserUseCloud, CloudBrowser, CloudError
from browser_observation import BrowserObservation, ObservationError
from browser_actions import execute_page_action
from pursuit_runtime import run_pursuit, validate_args


def preflight(*, goal=False):
    required = ['BROWSER_USE_API_KEY']
    if goal:
        required += ['MODEL_GATEWAY_BASE_URL', 'MODEL_GATEWAY_TOKEN', 'BROWSER_TEXT_MODEL']
    missing = [key for key in required if not os.environ.get(key, '').strip()]
    if importlib.util.find_spec('playwright') is None:
        missing.append('python package: playwright')
    return {'ready': not missing, 'missing': missing, 'mode': 'jev' if goal else 'smoke',
            'provider': 'browser_use_cloud', 'paid_requests_made': False}


@contextmanager
def connect_browser(session: CloudBrowser):
    from playwright.sync_api import sync_playwright
    with sync_playwright() as playwright:
        browser = playwright.chromium.connect_over_cdp(session.cdp_url, timeout=30000)
        try:
            if len(browser.contexts) != 1:
                raise CloudError('Cloud returned an ambiguous browser context.')
            context = browser.contexts[0]
            pages = [page for page in context.pages if not page.is_closed()]
            if len(pages) > 1:
                raise CloudError('Cloud returned multiple initial tabs; no tab was selected.')
            page = pages[0] if pages else context.new_page()
            page.set_default_timeout(10000)
            yield page
        finally:
            browser.close()  # Disconnect CDP; run_trial separately stops billing.


def safe_usage(payload):
    """Only provider-reported numeric usage; never return URLs or raw payloads."""
    usage = {}
    for key in ('browserCost', 'proxyCost', 'proxyUsedMb'):
        try:
            value = Decimal(str(payload[key]))
            if value.is_finite() and value >= 0:
                usage[key] = str(value)
        except (KeyError, InvalidOperation, ValueError):
            pass
    return usage


def run_trial(*, client, connect=connect_browser, url='https://example.com/',
              expect_text='Example Domain', goal=None, max_steps=15,
              timeout_minutes=5, proxy_country=None, clock=time.monotonic,
              on_started=None):
    parsed = urlsplit(url)
    if parsed.scheme not in {'http', 'https'} or not parsed.hostname or parsed.username or parsed.password:
        raise ValueError('Use an HTTP(S) trial URL without embedded credentials.')
    if goal is not None:
        validate_args({'goal': goal, 'max_steps': max_steps})
    started = clock()
    deadline = started + timeout_minutes * 60 - 30
    session = None
    report = {'provider': 'browser_use_cloud', 'mode': 'jev' if goal else 'smoke',
              'trial_id': str(uuid4()), 'outcome': 'failed', 'browser_stopped': None,
              'checks_passed': None, 'goal_verified': False,
              'proxy': proxy_country or 'direct', 'timeout_minutes': timeout_minutes}

    def guard():
        if clock() >= deadline:
            raise ObservationError('trial_deadline', 'The trial reached its time budget.')

    try:
        session = client.create(timeout_minutes=timeout_minutes, proxy_country=proxy_country,
                                trial_id=report['trial_id'])
        report['browser_id'] = session.id
        report['browser_stopped'] = False
        report['create_ms'] = round((clock() - started) * 1000, 2)
        if on_started:
            on_started({'event': 'browser_started', 'browser_id': session.id, 'trial_id': report['trial_id']})
        connecting = clock()
        with connect(session) as page:
            report['connect_ms'] = round((clock() - connecting) * 1000, 2)
            observation = BrowserObservation(page)

            def dispatch(action):
                guard()
                return execute_page_action(page, observation, action['action'], action.get('args') or {})

            dispatch({'action': 'navigate', 'args': {'url': url}})
            report['outcome'] = 'completed'
            if goal:
                result = run_pursuit({'goal': goal, 'max_steps': max_steps}, dispatch=dispatch, guard=guard)
                report['agent_outcome'] = result['outcome']
                report['agent_steps'] = result.get('steps')
                report['decision_usage'] = result.get('usage', {})
                # DONE is not proof of the whole goal. Independent assertions
                # below only prove their own narrow conditions.
                if result['outcome'] != 'done_claimed':
                    report['outcome'] = 'incomplete'
            observed = dispatch({'action': 'observe'})
            report['observed_controls'] = len(observed.get('controls') or [])
            if expect_text:
                extracted = dispatch({'action': 'extract'})
                report['checks_passed'] = expect_text in extracted.get('text', '')
                if not report['checks_passed']:
                    report['outcome'] = 'assertion_failed'
    except KeyboardInterrupt:
        report.update(outcome='interrupted', error='Trial interrupted; cloud cleanup requested.')
    except CloudError as error:
        report.update(outcome='failed', error=str(error))
    except Exception:
        # Playwright exception strings can contain the secret CDP URL. Page
        # exceptions can contain private field values. Neither is a safe log.
        report.update(outcome='failed', error='Browser operation failed. Inspect the trial in Cloud; no automatic task retry was made.')
    finally:
        if session:
            try:
                try:
                    stopped = client.stop(session.id)
                except KeyboardInterrupt:
                    # Termination can arrive during cleanup itself. A second
                    # stop targets the SAME browser; never recreate the task.
                    stopped = client.stop(session.id)
                report['browser_stopped'] = True
                report['provider_usage'] = safe_usage(stopped)
                report['usage_note'] = 'Provider-reported at stop; excludes our model gateway costs and may settle later.'
            except (Exception, KeyboardInterrupt):
                report.update(outcome='cleanup_failed', browser_stopped=False,
                              cleanup_error=f'Stop not confirmed. Stop browser {session.id} in Cloud or use --stop; it may remain billable until timeout.')
        report['elapsed_ms'] = round((clock() - started) * 1000, 2)
    return report


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument('--check', action='store_true', help='Local preflight only; no network or spend')
    mode.add_argument('--stop', metavar='BROWSER_ID', help='Stop a known trial browser after interrupted cleanup')
    parser.add_argument('--url', default='https://example.com/')
    parser.add_argument('--expect-text', help='Assert a literal substring in final visible page text')
    parser.add_argument('--goal', help='Optional bounded Jev goal (uses our model gateway)')
    parser.add_argument('--max-steps', type=int, choices=range(1, 41), default=15, metavar='1-40')
    parser.add_argument('--timeout-minutes', type=int, choices=range(1, 16), default=5, metavar='1-15')
    parser.add_argument('--proxy-country', help='Explicitly enable a billable residential proxy, e.g. us')
    args = parser.parse_args(argv)
    if args.stop:
        try:
            stopped = BrowserUseCloud().stop(args.stop)
            print(json.dumps({'browser_id': args.stop, 'browser_stopped': True, 'provider_usage': safe_usage(stopped)}))
            return 0
        except (CloudError, ValueError) as error:
            print(json.dumps({'browser_stopped': False, 'error': str(error)}))
            return 1
    config = preflight(goal=bool(args.goal))
    if args.check or not config['ready']:
        print(json.dumps(config, indent=2))
        return 0 if config['ready'] else 2
    expected = args.expect_text
    if expected is None and args.url.rstrip('/') == 'https://example.com' and not args.goal:
        expected = 'Example Domain'
    try:
        report = run_trial(client=BrowserUseCloud(), url=args.url, expect_text=expected,
                           goal=args.goal, max_steps=args.max_steps, timeout_minutes=args.timeout_minutes,
                           proxy_country=args.proxy_country,
                           on_started=lambda value: print(json.dumps(value), file=sys.stderr, flush=True))
    except (ValueError, CloudError, ObservationError) as error:
        print(json.dumps({'outcome': 'configuration_error', 'error': str(error)}))
        return 2
    print(json.dumps(report, indent=2))
    return 0 if report['outcome'] == 'completed' and report['browser_stopped'] else 1


if __name__ == '__main__':
    # Normal process shutdown should still reach the finally block. Provider
    # TTL bounds orphan lifetime after SIGKILL or machine/network failure.
    def terminate(signum, frame):
        raise KeyboardInterrupt
    signal.signal(signal.SIGTERM, terminate)
    raise SystemExit(main())
