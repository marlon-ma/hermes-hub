import json
import pathlib
import tempfile
import unittest
from task_capability_recovery import CapabilityRecovery


class RecoveryTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.root = pathlib.Path(self.directory.name)
        self.recovery = CapabilityRecovery(self.root)
        self.task = dict(id='t_one', status='triage', block_kind='capability', blocked_at=100, block_id=3,
                         assignee='operations', current_run_id=None)
        self.probe = dict(ready=True, fingerprint='a'*64, changed_at=101, missing_skills=[])
        self.resumed=[]

    def run_task(self, **changes):
        return self.recovery.consider('runtime/default', {**self.task, **changes}, lambda:self.probe,
                                     lambda:self.resumed.append('resumed'))

    def test_verified_change_resumes_once_across_restart(self):
        self.assertEqual(self.run_task(), 'resumed')
        self.recovery = CapabilityRecovery(self.root)
        self.assertEqual(self.run_task(), 'already_attempted')
        self.assertEqual(self.resumed, ['resumed'])

    def test_no_change_does_not_replay_failure(self):
        self.probe['changed_at']=99
        self.assertEqual(self.run_task(), 'unchanged')
        self.assertEqual(self.resumed, [])

    def test_recovered_probe_can_resume_without_file_change(self):
        self.probe.update(ready=False,changed_at=99)
        self.assertEqual(self.run_task(), 'not_ready')
        self.probe['ready']=True
        self.assertEqual(self.run_task(), 'resumed')

    def test_human_request_running_archived_and_unknown_never_probe(self):
        def forbidden(): raise AssertionError('must not probe')
        for changes in [dict(block_kind='needs_input'),dict(block_kind='transient'),dict(status='running'),dict(status='archived'),dict(current_run_id=7),dict(assignee=None)]:
            self.assertEqual(self.recovery.consider('runtime/default',{**self.task,**changes},forbidden,forbidden),'ineligible')

    def test_missing_skills_prevents_resume(self):
        self.probe['missing_skills']=['gmail-assistant']
        self.assertEqual(self.run_task(), 'not_ready')
        self.assertFalse(self.resumed)

    def test_failed_or_uncertain_resume_is_not_replayed(self):
        def failure(): raise TimeoutError('unknown outcome')
        with self.assertRaises(TimeoutError):
            self.recovery.consider('runtime/default',self.task,lambda:self.probe,failure)
        self.assertEqual(self.run_task(), 'already_attempted')

    def test_budget_persists_across_changes(self):
        for n in range(3):
            self.probe['fingerprint']=str(n)*64
            self.assertEqual(self.run_task(), 'resumed')
        self.probe['fingerprint']='f'*64
        self.assertEqual(self.run_task(), 'budget_exhausted')

    def test_scope_isolated_and_receipts_contain_no_task_content(self):
        self.run_task(title='SECRET TITLE',body='SECRET BODY')
        self.assertEqual(self.recovery.consider('other/default',self.task,lambda:self.probe,lambda:None),'resumed')
        self.assertNotIn('SECRET', ''.join(p.read_text() for p in self.root.glob('*.json')))

    def test_new_block_does_not_reuse_old_readiness_transition(self):
        self.probe.update(ready=False,changed_at=99)
        self.run_task()
        self.probe['ready']=True
        self.assertEqual(self.run_task(block_id=4,blocked_at=110),'unchanged')

    def test_symlink_receipt_refused(self):
        self.run_task()
        receipt=next(self.root.glob('*.json'))
        external=self.root/'outside'
        receipt.rename(external);receipt.symlink_to(external)
        with self.assertRaises(ValueError): self.run_task()

class NativeDetailTests(unittest.TestCase):
    def test_newest_block_and_identity_are_used(self):
        from task_capability_recovery import recovery_task
        detail={'task':{'id':'t_one','status':'triage','assignee':'operations','skills':'["connected-app-tools"]'},
                'events':[{'id':1,'kind':'blocked','created_at':10,'payload':{'kind':'needs_input'}},
                          {'id':3,'kind':'block_loop_detected','created_at':100,'payload':{'kind':'capability'}}]}
        task=recovery_task(detail)
        self.assertEqual((task['block_kind'],task['blocked_at'],task['block_id']),('capability',100,3))
        self.assertEqual(task['skills'],['connected-app-tools'])
        detail['events'].append({'id':4,'kind':'unblocked','created_at':101})
        self.assertIsNone(recovery_task(detail))

    def test_malformed_skills_are_not_ignored(self):
        from task_capability_recovery import recovery_task
        with self.assertRaises(ValueError):
            recovery_task({'task':{'id':'t_one','skills':'not-json'},'events':[]})

class GuardianTests(unittest.TestCase):
    def test_guardian_uses_live_state_and_current_roster(self):
        from test_kanban_sync import WORKER, _target
        from unittest import mock
        sync=WORKER.KanbanSync(clock=lambda:1000)
        target=_target()
        sync.boards={target.runtime_id:[{'task_id':'t_one','status':'triage'}]}
        sync.extras={target.runtime_id:{'t_one':{'block_kind':'capability'}}}
        detail={'task':{'id':'t_one','status':'triage','assignee':'operations','skills':[]},
                'events':[{'id':3,'kind':'blocked','created_at':100,'payload':{'kind':'capability'}}]}
        with tempfile.TemporaryDirectory() as directory:
            sync._capability_recovery=CapabilityRecovery(pathlib.Path(directory))
            with mock.patch.object(WORKER.TaskOpRunner,'recovery_detail',return_value=detail), \
                 mock.patch.object(WORKER.RoutinesSync,'registered_profiles',return_value=['operations']), \
                 mock.patch.object(WORKER.TaskOpRunner,'capability_probe',return_value={'ready':True,'fingerprint':'a'*64,'changed_at':101}), \
                 mock.patch.object(WORKER,'capability_recovery_environment_ready',return_value=True), \
                 mock.patch.object(WORKER.TaskOpRunner,'resume_capability_task') as resume:
                sync.recover_capabilities(mock.Mock(),[target])
                resume.assert_called_once()
                sync.recover_capabilities(mock.Mock(),[target])
                resume.assert_called_once() # cadence also suppresses repeated work

    def test_removed_profile_is_not_probed_or_resumed(self):
        from test_kanban_sync import WORKER, _target
        from unittest import mock
        sync=WORKER.KanbanSync(clock=lambda:1000); target=_target()
        sync.boards={target.runtime_id:[{'task_id':'t_one','status':'blocked'}]}
        sync.extras={target.runtime_id:{'t_one':{'block_kind':'capability'}}}
        detail={'task':{'id':'t_one','status':'blocked','assignee':'removed'},
                'events':[{'id':1,'kind':'blocked','created_at':100,'payload':{'kind':'capability'}}]}
        with mock.patch.object(WORKER.TaskOpRunner,'recovery_detail',return_value=detail), \
             mock.patch.object(WORKER.RoutinesSync,'registered_profiles',return_value=[]), \
             mock.patch.object(WORKER.TaskOpRunner,'capability_probe') as probe:
            sync.recover_capabilities(mock.Mock(),[target])
            probe.assert_not_called()

class ProbeLockTests(unittest.TestCase):
    def test_schema_probe_does_not_take_board_lock(self):
        from test_kanban_sync import WORKER, _target
        from unittest import mock
        with mock.patch.object(WORKER,'KANBAN_CLI_LOCK') as lock, \
             mock.patch.object(WORKER.subprocess,'run',return_value=mock.Mock(returncode=0,stdout='{"ready":true}')):
            WORKER.TaskOpRunner().capability_probe(_target(),'operations',[])
            lock.__enter__.assert_not_called()

class DeploymentGateTests(unittest.TestCase):
    def test_recovery_waits_while_runtime_rollout_is_in_progress(self):
        from test_kanban_sync import WORKER
        from unittest import mock
        with mock.patch.object(WORKER.subprocess,'run',return_value=mock.Mock(returncode=3)):
            self.assertFalse(WORKER.capability_recovery_environment_ready())
        with mock.patch.object(WORKER.subprocess,'run',return_value=mock.Mock(returncode=0)):
            self.assertTrue(WORKER.capability_recovery_environment_ready())
        with mock.patch.object(WORKER.subprocess,'run',side_effect=FileNotFoundError):
            self.assertFalse(WORKER.capability_recovery_environment_ready())

    def test_loop_does_not_dispatch_until_deployment_gate_opens(self):
        from test_kanban_sync import WORKER, _target
        from unittest import mock
        bridge=mock.Mock(runtime_ids=['runtime'])
        runtime=mock.Mock();runtime.runtime.targets={'runtime':_target()}
        sync=mock.Mock();stop=mock.Mock();stop.wait.side_effect=[False,False,True]
        with mock.patch.object(WORKER,'SupabaseBridge'), \
             mock.patch.object(WORKER,'capability_recovery_environment_ready',side_effect=[False,True]):
            WORKER.capability_recovery_loop(bridge,runtime,sync,stop)
        sync.recover_capabilities.assert_called_once()

class AdmissionRaceTests(unittest.TestCase):
    def test_deployment_starting_after_probe_defers_without_spending_attempt(self):
        from task_capability_recovery import RecoveryDeferred
        with tempfile.TemporaryDirectory() as directory:
            recovery=CapabilityRecovery(pathlib.Path(directory))
            task=dict(id='t_one',status='triage',block_kind='capability',blocked_at=100,block_id=3,assignee='operations')
            probe=lambda:dict(ready=True,fingerprint='a'*64,changed_at=101)
            def defer(): raise RecoveryDeferred('deployment started before execution')
            self.assertEqual(recovery.consider('runtime/default',task,probe,defer),'deferred')
            self.assertEqual(recovery.consider('runtime/default',task,probe,lambda:None),'resumed')
