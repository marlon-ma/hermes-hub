"""Incident regressions against real SQLite and native task event shapes."""
import json
import pathlib
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from test_kanban_sync import WORKER


class SnapshotTests(unittest.TestCase):
    def test_latest_and_completed_are_bounded_and_scoped(self):
        with tempfile.TemporaryDirectory() as directory:
            path = pathlib.Path(directory).resolve() / 'kanban.db'
            c = sqlite3.connect(path)
            c.execute('create table task_runs(id integer primary key,task_id text,profile text,status text,outcome text,error text,summary text,started_at int,ended_at int)')
            c.executemany('insert into task_runs values(?,?,?,?,?,?,?,?,?)', [
                (1,'t_mine','operations','done','completed',None,'x'*9000,1,2),
                (2,'t_mine','operations','blocked','blocked','y'*3000,'missing tools',3,4),
                (3,'t_other','private','done','completed',None,'DO NOT RETURN',5,6),
            ])
            c.commit(); c.close()
            command = [sys.executable, '-c', WORKER.KanbanSync.RUN_SNAPSHOT_SCRIPT]
            result = subprocess.run(command, input=json.dumps({'path':str(path),'ids':['t_mine','t_missing']}),text=True,capture_output=True)
            self.assertEqual(result.returncode,0,result.stderr)
            data = json.loads(result.stdout)
            self.assertEqual(list(data), ['t_mine','t_missing'])
            self.assertEqual([r['id'] for r in data['t_mine']], [2,1])
            self.assertEqual(len(data['t_mine'][0]['error']),2000)
            self.assertEqual(len(data['t_mine'][1]['summary']),8000)
            self.assertEqual(data['t_missing'],[])
            self.assertNotIn('DO NOT RETURN',result.stdout)
            linked = path.with_name('linked.db'); linked.symlink_to(path)
            denied = subprocess.run(command,input=json.dumps({'path':str(linked),'ids':['t_other']}),text=True,capture_output=True)
            self.assertNotEqual(denied.returncode,0)
            c = sqlite3.connect(path)
            try:
                self.assertEqual(c.execute('select count(*) from task_runs').fetchone()[0],3)
            finally:
                c.close()

    def test_block_loop_event_keeps_the_reason(self):
        self.assertEqual(WORKER.KanbanSync._block_from_events({'events':[
            {'kind':'blocked','payload':{'kind':'needs_input','reason':'old'}},
            {'kind':'block_loop_detected','payload':{'kind':'capability','reason':'Missing cronjob'}}
        ]}), ('capability','Missing cronjob'))

    def test_board_extras_carry_bounded_block_reason(self):
        result=WORKER.KanbanSync.parse_task_extras(json.dumps({'t_one':{'block_kind':'capability','block_reason':'x'*3000}}))
        self.assertEqual(result['t_one'].get('block_reason'),'x'*2000)
