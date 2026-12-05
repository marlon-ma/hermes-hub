"""Local Chromium connection-reuse ablation, with no account/network fixture.

Run from browser-worker: python3 -B benchmark_browser_connection.py
This compares forced reconnect with warm reuse on the same implementation;
it does not measure Agent/model, Supabase queue, or external site latency.
"""
import json
import platform
import statistics
from datetime import datetime, timezone

from test_browser_connection import BrowserConnectionTests
from test_browser_worker import make_action


def summary(values):
    ordered = sorted(values)
    return {'median_ms': round(statistics.median(values), 3), 'p95_ms': round(ordered[int(len(ordered) * .95) - 1], 3)}


def main():
    fixture = BrowserConnectionTests()
    fixture.setUpClass()
    fixture.setUp()
    try:
        action = make_action(action='extract', args={})
        fixture.worker._page_for(fixture.session).set_content('<h1>Connection timing fixture</h1>')
        # Warm both the page and module imports before measuring.
        fixture.worker._dispatch(fixture.session, action)
        cold, warm = [], []
        for _ in range(20):
            fixture.worker.close_connections(fixture.session['id'])
            cold.append(fixture.worker._dispatch(fixture.session, action)['timings_ms']['connection'])
            warm.append(fixture.worker._dispatch(fixture.session, action)['timings_ms']['connection'])
        print(json.dumps({'at': datetime.now(timezone.utc).isoformat(), 'platform': platform.platform(), 'samples_per_arm': 20,
                          'comparison': 'same-code forced CDP reconnect vs warm reuse', 'clock': 'worker_monotonic',
                          'scope': 'local Chromium driver/CDP only; provider and Supabase test doubles',
                          'cold': summary(cold), 'warm': summary(warm)}, indent=2))
    finally:
        fixture.tearDown()
        fixture.tearDownClass()


if __name__ == '__main__':
    main()
