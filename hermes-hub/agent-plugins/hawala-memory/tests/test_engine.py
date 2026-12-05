import sqlite3
import tempfile
import unittest
from dataclasses import replace
from pathlib import Path
from types import SimpleNamespace

from context_memory.engine import (
    ContextMemoryStore,
    MemoryRecord,
    MemoryScope,
    MemoryStatus,
    SourceType,
)
from context_memory.selector import ContextSelector, SessionScopeResolver
from context_memory.ingest import ingest_approved_markdown
from context_memory.autonomous import (
    AutonomousMemoryPipeline,
    ExtractedCandidate,
    MemoryCurator,
)


class ContextMemoryStoreTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temp = tempfile.TemporaryDirectory()
        self.store = ContextMemoryStore(Path(self.temp.name) / "memory.db")

    def tearDown(self) -> None:
        self.store.close()
        self.temp.cleanup()

    def test_actor_search_never_returns_another_actor_memory(self) -> None:
        self.store.upsert(MemoryRecord.new(
            content="Alice prefers concise weekly incident updates.",
            scope=MemoryScope.ACTOR,
            actor_id="actor-alice",
            source_type=SourceType.EXPLICIT_FACT,
            authority=2,
            importance=2,
        ))
        self.store.upsert(MemoryRecord.new(
            content="Bob prefers detailed daily incident updates.",
            scope=MemoryScope.ACTOR,
            actor_id="actor-bob",
            source_type=SourceType.EXPLICIT_FACT,
            authority=2,
            importance=2,
        ))

        results = self.store.search("incident update preference", actor_id="actor-alice")

        self.assertEqual([record.actor_id for record in results], ["actor-alice"])

    def test_expired_and_superseded_memories_are_not_retrieved(self) -> None:
        active = MemoryRecord.new(
            content="Approved support policy requires source verification.",
            scope=MemoryScope.COMPANY,
            source_type=SourceType.APPROVED_KNOWLEDGE,
            authority=3,
            importance=3,
        )
        expired = MemoryRecord.new(
            content="Old support policy is no longer effective.",
            scope=MemoryScope.COMPANY,
            source_type=SourceType.APPROVED_KNOWLEDGE,
            authority=3,
            importance=3,
            status=MemoryStatus.EXPIRED,
        )
        superseded = MemoryRecord.new(
            content="Prior support policy was replaced.",
            scope=MemoryScope.COMPANY,
            source_type=SourceType.APPROVED_KNOWLEDGE,
            authority=3,
            importance=3,
            status=MemoryStatus.SUPERSEDED,
        )
        self.store.upsert(active)
        self.store.upsert(expired)
        self.store.upsert(superseded)

        results = self.store.search("support policy", actor_id="actor-alice")

        self.assertEqual([record.id for record in results], [active.id])

    def test_approved_company_memory_beats_newer_unreviewed_candidate(self) -> None:
        approved = MemoryRecord.new(
            content="Settlement policy requires a quoted amount before confirmation.",
            scope=MemoryScope.COMPANY,
            source_type=SourceType.APPROVED_KNOWLEDGE,
            authority=3,
            importance=3,
            observed_at=1_000,
        )
        candidate = MemoryRecord.new(
            content="Settlement policy does not need a quote according to a recent chat.",
            scope=MemoryScope.COMPANY,
            source_type=SourceType.SESSION_SUMMARY,
            authority=0,
            importance=1,
            observed_at=9_999_999_999,
            status=MemoryStatus.CANDIDATE,
        )
        self.store.upsert(approved)
        self.store.upsert(candidate)

        results = self.store.search("settlement policy quote", actor_id="actor-alice")

        self.assertEqual([record.id for record in results], [approved.id])

    def test_local_query_normalizes_common_plural_forms(self) -> None:
        record = MemoryRecord.new(
            content="Approved refunds require source verification.",
            scope=MemoryScope.COMPANY,
            source_type=SourceType.APPROVED_KNOWLEDGE,
            authority=3,
            importance=3,
        )
        self.store.upsert(record)

        results = self.store.search("refund policy", actor_id="actor-alice")

        self.assertEqual([item.id for item in results], [record.id])

    def test_opens_unified_distilled_store(self) -> None:
        """The engine shares the personal_import memory.db (unified store)."""
        db_path = Path(self.temp.name) / "unified.db"
        conn = sqlite3.connect(db_path)
        conn.executescript("""
        CREATE TABLE memories (
            id TEXT PRIMARY KEY,
            content TEXT NOT NULL,
            scope TEXT NOT NULL,
            actor_id TEXT,
            project_id TEXT,
            thread_id TEXT,
            source_type TEXT NOT NULL DEFAULT '',
            source_anchor TEXT NOT NULL DEFAULT '',
            authority INTEGER NOT NULL DEFAULT 0,
            importance INTEGER NOT NULL DEFAULT 0,
            status TEXT NOT NULL DEFAULT 'candidate',
            observed_at TEXT NOT NULL DEFAULT '',
            valid_from TEXT,
            valid_to TEXT,
            retrieval_count INTEGER NOT NULL DEFAULT 0,
            sensitivity TEXT NOT NULL DEFAULT 'none',
            metadata TEXT NOT NULL DEFAULT '{}'
        );
        INSERT INTO memories (
            id, content, scope, actor_id, source_type, source_anchor,
            authority, importance, status, observed_at, retrieval_count,
            sensitivity, metadata
        ) VALUES (
            'm1', 'User prefers concise updates in Chinese.', 'actor', 'u1',
            'imported_archive', 'archive://c1', 1, 3, 'approved',
            '2026-06-01T12:00:00.000000Z', 5, 'none',
            '{"kind":"preference","durability":0.9}'
        );
        """)
        conn.commit()
        conn.close()

        store = ContextMemoryStore(db_path)
        try:
            # Plugin-only columns were added without breaking the store.
            columns = {
                str(row["name"])
                for row in store._conn.execute("PRAGMA table_info(memories)").fetchall()
            }
            self.assertIn("created_at", columns)
            self.assertIn("last_retrieved_at", columns)
            results = store.search("update preference language", actor_id="u1")
            self.assertEqual([record.id for record in results], ["m1"])
            self.assertAlmostEqual(
                results[0].observed_at,
                1780315200.0,
                delta=1,
            )
            self.assertEqual(results[0].retrieval_count, 5)
        finally:
            store.close()

    def test_durable_facts_do_not_decay(self) -> None:
        now = 1_800_000_000.0
        durable = MemoryRecord.new(
            content="User is a founding engineer at Hawala.",
            scope=MemoryScope.ACTOR, actor_id="u1",
            source_type=SourceType.IMPORTED_ARCHIVE,
            importance=3, observed_at=now - 400 * 86_400,
            metadata='{"kind":"fact","durability":0.95}',
        )
        ephemeral = MemoryRecord.new(
            content="User is preparing for a job interview next week.",
            scope=MemoryScope.ACTOR, actor_id="u1",
            source_type=SourceType.IMPORTED_ARCHIVE,
            importance=3, observed_at=now - 400 * 86_400,
            metadata='{"kind":"fact","durability":0.15}',
        )
        scored_durable = ContextMemoryStore._score("user", durable, now)
        scored_ephemeral = ContextMemoryStore._score("user", ephemeral, now)
        self.assertGreaterEqual(scored_durable.recency, 0.99)
        self.assertLess(scored_ephemeral.recency, 0.6)
        self.assertGreaterEqual(scored_ephemeral.recency, 0.3)  # soft floor

    def test_retrieval_usage_boosts_importance(self) -> None:
        now = 1_800_000_000.0
        unused = MemoryRecord.new(
            content="User tracks the Fintech Pulse digest.",
            scope=MemoryScope.ACTOR, actor_id="u1",
            source_type=SourceType.IMPORTED_ARCHIVE,
            importance=1, observed_at=now - 10 * 86_400,
            metadata='{"kind":"project","durability":0.7}',
        )
        well_used = replace(
            MemoryRecord.new(
                content="User tracks the Fintech Pulse digest.",
                scope=MemoryScope.ACTOR, actor_id="u1",
                source_type=SourceType.IMPORTED_ARCHIVE,
                importance=1, observed_at=now - 10 * 86_400,
                metadata='{"kind":"project","durability":0.7}',
            ),
            retrieval_count=80,
        )
        unused_score = ContextMemoryStore._score("fintech digest", unused, now).score
        used_score = ContextMemoryStore._score("fintech digest", well_used, now).score
        self.assertGreater(used_score, unused_score)

    def test_last_retrieval_drives_freshness(self) -> None:
        now = 1_800_000_000.0
        idle = MemoryRecord.new(
            content="User prefers dark mode.",
            scope=MemoryScope.ACTOR, actor_id="u1",
            source_type=SourceType.IMPORTED_ARCHIVE,
            observed_at=now - 120 * 86_400,
            metadata='{"kind":"preference","durability":0.5}',
        )
        just_used = replace(
            MemoryRecord.new(
                content="User prefers dark mode.",
                scope=MemoryScope.ACTOR, actor_id="u1",
                source_type=SourceType.IMPORTED_ARCHIVE,
                observed_at=now - 120 * 86_400,
                metadata='{"kind":"preference","durability":0.5}',
            ),
            last_retrieved_at=now - 3600,
        )
        idle_recency = ContextMemoryStore._score("dark mode", idle, now).recency
        used_recency = ContextMemoryStore._score("dark mode", just_used, now).recency
        self.assertGreater(used_recency, idle_recency)

    def test_approved_markdown_import_is_idempotent_and_uses_line_anchors(self) -> None:
        source = Path(self.temp.name) / "approved.md"
        source.write_text("# Company Knowledge\n\n- Refunds require source verification.\n- Incidents need an owner.\n")

        first = ingest_approved_markdown(source, self.store)
        second = ingest_approved_markdown(source, self.store)
        records = self.store.search("refund source verification", actor_id="actor-alice")

        self.assertEqual(first, 2)
        self.assertEqual(second, 2)
        self.assertEqual(len(records), 1)
        self.assertEqual(records[0].source_anchor, f"{source}#L3")

    def test_selector_fails_closed_without_a_resolved_actor(self) -> None:
        selector = ContextSelector(self.store, resolver=lambda _session: None)
        request = [
            {"role": "system", "content": "system rules"},
            {"role": "user", "content": "refund policy"},
        ]

        selected = selector.select(request, session_id="unknown", query="refund policy")

        self.assertEqual(selected, request)

    def test_selector_injects_only_scoped_approved_memory_without_mutating_transcript(self) -> None:
        self.store.upsert(MemoryRecord.new(
            content="Approved refund policy requires source verification.",
            scope=MemoryScope.COMPANY,
            source_type=SourceType.APPROVED_KNOWLEDGE,
            authority=3,
            importance=3,
            source_anchor="knowledge:refund-v2",
        ))
        self.store.upsert(MemoryRecord.new(
            content="Another actor's refund exception.",
            scope=MemoryScope.ACTOR,
            actor_id="actor-bob",
            source_type=SourceType.EXPLICIT_FACT,
            authority=2,
            importance=2,
        ))
        selector = ContextSelector(
            self.store,
            resolver=lambda _session: {"actor_id": "actor-alice", "thread_id": "thread-1"},
        )
        request = [
            {"role": "system", "content": "system rules"},
            {"role": "user", "content": "what is the refund policy?"},
        ]
        original = [message.copy() for message in request]

        selected = selector.select(request, session_id="s-1", query="refund policy")

        self.assertEqual(request, original)
        self.assertEqual(selected[0], request[0])
        self.assertEqual(selected[-1], request[-1])
        self.assertEqual(selected[1]["role"], "system")
        self.assertIn("Approved refund policy", selected[1]["content"])
        self.assertNotIn("Another actor", selected[1]["content"])

    def test_project_and_thread_memories_require_their_exact_scope(self) -> None:
        project = MemoryRecord.new(
            content="Card migration uses a staged reconciliation rollout.",
            scope=MemoryScope.PROJECT,
            project_id="cards",
            source_type=SourceType.PROJECT_DECISION,
            authority=2,
            importance=3,
        )
        thread = MemoryRecord.new(
            content="This incident thread has a temporary mitigation.",
            scope=MemoryScope.THREAD,
            thread_id="incident-42",
            source_type=SourceType.PROJECT_DECISION,
            authority=2,
            importance=2,
        )
        self.store.upsert(project)
        self.store.upsert(thread)

        project_results = self.store.search(
            "staged reconciliation rollout", actor_id="actor-alice", project_id="cards"
        )
        thread_results = self.store.search(
            "temporary mitigation", actor_id="actor-alice", thread_id="incident-42"
        )
        no_scope_results = self.store.search(
            "staged reconciliation temporary mitigation", actor_id="actor-alice"
        )

        self.assertEqual([record.id for record in project_results], [project.id])
        self.assertEqual([record.id for record in thread_results], [thread.id])
        self.assertEqual(no_scope_results, [])

    def test_two_agent_pipeline_promotes_only_trusted_actor_scope(self) -> None:
        class FakeLlm:
            def __init__(self) -> None:
                self.calls = 0
                self.responses = [
                    {"tldr": "Employee asked to keep incident updates concise.", "candidates": [{
                        "content": "The employee prefers concise incident updates.",
                        "scope": "actor", "durability": 0.94,
                        "confidence": 0.92, "importance": 2,
                    }]},
                    {"reviews": [{"index": 0, "retain": True, "durability": 0.91, "confidence": 0.90,
                     "importance": 2, "reason": "stable recurring preference"}]},
                ]

            def complete_structured(self, **_kwargs):
                self.calls += 1
                return SimpleNamespace(parsed=self.responses.pop(0))

        llm = FakeLlm()
        pipeline = AutonomousMemoryPipeline(self.store, llm)
        results = pipeline.process(
            transcript="user: keep incident updates concise",
            session_id="s-1",
            scope={"actor_id": "actor-alice", "thread_id": "thread-1"},
        )

        self.assertEqual([item.decision for item in results], ["promoted"])
        record = results[0].record
        self.assertEqual(record.scope, MemoryScope.ACTOR)
        self.assertEqual(record.actor_id, "actor-alice")
        self.assertEqual(record.status, MemoryStatus.APPROVED)
        self.assertNotEqual(record.scope, MemoryScope.COMPANY)
        self.assertEqual(llm.calls, 2)
        summary = self.store.get_session_summary("s-1", actor_id="actor-alice")
        self.assertEqual(summary, "Employee asked to keep incident updates concise.")

    def test_curator_autopromotes_safe_actor_candidate_with_audit_event(self) -> None:
        curator = MemoryCurator(self.store)
        candidate = ExtractedCandidate(
            content="The employee prefers concise incident updates.",
            scope=MemoryScope.ACTOR,
            actor_id="actor-alice",
            source_anchor="session:s-1#turn-4",
            durability=0.95,
            confidence=0.93,
            importance=2,
        )

        result = curator.curate(candidate)
        recalled = self.store.search("concise incident update", actor_id="actor-alice")

        self.assertEqual(result.decision, "promoted")
        self.assertEqual(result.record.status, MemoryStatus.APPROVED)
        self.assertEqual([record.id for record in recalled], [result.record.id])
        self.assertEqual(self.store.curation_event_count(result.record.id), 1)

    def test_curator_never_autopromotes_private_session_to_company_scope(self) -> None:
        curator = MemoryCurator(self.store)
        candidate = ExtractedCandidate(
            content="The company should change incident escalation policy.",
            scope=MemoryScope.COMPANY,
            actor_id="actor-alice",
            source_anchor="session:s-private#turn-2",
            durability=0.98,
            confidence=0.98,
            importance=3,
        )

        result = curator.curate(candidate)
        recalled = self.store.search("incident escalation policy", actor_id="actor-alice")

        self.assertEqual(result.decision, "held")
        self.assertEqual(result.record.status, MemoryStatus.CANDIDATE)
        self.assertEqual(recalled, [])

    def test_curator_rejects_sensitive_candidate_before_any_scope_promotion(self) -> None:
        curator = MemoryCurator(self.store)
        candidate = ExtractedCandidate(
            content="Customer KYC document exception was accepted for this account.",
            scope=MemoryScope.ACTOR,
            actor_id="actor-alice",
            source_anchor="session:s-1#turn-7",
            durability=0.95,
            confidence=0.95,
            importance=3,
        )

        result = curator.curate(candidate)

        self.assertEqual(result.decision, "rejected")
        self.assertEqual(result.record.status, MemoryStatus.REJECTED)
        self.assertEqual(self.store.search("KYC exception", actor_id="actor-alice"), [])

    def test_context_budget_returns_whole_ranked_records_without_crossing_budget(self) -> None:
        short = MemoryRecord.new(
            content="The approved refund policy has a source anchor.",
            scope=MemoryScope.COMPANY,
            source_type=SourceType.APPROVED_KNOWLEDGE,
            authority=3,
            importance=3,
        )
        long = MemoryRecord.new(
            content="Approved refund policy " + "details " * 100,
            scope=MemoryScope.COMPANY,
            source_type=SourceType.APPROVED_KNOWLEDGE,
            authority=3,
            importance=3,
        )
        self.store.upsert(short)
        self.store.upsert(long)

        selection = self.store.select_for_context(
            "approved refund policy",
            actor_id="actor-alice",
            budget_chars=len(short.content) + 64,
        )

        self.assertEqual([record.id for record in selection.records], [short.id])
        self.assertIn("[company/approved_knowledge]", selection.rendered)
        self.assertLessEqual(len(selection.rendered), len(short.content) + 64)


class ImportedArchiveTests(unittest.TestCase):
    """Memories written by the Know Yourself importer must load and rank."""

    def setUp(self) -> None:
        self.temp = tempfile.TemporaryDirectory()
        self.store = ContextMemoryStore(Path(self.temp.name) / "memory.db")

    def tearDown(self) -> None:
        self.store.close()
        self.temp.cleanup()

    def test_imported_archive_memories_are_readable_and_selectable(self) -> None:
        self.store.upsert(MemoryRecord.new(
            content="The user renewed their EAD work authorization in August 2026.",
            scope=MemoryScope.ACTOR,
            actor_id="U-OWNER",
            source_type=SourceType.IMPORTED_ARCHIVE,
            source_anchor="archive://conv-1#chunk0",
            authority=1,
            importance=2,
            status=MemoryStatus.APPROVED,
        ))

        records = self.store.search("EAD work authorization", actor_id="U-OWNER")
        selection = self.store.select_for_context(
            "EAD work authorization", actor_id="U-OWNER", budget_chars=2400
        )

        self.assertEqual(len(records), 1)
        self.assertIs(records[0].source_type, SourceType.IMPORTED_ARCHIVE)
        self.assertIn("[actor/imported_archive]", selection.rendered)


class SessionScopeResolverTests(unittest.TestCase):
    """Identity binding for single-tenant runtimes, and fail-closed otherwise."""

    def setUp(self) -> None:
        self.temp = tempfile.TemporaryDirectory()
        self.state_db = Path(self.temp.name) / "state.db"
        connection = sqlite3.connect(self.state_db)
        connection.execute(
            "CREATE TABLE sessions (id TEXT PRIMARY KEY, user_id TEXT, thread_id TEXT, cwd TEXT)"
        )
        connection.execute(
            "INSERT INTO sessions VALUES ('s-known', 'U-REAL', 'T-1', '/work')"
        )
        connection.execute("INSERT INTO sessions VALUES ('s-anon', NULL, NULL, '/work')")
        connection.commit()
        connection.close()

    def tearDown(self) -> None:
        self.temp.cleanup()

    def test_without_default_actor_unidentified_sessions_resolve_to_nothing(self) -> None:
        resolver = SessionScopeResolver(self.state_db)

        self.assertIsNone(resolver("s-anon"))
        self.assertIsNone(resolver("s-missing"))
        self.assertIsNone(resolver(""))

    def test_default_actor_covers_unidentified_sessions_only(self) -> None:
        resolver = SessionScopeResolver(self.state_db, default_actor_id="U-OWNER")

        self.assertEqual(resolver("s-anon"), {"actor_id": "U-OWNER"})
        self.assertEqual(resolver("s-missing"), {"actor_id": "U-OWNER"})
        # A session that carries its own identity still wins.
        self.assertEqual(
            resolver("s-known"), {"actor_id": "U-REAL", "thread_id": "T-1"}
        )

    def test_blank_default_actor_is_treated_as_unset(self) -> None:
        self.assertIsNone(SessionScopeResolver(self.state_db, default_actor_id="  ")("s-anon"))

    def test_default_actor_applies_when_state_db_is_absent(self) -> None:
        resolver = SessionScopeResolver(
            Path(self.temp.name) / "missing.db", default_actor_id="U-OWNER"
        )

        self.assertEqual(resolver("s-anon"), {"actor_id": "U-OWNER"})
        self.assertIsNone(SessionScopeResolver(Path(self.temp.name) / "missing.db")("s-anon"))


if __name__ == "__main__":
    unittest.main()
