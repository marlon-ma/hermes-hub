"""Exercise the authenticated HTTP fast path without the recovery guardian."""
import http.client
import json
import threading
import tempfile
import pathlib
import subprocess
import sys
import unittest
from unittest import mock
from types import SimpleNamespace
from test_approval_sync import WORKER, RUNTIME_ID, PID, _target, _proposal

AID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'


class RealtimeApprovalTests(unittest.TestCase):
    def setUp(self):
        self.files = {f'{PID}.json': _proposal()}
        self.row = {'id': AID, 'proposal_ref': PID, 'status': 'pending'}
        self.db = mock.Mock()
        self.db.rest.side_effect = lambda path, **kwargs: AID if path.startswith('rpc/') else [self.row.copy()]
        self.original = SimpleNamespace(runtime_ids=(RUNTIME_ID,))
        self.bridge = WORKER.KanbanBridge(WORKER._RuntimeRef(SimpleNamespace(targets={RUNTIME_ID: _target()})),
                                          'secret', WORKER.KanbanSync(), supabase=self.original)
        self.patches = [mock.patch.object(WORKER, 'SupabaseBridge', return_value=self.db),
                        mock.patch.object(self.bridge._approval_sync, '_read', side_effect=lambda target, name: self.files.get(name)),
                        mock.patch.object(self.bridge._approval_sync, '_write', side_effect=self.write),
                        mock.patch.object(self.bridge._approval_sync, '_notify', side_effect=AssertionError('notification on fast path'))]
        for patch in self.patches: patch.start()
        handler = type('TestHandler', (WORKER.KanbanBridgeHandler,), {'bridge': self.bridge})
        self.server = WORKER.http.server.ThreadingHTTPServer(('127.0.0.1', 0), handler)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def tearDown(self):
        self.server.shutdown(); self.server.server_close(); self.thread.join()
        for patch in reversed(self.patches): patch.stop()

    def write(self, target, name, value):
        self.files.setdefault(name, value)
        return True

    def request(self, payload=None, token='secret'):
        conn = http.client.HTTPConnection(*self.server.server_address, timeout=3)
        conn.request('POST', '/v1/approvals/sync', json.dumps(payload if payload is not None else {'runtime_id': RUNTIME_ID, 'proposal_ref': PID}),
                     {'Authorization': f'Bearer {token}', 'Content-Type': 'application/json'})
        response = conn.getresponse(); result = response.status, json.loads(response.read()); conn.close()
        return result

    def test_register_immediately_then_deliver_saved_edit_without_base_file(self):
        self.assertEqual(self.request(), (200, {'runtimeId': RUNTIME_ID, 'proposalRef': PID, 'approvalId': AID, 'synced': True}))
        del self.files[f'{PID}.json']
        self.files[f'{PID}.consumed.json'] = {'consumed': True}
        edit = {'to': ['actual@example.test'], 'subject': 'Edited', 'body': 'Actual body'}
        self.row.update(status='approved', email_edit=edit, resolved_at='2026-09-21T00:00:00Z')
        self.assertEqual(self.request()[0], 200)
        self.assertEqual(self.files[f'{PID}.decision.json']['email_edit'], edit)
        self.assertEqual(self.request()[0], 200)
        rpc_calls = [c for c in self.db.rest.call_args_list if c.args[0].startswith('rpc/')]
        self.assertEqual(len(rpc_calls), 1)
        for call in self.db.rest.call_args_list:
            if call.args[0] == 'approvals':
                self.assertIn(('runtime_id', f'eq.{RUNTIME_ID}'), call.kwargs['query'])
                self.assertIn(('proposal_ref', f'eq.{PID}'), call.kwargs['query'])
        self.assertIsNot(self.db, self.original)

    def test_auth_validation_unknown_runtime_and_forgery_never_touch_database(self):
        self.assertEqual(self.request(token='bad')[0], 401)
        cases = [({'runtime_id': RUNTIME_ID, 'proposal_ref': '../x'}, 400),
                 ({'runtime_id': 4, 'proposal_ref': PID}, 400),
                 ({'runtime_id': RUNTIME_ID, 'proposal_ref': PID, 'decision': 'approved'}, 400),
                 ({'runtime_id': RUNTIME_ID, 'proposal_ref': PID, 'email_edit': {'body': 'forged'}}, 400),
                 ({'runtime_id': AID, 'proposal_ref': PID}, 404)]
        for payload, status in cases:
            self.assertEqual(self.request(payload)[0], status)
        self.db.rest.assert_not_called()

    def test_missing_or_mismatched_durable_proposal_cannot_register(self):
        self.files.clear()
        self.assertEqual(self.request()[0], 404)
        self.files[f'{PID}.json'] = _proposal(id=AID)
        self.assertEqual(self.request()[0], 404)
        self.db.rest.assert_not_called()

    def test_marker_cannot_deliver_another_database_approval(self):
        self.files = {f'{PID}.registered.json': {'approval_id': AID}}
        self.row.update(id=RUNTIME_ID, status='approved')
        self.assertEqual(self.request()[0], 502)
        self.assertNotIn(f'{PID}.decision.json', self.files)

    def test_parallel_registration_and_recovery_share_runtime_lock(self):
        # Independent ApprovalSync instances use one per-runtime lock; another
        # owner can still enter while this runtime is synchronizing.
        entered = threading.Event()
        with WORKER._approval_lock(RUNTIME_ID):
            thread = threading.Thread(target=lambda: (self.request(), entered.set()))
            thread.start()
            self.assertFalse(entered.wait(.05))
            with WORKER._approval_lock(AID): pass
        thread.join(3)
        self.assertTrue(entered.is_set())


class DurableApprovalFileTests(unittest.TestCase):
    def test_atomic_private_files_and_no_overwrite_on_repeated_delivery(self):
        sync = WORKER.ApprovalSync()
        with tempfile.TemporaryDirectory() as folder:
            def local_exec(target, args, stdin=None, timeout=30):
                return subprocess.run([sys.executable, *args[1:]], input=stdin,
                                      text=True, capture_output=True, timeout=timeout)
            with mock.patch.object(WORKER, 'APPROVAL_PROPOSALS_DIR', folder), \
                 mock.patch.object(sync, '_exec', side_effect=local_exec):
                name = f'{PID}.decision.json'
                first = {'status': 'approved', 'email_edit': {'body': '$(no shell execution)'}}
                self.assertTrue(sync._write(_target(), name, first))
                self.assertTrue(sync._write(_target(), name, {'status': 'denied'}))
                path = pathlib.Path(folder, name)
                self.assertEqual(json.loads(path.read_text()), first)
                self.assertEqual(path.stat().st_mode & 0o777, 0o600)
                self.assertEqual([p.name for p in pathlib.Path(folder).iterdir()], [name])
                self.assertFalse(sync._write(_target(), '../escape', first))

    def test_proposal_reader_uses_root_no_follow_and_size_checks(self):
        sync = WORKER.ApprovalSync()
        with mock.patch.object(sync, '_exec', return_value=SimpleNamespace(returncode=1, stdout='')) as execute:
            self.assertIsNone(sync._read(_target(), f'{PID}.json'))
            args = execute.call_args.args[1]
            self.assertEqual(args[0], 'python3')
            self.assertIn('os.O_NOFOLLOW', args[2])
            self.assertIn('s.st_uid==0', args[2])
            self.assertIn('1048576', args[2])
            self.assertEqual(args[-1], '077')


if __name__ == '__main__': unittest.main()
