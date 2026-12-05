import errno
import os
import signal
import socket
import subprocess
import tempfile
import time
import urllib.request
import unittest
from dataclasses import replace
from pathlib import Path

from test_browser_worker import RecordingWorker, make_action, make_session


class BrowserConnectionTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        from playwright.sync_api import sync_playwright
        with sync_playwright() as playwright:
            executable = playwright.chromium.executable_path
        with socket.socket() as listener:
            listener.bind(('127.0.0.1', 0))
            cls.port = listener.getsockname()[1]
        cls.profile = tempfile.TemporaryDirectory(prefix='hermes-browser-test-')
        cls.process = subprocess.Popen([executable, '--headless', '--no-sandbox', '--no-first-run', f'--remote-debugging-port={cls.port}', f'--user-data-dir={cls.profile.name}', 'about:blank'], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
        for _ in range(100):
            try:
                with urllib.request.urlopen(f'http://127.0.0.1:{cls.port}/json/version', timeout=1):
                    break
            except OSError:
                time.sleep(.05)
        else:
            cls.process.terminate()
            raise RuntimeError('Fixture Chromium did not start')

    @classmethod
    def tearDownClass(cls):
        # Chromium's children can keep writing the profile after its parent
        # exits. The fixture owns an isolated process group, so stop all of it.
        try:
            os.killpg(cls.process.pid, signal.SIGTERM)
        except ProcessLookupError:
            pass
        try:
            cls.process.wait(timeout=3)
        except subprocess.TimeoutExpired:
            pass
        try:
            os.killpg(cls.process.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        cls.process.wait(timeout=3)
        deadline = time.monotonic() + 3
        while True:
            try:
                cls.profile.cleanup()
                break
            except OSError as error:
                if error.errno != errno.ENOTEMPTY or time.monotonic() >= deadline:
                    raise
                time.sleep(.05)

    def setUp(self):
        self.worker = RecordingWorker()
        self.worker.config = replace(self.worker.config, steel_cdp_url=f'http://127.0.0.1:{self.port}')
        self.session = make_session(status='running', provider_session_id='steel-1')
        self.worker.session_rows = [self.session]

    def tearDown(self):
        if hasattr(self.worker, 'close_connections'):
            self.worker.close_connections()

    def test_warm_actions_reuse_page_identity_and_cdp_connection(self):
        self.assertTrue(hasattr(self.worker, '_page_for'), 'Session CDP cache is missing')
        page = self.worker._page_for(self.session)
        self.assertIs(page, self.worker._page_for(self.session))
        self.assertEqual(len(self.worker._connections), 1)

    def test_provider_identity_mismatch_is_rejected(self):
        self.assertTrue(hasattr(self.worker, '_page_for'), 'Provider-scoped CDP binding is missing')
        self.worker.steel_response = {'id': 'other-provider'}
        with self.assertRaises(RuntimeError) as raised:
            self.worker._page_for(self.session)
        self.assertEqual(raised.exception.code, 'provider_session_mismatch')

    def test_shared_executor_supports_observe_native_form_and_recovery(self):
        self.assertTrue(hasattr(self.worker, '_page_for'), 'Structured executor is missing')
        fixture = Path(__file__).parent.joinpath('fixtures/search-with-modal.html').as_uri() + '?modal=delayed'
        result = self.worker._dispatch(self.session, make_action(action='navigate', args={'url': fixture}))
        self.assertIn('timings_ms', result)
        self.worker._page_for(self.session).locator('dialog').wait_for(state='visible')
        result = self.worker._dispatch(self.session, make_action(action='click', args={'selector':'[name=destination]'}))
        self.assertEqual(result['recovery']['dismissed'], 'Got it')
        result = self.worker._dispatch(self.session, make_action(action='observe', args={}))
        self.assertTrue(result['snapshot_id'])
        result = self.worker._dispatch(self.session, make_action(action='select_option', args={'selector':'[name=adults]','value':'2'}))
        self.assertEqual(result['selected'], ['2'])

    def test_takeover_during_connect_blocks_the_action(self):
        page = self.worker._page_for(self.session)
        page.goto(Path(__file__).parent.joinpath('fixtures/search-with-modal.html').as_uri() + '?modal=none')
        self.worker.session_rows = [dict(self.session, desired_state='takeover')]
        with self.assertRaises(RuntimeError) as raised:
            self.worker._dispatch(self.session, make_action(action='click', args={'selector':'[name=destination]'}))
        self.assertEqual(raised.exception.code, 'session_not_running')
        self.assertEqual(page.evaluate('window.clickCount'), 0)

    def test_cached_provider_cannot_be_rebound_to_another_owner(self):
        self.worker._page_for(self.session)
        with self.assertRaises(RuntimeError) as raised:
            self.worker._page_for(dict(self.session, owner_user_id='another-owner'))
        self.assertEqual(raised.exception.code, 'provider_session_mismatch')

    def test_reconnect_keeps_original_tab_and_closed_tab_is_not_replaced(self):
        page = self.worker._page_for(self.session)
        target = self.worker._page_targets[self.worker._connection_key(self.session)]
        self.worker._connections[self.worker._connection_key(self.session)]['browser'].close()
        reconnected = self.worker._page_for(self.session)
        self.assertEqual(self.worker._target_id(reconnected.context, reconnected), target)
        extra = reconnected.context.new_page()
        reconnected.close()
        try:
            with self.assertRaises(RuntimeError) as raised:
                self.worker._page_for(self.session)
            self.assertEqual(raised.exception.code, 'session_page_unavailable')
        finally:
            # New connections were rejected, so closing the fixture page via
            # its disconnected handle is not reliable. Teardown owns Chromium.
            self.assertIsNotNone(extra)


if __name__ == '__main__':
    unittest.main()
