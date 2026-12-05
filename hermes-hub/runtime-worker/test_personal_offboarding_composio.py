"""The Composio slice of PersonalOffboarder (plan Task 15).

Invariants under test:
  * the retiring runtime's registry entry is removed while OTHER runtimes'
    entries survive byte-identical (the cross-user guard — user B's broker
    binding must not be perturbed by user A's offboarding);
  * secrets/{slug}-composio.env is deleted;
  * the step is idempotent when the material is already absent;
  * a malformed registry is quarantined (backed up) and skipped with a
    warning — never a crash that blocks retirement;
  * the step is recorded in order (after remove_container, before
    remove_target) only when Composio material exists, so pre-Composio
    retirements keep their exact historical step sequence.
"""

from __future__ import annotations

import contextlib
import hashlib
import io
import json
import pathlib
import tempfile
import unittest
from unittest import mock

import personal_offboarding
from personal_offboarding import PersonalOffboarder
from test_personal_offboarding import FakeBridge, FakeDocker, FakeRuntime, row

USER_ID = "33333333-3333-4333-8333-333333333333"
RUNTIME_ID = "11111111-1111-4111-8111-111111111111"
OTHER_RUNTIME_ID = "44444444-4444-4444-8444-444444444444"
OTHER_USER_ID = "55555555-5555-4555-8555-555555555555"

SLUG = "u-" + hashlib.sha256(USER_ID.encode()).hexdigest()[:16]

OTHER_ENTRY = {
    "token_sha256": hashlib.sha256(b"other-token").hexdigest(),
    "user_id": OTHER_USER_ID,
}
OWN_ENTRY = {
    "token_sha256": hashlib.sha256(b"own-token").hexdigest(),
    "user_id": USER_ID,
}


def registry_bytes(runtimes: dict) -> str:
    """The provisioner's exact serialization (compact, sorted, newline)."""
    return json.dumps({"runtimes": runtimes}, separators=(",", ":"), sort_keys=True) + "\n"


class ComposioStepTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.tmp = pathlib.Path(self._tmp.name)
        self.secrets_dir = self.tmp / "secrets"
        self.secrets_dir.mkdir()
        self.registry_path = self.tmp / "composio" / "runtime-registry.json"
        self.env = {
            "HERMES_RUNTIME_SECRETS_DIR": str(self.secrets_dir),
            "HERMES_COMPOSIO_REGISTRY_FILE": str(self.registry_path),
        }

    def offboarder(self) -> PersonalOffboarder:
        with mock.patch.dict(personal_offboarding.os.environ, self.env):
            return PersonalOffboarder()

    def seed(self, *, with_secret: bool = True, registry: str | None = "default") -> None:
        if with_secret:
            (self.secrets_dir / f"{SLUG}-composio.env").write_text(
                "HERMES_COMPOSIO_RUNTIME_TOKEN=deadbeef\n"
                "HERMES_COMPOSIO_BROKER_URL=http://composio-broker:8793\n",
                encoding="utf-8",
            )
        if registry == "default":
            self.registry_path.parent.mkdir(parents=True, exist_ok=True)
            self.registry_path.write_text(
                registry_bytes({RUNTIME_ID: OWN_ENTRY, OTHER_RUNTIME_ID: OTHER_ENTRY}),
                encoding="utf-8",
            )
        elif registry is not None:
            self.registry_path.parent.mkdir(parents=True, exist_ok=True)
            self.registry_path.write_text(registry, encoding="utf-8")

    def step(self):
        return self.offboarder()._step_remove_composio(row())

    # ------------------------------------------------------------- removal

    def test_registry_entry_removed_and_other_runtime_survives_byte_identical(self) -> None:
        self.seed()
        state = self.step()
        self.assertEqual(state, "done")
        # The retired runtime's secret env is gone.
        self.assertFalse((self.secrets_dir / f"{SLUG}-composio.env").exists())
        # The other runtime's slice of the registry is byte-identical: the
        # remaining file is exactly the provisioner serialization of the
        # surviving entries, nothing reformatted, nothing dropped.
        self.assertEqual(
            self.registry_path.read_text(encoding="utf-8"),
            registry_bytes({OTHER_RUNTIME_ID: OTHER_ENTRY}),
        )
        self.assertEqual(self.registry_path.stat().st_mode & 0o777, 0o600)

    def test_own_token_material_never_leaks_into_survivor_entries(self) -> None:
        self.seed()
        self.step()
        survivors = json.loads(self.registry_path.read_text(encoding="utf-8"))["runtimes"]
        self.assertEqual(survivors, {OTHER_RUNTIME_ID: OTHER_ENTRY})
        self.assertNotIn(USER_ID, json.dumps(survivors))

    # ---------------------------------------------------------- idempotency

    def test_idempotent_when_material_already_absent(self) -> None:
        self.seed()
        self.assertEqual(self.step(), "done")
        # Second run: secret gone, entry gone — must not raise, must not
        # disturb the survivors.
        before = self.registry_path.read_text(encoding="utf-8")
        self.assertEqual(self.step(), "skipped_not_registered")
        self.assertEqual(self.registry_path.read_text(encoding="utf-8"), before)

    def test_no_composio_material_at_all_returns_none(self) -> None:
        # Neither a secrets env nor a registry: pre-Composio runtime.
        self.assertIsNone(self.step())

    def test_secret_without_registry_still_deletes_the_secret(self) -> None:
        self.seed(registry=None)
        self.assertEqual(self.step(), "done_no_registry")
        self.assertFalse((self.secrets_dir / f"{SLUG}-composio.env").exists())

    def test_registry_without_own_entry_deletes_secret_and_reports(self) -> None:
        self.seed(registry=registry_bytes({OTHER_RUNTIME_ID: OTHER_ENTRY}))
        self.assertEqual(self.step(), "done_not_registered")
        self.assertFalse((self.secrets_dir / f"{SLUG}-composio.env").exists())
        self.assertEqual(
            self.registry_path.read_text(encoding="utf-8"),
            registry_bytes({OTHER_RUNTIME_ID: OTHER_ENTRY}),
        )

    # ------------------------------------------------------ malformed registry

    def test_malformed_registry_is_backed_up_and_skipped_with_warning(self) -> None:
        self.seed(registry='{"runtimes": not-json')
        captured = io.StringIO()
        with contextlib.redirect_stdout(captured):
            state = self.step()
        self.assertEqual(state, "skipped_registry_malformed")
        # Quarantined, not deleted and not rewritten.
        self.assertFalse(self.registry_path.exists())
        backups = list(self.registry_path.parent.glob("runtime-registry.json.corrupt-*"))
        self.assertEqual(len(backups), 1)
        self.assertEqual(backups[0].read_text(encoding="utf-8"), '{"runtimes": not-json')
        self.assertIn("composio_registry_malformed", captured.getvalue())
        # The secret env was still retired: fail-safe means the credential
        # dies even when the registry cannot be edited.
        self.assertFalse((self.secrets_dir / f"{SLUG}-composio.env").exists())

    def test_wrong_shape_registry_counts_as_malformed(self) -> None:
        self.seed(registry=json.dumps(["not", "a", "dict"]))
        with contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(self.step(), "skipped_registry_malformed")
        self.assertEqual(
            len(list(self.registry_path.parent.glob("runtime-registry.json.corrupt-*"))), 1
        )


class ComposioProcessOrderingTests(unittest.TestCase):
    """remove_composio slots between remove_container and remove_target, and
    stays invisible when a runtime never had Composio material (the existing
    test_personal_offboarding happy path pins the no-Composio sequence)."""

    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.tmp = pathlib.Path(self._tmp.name)
        self.secrets_dir = self.tmp / "secrets"
        self.secrets_dir.mkdir()
        self.registry_path = self.tmp / "composio" / "runtime-registry.json"
        self.registry_path.parent.mkdir(parents=True)
        self.registry_path.write_text(
            registry_bytes({RUNTIME_ID: OWN_ENTRY, OTHER_RUNTIME_ID: OTHER_ENTRY}),
            encoding="utf-8",
        )
        targets = self.tmp / "runtime-targets.json"
        targets.write_text(json.dumps({RUNTIME_ID: {"base_url": "http://127.0.0.1:9200"}}))
        self.env = {
            "HERMES_RUNTIME_TARGETS_FILE": str(targets),
            "HERMES_OFFBOARD_ARCHIVE_DIR": str(self.tmp / "archives"),
            "HERMES_OFFBOARD_KEY_DIR": str(self.tmp / "keys"),
            "HERMES_RUNTIME_SECRETS_DIR": str(self.secrets_dir),
            "HERMES_COMPOSIO_REGISTRY_FILE": str(self.registry_path),
        }

    def run_process(self):
        bridge = FakeBridge()
        with mock.patch.dict(personal_offboarding.os.environ, self.env):
            worker = PersonalOffboarder()
        with mock.patch.object(personal_offboarding.subprocess, "run", FakeDocker(self.tmp)):
            worker.process(bridge, FakeRuntime(), row())
        return bridge

    def test_step_recorded_between_remove_container_and_remove_target(self) -> None:
        bridge = self.run_process()
        recorded = [
            payload.get("current_step")
            for _, _, payload in bridge.patches
            if payload.get("current_step")
        ]
        self.assertEqual(
            recorded,
            ["archive", "remove_container", "remove_composio", "remove_target"],
        )
        states = {
            payload.get("current_step"): (payload.get("steps") or {}).get(
                payload.get("current_step")
            )
            for _, _, payload in bridge.patches
            if payload.get("current_step")
        }
        self.assertEqual(states["remove_composio"], "done")
        self.assertEqual(
            self.registry_path.read_text(encoding="utf-8"),
            registry_bytes({OTHER_RUNTIME_ID: OTHER_ENTRY}),
        )

    def test_resume_does_not_repeat_a_done_composio_step(self) -> None:
        first = self.run_process()
        self.assertEqual(len(first.rpcs), 1)
        # Simulate a retry after everything completed: seed the row with the
        # recorded steps; the registry write must not happen again.
        done_steps = {
            "archive": "done",
            "remove_container": "done",
            "remove_composio": "done",
            "remove_target": "done",
        }
        before = self.registry_path.read_text(encoding="utf-8")
        bridge = FakeBridge()
        with mock.patch.dict(personal_offboarding.os.environ, self.env):
            worker = PersonalOffboarder()
        with mock.patch.object(personal_offboarding.subprocess, "run", FakeDocker(self.tmp)):
            worker.process(bridge, FakeRuntime(), row(steps=done_steps))
        self.assertEqual(self.registry_path.read_text(encoding="utf-8"), before)
        recorded = [
            payload.get("current_step")
            for _, _, payload in bridge.patches
            if payload.get("current_step")
        ]
        self.assertEqual(recorded, [])


if __name__ == "__main__":
    unittest.main()
