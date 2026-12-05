import importlib.util
import pathlib
import sqlite3
import tempfile
import unittest


SCRIPT = pathlib.Path(__file__).with_name("migrate-legacy-slack-sessions.py")
SPEC = importlib.util.spec_from_file_location("migrate_legacy_slack_sessions", SCRIPT)
MODULE = importlib.util.module_from_spec(SPEC)
assert SPEC.loader is not None
SPEC.loader.exec_module(MODULE)


SESSION_SCHEMA = """
create table sessions (
  id text primary key,
  source text not null,
  session_key text,
  chat_id text,
  chat_type text,
  thread_id text,
  display_name text,
  origin_json text,
  expiry_finalized integer default 0,
  system_prompt_hash text,
  parent_session_id text references sessions(id),
  started_at real not null,
  message_count integer default 0,
  tool_call_count integer default 0,
  title text,
  profile_name text,
  last_activity_at real,
  handoff_state text
);
create unique index idx_sessions_title_unique on sessions(title) where title is not null;
create table messages (
  id integer primary key autoincrement,
  session_id text not null references sessions(id),
  role text not null,
  content text,
  tool_calls text,
  platform_message_id text,
  timestamp real not null
);
"""


class LegacySlackMigrationTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        root = pathlib.Path(self.temp.name)
        self.source = root / "source.db"
        self.destination = root / "destination.db"
        for path in (self.source, self.destination):
            connection = sqlite3.connect(path)
            connection.executescript(SESSION_SCHEMA)
            connection.close()

    def tearDown(self):
        self.temp.cleanup()

    def test_imports_only_slack_and_resets_live_routing(self):
        source = sqlite3.connect(self.source)
        source.execute(
            "insert into sessions (id,source,session_key,chat_id,chat_type,thread_id,"
            "display_name,expiry_finalized,system_prompt_hash,started_at,title,last_activity_at,"
            "handoff_state) values (?,?,?,?,?,?,?,?,?,?,?,?,?)",
            (
                "slack-1", "slack", "live-key", "C123", "group", "111.222",
                "Marlon", 0, "prompt-hash", 1.0, "Incident", 2.0, "running",
            ),
        )
        source.execute(
            "insert into sessions (id,source,started_at,title) values (?,?,?,?)",
            ("telegram-1", "telegram", 2.0, "Private"),
        )
        source.execute(
            "insert into messages (session_id,role,content,platform_message_id,timestamp) "
            "values (?,?,?,?,?)",
            ("slack-1", "user", "Solana gas incident", "msg-1", 1.1),
        )
        source.commit()
        source.close()

        result = MODULE.migrate(self.source, self.destination, apply=True)
        self.assertEqual(result["imported_sessions"], 1)
        self.assertEqual(result["imported_messages"], 1)

        destination = sqlite3.connect(self.destination)
        destination.row_factory = sqlite3.Row
        row = destination.execute("select * from sessions where id='slack-1'").fetchone()
        self.assertEqual(row["chat_id"], "C123")
        self.assertEqual(row["chat_type"], "group")
        self.assertIsNone(row["session_key"])
        self.assertIsNone(row["system_prompt_hash"])
        self.assertIsNone(row["last_activity_at"])
        self.assertIsNone(row["handoff_state"])
        self.assertEqual(row["profile_name"], "legacy-company-slack")
        self.assertEqual(row["expiry_finalized"], 1)
        self.assertIsNone(
            destination.execute("select 1 from sessions where id='telegram-1'").fetchone()
        )
        message = destination.execute(
            "select * from messages where session_id='slack-1'"
        ).fetchone()
        self.assertEqual(message["content"], "Solana gas incident")
        self.assertEqual(message["platform_message_id"], "msg-1")
        destination.close()

        repeated = MODULE.migrate(self.source, self.destination, apply=True)
        self.assertEqual(repeated["imported_sessions"], 0)
        self.assertEqual(repeated["existing_sessions"], 1)


if __name__ == "__main__":
    unittest.main()
