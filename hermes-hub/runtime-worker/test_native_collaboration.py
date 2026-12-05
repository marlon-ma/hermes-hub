import unittest
from native_collaboration import swarm_arguments, swarm_progress

class NativeCollaborationTests(unittest.TestCase):
    def test_swarm_uses_only_explicit_registered_profiles(self):
        payload = {'title': 'Research report', 'workers': [{'profile':'researcher','title':'Collect sources'}],
                   'verifier':'analyst', 'synthesizer':'writer', 'idempotency_key':'request-123'}
        args = swarm_arguments(payload, {'default','researcher','analyst','writer'})
        self.assertIn('--worker', args)
        self.assertIn('researcher:Collect sources', args)
        self.assertNotIn('--workers', args)
        self.assertEqual(args[-2:], ['--', 'Research report'])
        for forbidden in ('job-hunt','archived','unknown'):
            with self.assertRaises(PermissionError):
                swarm_arguments({**payload, 'verifier':forbidden}, {'researcher','analyst','writer'})

    def test_bad_or_ambiguous_worker_specs_never_reach_native_cli(self):
        for title in ('', 'title:injected-skill', 'line\nbreak'):
            with self.assertRaises(ValueError):
                swarm_arguments({'title':'Goal','workers':[{'profile':'researcher','title':title}], 'idempotency_key':'key'}, {'researcher'})

    def test_completed_planning_root_does_not_mean_completed_workflow(self):
        topology = {'root_id':'root','worker_ids':['a','b'],'verifier_id':'v','synthesizer_id':'s'}
        tasks = {'root':'done','a':'done','b':'running','v':'todo','s':'todo'}
        self.assertEqual(swarm_progress(topology,tasks), {'complete':False,'completed':1,'total':4,'missing':[]})
        self.assertTrue(swarm_progress(topology,{key:'done' for key in tasks})['complete'])
        self.assertFalse(swarm_progress(topology,{'root':'done','a':'done'})['complete'])

if __name__ == '__main__': unittest.main()
