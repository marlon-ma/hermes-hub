import unittest
from contextlib import redirect_stdout
from io import StringIO
from pathlib import Path
from unittest.mock import patch, Mock
from browser_use_cloud import CloudBrowser
from benchmark_cloud_browsers import run

class BenchmarkCleanupTests(unittest.TestCase):
    def test_interrupted_stop_retries_same_session(self):
        client=Mock()
        client.create.return_value=CloudBrowser('test-id','wss://example.com')
        client.stop.side_effect=[KeyboardInterrupt(),{}]
        with patch('benchmark_cloud_browsers.BrowserUseCloud',return_value=client), patch('benchmark_cloud_browsers.connect_browser',side_effect=ValueError()), redirect_stdout(StringIO()):
            row=run('browser_use_cloud','form-en',1,Path('/tmp'))
        self.assertTrue(row['browser_stopped'])
        self.assertFalse(row['verified'])
        self.assertEqual([call.args for call in client.stop.call_args_list],[('test-id',),('test-id',)])

    def test_ambiguous_creation_preserves_trial_id(self):
        client=Mock();client.create.side_effect=TimeoutError()
        output=StringIO()
        with patch('benchmark_cloud_browsers.BrowserUseCloud',return_value=client),redirect_stdout(output):
            row=run('browser_use_cloud','form-en',1,Path('/tmp'))
        self.assertEqual(client.create.call_args.kwargs['trial_id'],row['trial_id'])
        self.assertIn(row['trial_id'],output.getvalue())
        self.assertFalse(row['browser_stopped'])

    def test_interrupt_during_connection_still_cleans_up(self):
        client=Mock();client.create.return_value=CloudBrowser('test-id','wss://example.com');client.stop.return_value={}
        with patch('benchmark_cloud_browsers.BrowserUseCloud',return_value=client),patch('benchmark_cloud_browsers.connect_browser',side_effect=KeyboardInterrupt()),redirect_stdout(StringIO()):
            row=run('browser_use_cloud','form-en',1,Path('/tmp'))
        self.assertTrue(row['interrupted']);self.assertTrue(row['browser_stopped'])

if __name__=='__main__':unittest.main()
