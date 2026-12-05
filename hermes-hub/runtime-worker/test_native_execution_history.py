import json
import os
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from native_execution_history import READ_EXECUTIONS, execution_command

class NativeExecutionHistoryTests(unittest.TestCase):
    def read(self, path, kind, scope):
        script = READ_EXECUTIONS
        result = subprocess.run([sys.executable,'-c',script,str(path),kind,scope],capture_output=True,text=True)
        return result

    def test_cron_filters_exact_id_and_preserves_native_status(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp).resolve(); path=root/'executions.db'
            db=sqlite3.connect(path)
            db.execute('CREATE TABLE executions(id TEXT,job_id TEXT,source TEXT,status TEXT,claimed_at TEXT,started_at TEXT,finished_at TEXT,error TEXT)')
            db.executemany('INSERT INTO executions VALUES(?,?,?,?,?,?,?,?)', [('run1','same','scheduler','unknown','2026-09-09',None,None,'interrupted'),('run2','other','manual','completed','2026-09-09',None,None,None)])
            db.commit();db.close()
            result=self.read(path,'cron','same')
            self.assertEqual(result.returncode,0,result.stderr)
            rows=json.loads(result.stdout)['runs']
            self.assertEqual([r['id'] for r in rows],['run1'])
            self.assertEqual(rows[0]['status'],'unknown')
            self.assertNotIn('output_file',rows[0])

    def test_task_run_executor_not_current_assignee_controls_history(self):
        with tempfile.TemporaryDirectory() as tmp:
            path=Path(tmp).resolve()/'kanban.db';db=sqlite3.connect(path)
            db.execute('CREATE TABLE tasks(id TEXT,title TEXT,assignee TEXT)')
            db.execute('CREATE TABLE task_runs(id INTEGER,task_id TEXT,profile TEXT,status TEXT,outcome TEXT,started_at INTEGER,ended_at INTEGER,summary TEXT,error TEXT)')
            db.execute("INSERT INTO tasks VALUES('same','Research','writer')")
            db.executemany('INSERT INTO task_runs VALUES(?,?,?,?,?,?,?,?,?)',[(1,'same','researcher','done','completed',1,2,'result',None),(2,'same','writer','running',None,3,None,None,None)])
            db.commit();db.close()
            result=self.read(path,'kanban','researcher')
            self.assertEqual(result.returncode,0,result.stderr)
            rows=json.loads(result.stdout)['runs'];self.assertEqual([r['id'] for r in rows],[1])
            self.assertEqual(rows[0]['profile'],'researcher')

    def test_missing_and_symlink_stores_never_initialize_or_fallback(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp).resolve();missing=root/'missing.db'
            result=self.read(missing,'cron','same')
            self.assertFalse(json.loads(result.stdout)['available']);self.assertFalse(missing.exists())
            alias=root/'alias.db';alias.symlink_to(missing)
            self.assertNotEqual(self.read(alias,'cron','same').returncode,0)
            self.assertFalse(missing.exists())

    def test_leaf_swapped_to_symlink_before_sqlite_open_is_rejected(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            path, other = root / 'executions.db', root / 'other.db'
            for store in (path, other):
                db = sqlite3.connect(store)
                db.execute('CREATE TABLE executions(id TEXT,job_id TEXT,source TEXT,status TEXT,claimed_at TEXT,started_at TEXT,finished_at TEXT,error TEXT)')
                db.execute("INSERT INTO executions VALUES('other','same','scheduler','completed','2026-09-09',NULL,NULL,NULL)")
                db.commit(); db.close()
            # Swap after the nofollow Python open and immediately before the
            # actual SQLite open. Only SQLite OPEN_NOFOLLOW can reject this.
            script = READ_EXECUTIONS.replace('connection = pointer()',
                "os.unlink(path)\nos.symlink(" + repr(str(other)) + ", path)\nconnection = pointer()")
            result = subprocess.run([sys.executable, '-c', script, str(path), 'cron', 'same'],
                                    capture_output=True, text=True, timeout=10)
            self.assertNotEqual(result.returncode, 0)
            self.assertNotIn('"runs"', result.stdout)
            self.assertIn('unsafe', result.stderr)

    def test_live_wal_commits_are_visible_without_checkpoint_or_database_changes(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp).resolve() / 'executions.db'
            db = sqlite3.connect(path)
            self.assertEqual(db.execute('PRAGMA journal_mode=WAL').fetchone()[0], 'wal')
            db.execute('CREATE TABLE executions(id TEXT,job_id TEXT,source TEXT,status TEXT,claimed_at TEXT,started_at TEXT,finished_at TEXT,error TEXT)')
            db.commit()
            db.execute('PRAGMA wal_checkpoint(TRUNCATE)')
            db.execute("INSERT INTO executions VALUES('wal-run','same','scheduler','running','2026-09-09',NULL,NULL,NULL)")
            db.commit()
            before_db, before_wal = path.read_bytes(), Path(str(path) + '-wal').read_bytes()
            try:
                result = self.read(path, 'cron', 'same')
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual([r['id'] for r in json.loads(result.stdout)['runs']], ['wal-run'])
                self.assertEqual(path.read_bytes(), before_db)
                self.assertEqual(Path(str(path) + '-wal').read_bytes(), before_wal)
            finally:
                db.close()

    def test_scoped_paths_are_explicit(self):
        command=execution_command('cron','researcher',job_id='same')
        self.assertEqual(command[-3:],['/opt/data/profiles/researcher/cron/executions.db','cron','same'])
        self.assertEqual(execution_command('kanban','researcher','work')[-3:],['/opt/data/kanban/boards/work/kanban.db','kanban','researcher'])
        with self.assertRaises(ValueError):execution_command('cron','../default')

if __name__=='__main__':unittest.main()
