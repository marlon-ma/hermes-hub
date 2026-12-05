"""LearningProposalSync mirrors agent-drafted proposals out of personal
containers into the owner-only staging table, and cleans up resolved drafts.

The docker envelope is faked with an in-memory container filesystem driven at
the `_exec` seam; the Supabase side is a scripted FakeBridge. The trust
boundary under test: mirroring only ever calls the owner-scoped definer RPCs,
never a company-visible table.
"""
from __future__ import annotations

import json
import unittest

import learning_proposal_sync
from learning_proposal_sync import (
    MAX_PENDING,
    PROPOSALS_DIR,
    SCOUT_SKILL_PATH,
    LearningProposalSync,
)

RUNTIME_ID = "11111111-1111-4111-8111-111111111111"


class Completed:
    def __init__(self, returncode=0, stdout="", stderr="") -> None:
        self.returncode = returncode
        self.stdout = stdout
        self.stderr = stderr


class FakeContainer:
    """Answers the exact shell shapes the sync issues."""

    def __init__(self, files: dict[str, str] | None = None) -> None:
        self.files = dict(files or {})
        self.removed: list[str] = []

    def exec(self, args, stdin=None):
        command = args[-1] if args and args[0] == "sh" else " ".join(args)
        if args[0] == "sh" and f"ls {PROPOSALS_DIR}" in command:
            names = sorted(
                path.rsplit("/", 1)[1]
                for path in self.files
                if path.startswith(f"{PROPOSALS_DIR}/")
            )
            return Completed(stdout="\n".join(names))
        if args[0] == "cat":
            path = args[1]
            if path in self.files:
                return Completed(stdout=self.files[path])
            return Completed(returncode=1, stderr="No such file")
        if args[0] == "rm":
            path = args[-1]
            self.removed.append(path)
            self.files.pop(path, None)
            return Completed()
        if args[0] == "sh" and f"test -f {SCOUT_SKILL_PATH}" in command:
            return Completed(stdout="ok" if SCOUT_SKILL_PATH in self.files else "")
        if args[0] == "sh" and f"cat > '{SCOUT_SKILL_PATH}'" in command:
            self.files[SCOUT_SKILL_PATH] = stdin or ""
            return Completed()
        raise AssertionError(f"unexpected exec: {args}")


class FakeTarget:
    def __init__(self, container: FakeContainer, workspace_mode="personal") -> None:
        self.runtime_id = RUNTIME_ID
        self.container_ref = "hermes-marlon-personal"
        self.workspace_mode = workspace_mode
        self._container = container


class HttpFailure(Exception):
    def __init__(self, status: int) -> None:
        super().__init__(f"({status})")
        self.status = status


class FakeBridge:
    def __init__(self, cleared=None, fail_status: int | None = None) -> None:
        self.calls: list[tuple[str, dict]] = []
        self.cleared = cleared or []
        self.fail_status = fail_status

    def rest(self, table, *, method="GET", query=None, payload=None, prefer=None):
        self.calls.append((table, payload or {}))
        if table == "rpc/mirror_personal_learning_proposal" and self.fail_status:
            raise HttpFailure(self.fail_status)
        if table == "rpc/claim_cleared_learning_proposals":
            return self.cleared
        return "22222222-2222-4222-8222-222222222222"


def sync_for(container: FakeContainer) -> LearningProposalSync:
    sync = LearningProposalSync(clock=lambda: 0.0)
    sync._exec = (  # type: ignore[method-assign]
        lambda target, args, stdin=None, timeout=30: target._container.exec(args, stdin)
    )
    return sync


def proposal_json(title="Refund runbook", **overrides) -> str:
    document = {
        "title": title,
        "summary": "Recurring refund question",
        "content": "Refunds over 48h escalate to ops.",
        "source_conversation_id": "conv-1",
        "created_at": "2026-08-07T04:00:00Z",
    }
    document.update(overrides)
    return json.dumps(document)


class LearningProposalSyncTest(unittest.TestCase):
    def test_mirrors_pending_proposals_and_installs_skill(self) -> None:
        container = FakeContainer({
            f"{PROPOSALS_DIR}/01AAA.json": proposal_json(),
            f"{PROPOSALS_DIR}/01BBB.json": proposal_json(title="KYC escalation"),
        })
        bridge = FakeBridge()
        handled = sync_for(container).sync_all(bridge, [FakeTarget(container)])
        self.assertEqual(handled, 2)
        self.assertIn(SCOUT_SKILL_PATH, container.files)  # scout skill installed
        mirrors = [payload for table, payload in bridge.calls
                   if table == "rpc/mirror_personal_learning_proposal"]
        self.assertEqual(len(mirrors), 2)
        self.assertEqual(mirrors[0]["target_runtime_id"], RUNTIME_ID)
        self.assertEqual(mirrors[0]["target_proposal_ref"], "01AAA")
        self.assertEqual(mirrors[0]["target_title"], "Refund runbook")
        # Reconciliation reports exactly the live refs.
        expire = [payload for table, payload in bridge.calls
                  if table == "rpc/expire_missing_learning_proposals"]
        self.assertEqual(expire[0]["live_refs"], ["01AAA", "01BBB"])

    def test_cap_removes_oldest_beyond_three(self) -> None:
        container = FakeContainer({
            f"{PROPOSALS_DIR}/0{index}.json": proposal_json(title=f"P{index}")
            for index in range(1, 6)
        })
        bridge = FakeBridge()
        sync_for(container).sync_all(bridge, [FakeTarget(container)])
        # Oldest two auto-expired (name order == time order for ULIDs)…
        self.assertEqual(
            container.removed,
            [f"{PROPOSALS_DIR}/01.json", f"{PROPOSALS_DIR}/02.json"],
        )
        # …and only the newest MAX_PENDING were mirrored.
        mirrors = [payload for table, payload in bridge.calls
                   if table == "rpc/mirror_personal_learning_proposal"]
        self.assertEqual(len(mirrors), MAX_PENDING)
        self.assertEqual(mirrors[0]["target_proposal_ref"], "03")

    def test_resolved_proposals_get_their_files_deleted(self) -> None:
        container = FakeContainer({f"{PROPOSALS_DIR}/01AAA.json": proposal_json()})
        bridge = FakeBridge(cleared=[
            {"proposal_ref": "01AAA", "proposal_status": "submitted"},
            {"proposal_ref": "bad/../ref", "proposal_status": "dismissed"},  # never a path
        ])
        handled = sync_for(container).sync_all(bridge, [FakeTarget(container)])
        self.assertEqual(container.removed, [f"{PROPOSALS_DIR}/01AAA.json"])
        self.assertGreaterEqual(handled, 1)

    def test_invalid_documents_are_skipped(self) -> None:
        container = FakeContainer({
            f"{PROPOSALS_DIR}/01AAA.json": "not json",
            f"{PROPOSALS_DIR}/01BBB.json": json.dumps({"title": "", "content": "x"}),
            f"{PROPOSALS_DIR}/01CCC.json": proposal_json(),
        })
        bridge = FakeBridge()
        sync_for(container).sync_all(bridge, [FakeTarget(container)])
        mirrors = [payload for table, payload in bridge.calls
                   if table == "rpc/mirror_personal_learning_proposal"]
        self.assertEqual(len(mirrors), 1)
        self.assertEqual(mirrors[0]["target_proposal_ref"], "01CCC")

    def test_company_targets_are_never_scanned(self) -> None:
        container = FakeContainer({f"{PROPOSALS_DIR}/01AAA.json": proposal_json()})
        bridge = FakeBridge()
        handled = sync_for(container).sync_all(
            bridge, [FakeTarget(container, workspace_mode="company")]
        )
        self.assertEqual(handled, 0)
        self.assertEqual(bridge.calls, [])

    def test_missing_migration_404_is_quiet(self) -> None:
        container = FakeContainer({f"{PROPOSALS_DIR}/01AAA.json": proposal_json()})
        bridge = FakeBridge(fail_status=404)
        handled = sync_for(container).sync_all(bridge, [FakeTarget(container)])
        self.assertEqual(handled, 0)  # no crash, waits for the migration

    def test_clamps_oversized_fields(self) -> None:
        container = FakeContainer({
            f"{PROPOSALS_DIR}/01AAA.json": proposal_json(
                title="t" * 500, summary="s" * 5000, content="c" * 30000
            ),
        })
        bridge = FakeBridge()
        sync_for(container).sync_all(bridge, [FakeTarget(container)])
        payload = [p for table, p in bridge.calls
                   if table == "rpc/mirror_personal_learning_proposal"][0]
        self.assertEqual(len(payload["target_title"]), 160)
        self.assertEqual(len(payload["target_summary"]), 1000)
        self.assertEqual(len(payload["target_content"]), 20000)

    def test_exec_failure_listing_proposals_does_not_expire_everything(self) -> None:
        """L5 regression: `docker exec` failing (container restarting, daemon
        hiccup) must not be treated the same as "no pending proposals" — that
        used to wipe out every pending proposal via
        expire_missing_learning_proposals(live_refs=[]) (`proposal_ref <>
        all('{}')` matches every row), and since the mirror RPC is `on
        conflict do nothing`, the rows never recover even after the
        container comes back."""

        class FlakyContainer(FakeContainer):
            def exec(self, args, stdin=None):
                command = args[-1] if args and args[0] == "sh" else " ".join(args)
                if args[0] == "sh" and f"ls {PROPOSALS_DIR}" in command:
                    return Completed(returncode=1, stderr="OCI runtime exec failed")
                return super().exec(args, stdin)

        flaky = FlakyContainer({f"{PROPOSALS_DIR}/01AAA.json": proposal_json()})
        bridge = FakeBridge()
        handled = sync_for(flaky).sync_all(bridge, [FakeTarget(flaky)])
        self.assertEqual(handled, 0)
        expire_calls = [payload for table, payload in bridge.calls
                        if table == "rpc/expire_missing_learning_proposals"]
        self.assertEqual(expire_calls, [])
        mirror_calls = [payload for table, payload in bridge.calls
                        if table == "rpc/mirror_personal_learning_proposal"]
        self.assertEqual(mirror_calls, [])

    def test_genuinely_empty_directory_still_reports_no_live_refs(self) -> None:
        # Contrast with the failure case above: rc=0 + empty stdout (the
        # real "no pending proposals" case, guaranteed by `ls ... || true`)
        # must still legitimately clear out any stale rows.
        container = FakeContainer({})
        bridge = FakeBridge()
        handled = sync_for(container).sync_all(bridge, [FakeTarget(container)])
        self.assertEqual(handled, 0)
        expire_calls = [payload for table, payload in bridge.calls
                        if table == "rpc/expire_missing_learning_proposals"]
        self.assertEqual(expire_calls, [{"target_runtime_id": RUNTIME_ID, "live_refs": []}])

    def test_due_interval(self) -> None:
        now = {"value": 0.0}
        sync = LearningProposalSync(clock=lambda: now["value"])
        self.assertTrue(sync.due())
        sync._exec = lambda *args, **kwargs: Completed(stdout="")  # type: ignore[method-assign]
        sync.sync_all(FakeBridge(), [])
        self.assertFalse(sync.due())
        now["value"] = learning_proposal_sync.SYNC_INTERVAL_SECONDS + 1
        self.assertTrue(sync.due())


if __name__ == "__main__":
    unittest.main()
