import unittest
from native_scope import ProfileScope, BoardScope

class NativeScopeTests(unittest.TestCase):
    def test_default_is_explicit_and_never_uses_current_pointer(self):
        self.assertEqual(ProfileScope().home, '/opt/data')
        self.assertEqual(ProfileScope('researcher').home, '/opt/data/profiles/researcher')
        self.assertNotEqual(ProfileScope().key('r', 'j'), ProfileScope('researcher').key('r', 'j'))
        self.assertEqual(BoardScope().cli_args, ['--board', 'default'])
        self.assertNotEqual(BoardScope().key('r', 't'), BoardScope('research').key('r', 't'))

    def test_board_paths_match_native_default_and_named_layout(self):
        self.assertEqual(BoardScope().database_path, '/opt/data/kanban.db')
        self.assertEqual(BoardScope('research').database_path, '/opt/data/kanban/boards/research/kanban.db')
        self.assertEqual(BoardScope('research').directory, '/opt/data/kanban/boards/research')

    def test_invalid_scope_fails_closed(self):
        for value in ('', '../default', '/tmp', 'a/b', 'a\\b', 'a\x00b', 'a' * 65):
            for scope in (ProfileScope, BoardScope):
                with self.subTest(value=value, scope=scope):
                    with self.assertRaises(ValueError): scope(value)

if __name__ == '__main__': unittest.main()

class BoardReadGuardTests(unittest.TestCase):
    def test_named_board_guard_rejects_missing_symlink_and_nonregular_database(self):
        import pathlib
        import subprocess
        import sys
        import tempfile
        with tempfile.TemporaryDirectory() as directory:
            root = pathlib.Path(directory).resolve()
            board = root / 'board'
            board.mkdir()
            database = board / 'kanban.db'
            command = BoardScope('research').guarded_command([sys.executable, '-c', "print('read started')"])
            command[3] = str(database)
            def run():
                return subprocess.run(command, capture_output=True, text=True, timeout=5)
            self.assertNotEqual(run().returncode, 0)
            self.assertFalse(database.exists(), 'read guard must not create a missing board')
            database.write_bytes(b'placeholder')
            self.assertEqual(run().stdout.strip(), 'read started')
            database.unlink()
            other = root / 'other.db'
            other.write_bytes(b'other board')
            database.symlink_to(other)
            self.assertNotEqual(run().returncode, 0)
            database.unlink()
            database.mkdir()
            self.assertNotEqual(run().returncode, 0)
            database.rmdir()
            board.rmdir()
            other_board = root / 'other-board'
            other_board.mkdir()
            (other_board / 'kanban.db').write_bytes(b'other board')
            board.symlink_to(other_board, target_is_directory=True)
            self.assertNotEqual(run().returncode, 0)
