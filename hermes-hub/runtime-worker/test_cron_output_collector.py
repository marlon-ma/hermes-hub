from __future__ import annotations

import json
import pathlib
import stat
import subprocess
import sqlite3
import sys
from datetime import datetime, timezone
import tempfile
import unittest
from unittest import mock
import os

from cron_output_collector import (
    MAX_RUN_BYTES,
    _LIST_SCRIPT,
    CronCollectionError,
    CronOutputCollector,
)

JOB = "3f884974d129"
RUN = "2026-08-06_14-57-16.md"
RUNTIME_ID = "5ca1ab1e-0000-4000-8000-000000000658"


class FakeTarget:
    def __init__(self, runtime_id: str = RUNTIME_ID, container_ref: str | None = "c1") -> None:
        self.runtime_id = runtime_id
        self.container_ref = container_ref


class FakeDocker:
    """Stands in for subprocess.run against `docker exec`.

    Dispatches on the container-side script so a test can describe a runtime by
    its cron listing and file bodies rather than by call ordering.
    """

    def __init__(self, listing: dict[str, list[str]], bodies: dict[tuple[str, str], str] | None = None,
                 returncode: int = 0, stdout: str | None = None) -> None:
        self.listing = listing
        self.bodies = bodies or {}
        self.returncode = returncode
        self.stdout_override = stdout
        self.commands: list[list[str]] = []

    def __call__(self, command, **kwargs):
        self.commands.append(command)
        script = command[-1]
        if self.stdout_override is not None:
            out = self.stdout_override
        elif self.returncode != 0:
            out = ""
        elif "cron/output" in script and "listdir" in script:
            out = json.dumps(self.listing)
        else:
            body = None
            for (job, name), text in self.bodies.items():
                if json.dumps(job) in script and json.dumps(name) in script:
                    body = text
                    break
            out = json.dumps(body)
        return subprocess.CompletedProcess(command, self.returncode, stdout=out, stderr="")


class CollectorConfigTests(unittest.TestCase):
    def test_unconfigured_collector_does_nothing(self) -> None:
        docker = FakeDocker({})
        collector = CronOutputCollector(None, runner=docker)
        self.assertFalse(collector.configured)
        self.assertEqual(collector.collect(FakeTarget()), 0)
        self.assertEqual(docker.commands, [])

    def test_collect_all_reads_each_explicit_registered_profile(self) -> None:
        with tempfile.TemporaryDirectory() as root:
            docker = FakeDocker({JOB: [RUN]}, {(JOB, RUN): "output"})
            collector = CronOutputCollector(root, runner=docker)
            written = collector.collect_all([FakeTarget()], profiles=lambda target: ["default", "researcher"])
            self.assertEqual(written, 2)
            self.assertTrue((pathlib.Path(root) / RUNTIME_ID / "profiles" / "researcher" / JOB / RUN).is_file())

    def test_target_without_a_container_is_skipped(self) -> None:
        with tempfile.TemporaryDirectory() as root:
            docker = FakeDocker({})
            collector = CronOutputCollector(root, runner=docker)
            self.assertEqual(collector.collect(FakeTarget(container_ref=None)), 0)
            self.assertEqual(docker.commands, [])


class ExecutionProvenanceTests(unittest.TestCase):
    def test_native_snapshot_matches_file_mtime_with_delayed_completion(self):
        with tempfile.TemporaryDirectory() as root:
            output = pathlib.Path(root).resolve() / "output"; d = output / JOB; d.mkdir(parents=True)
            p = d / RUN; p.write_text("private")
            os.utime(p, (1700000005, 1700000005))
            db = sqlite3.connect(pathlib.Path(root) / "executions.db")
            db.execute("CREATE TABLE executions(job_id,source,status,started_at,finished_at)")
            iso = lambda seconds: datetime.fromtimestamp(seconds, timezone.utc).isoformat()
            db.execute("INSERT INTO executions VALUES (?,?,?,?,?)", (JOB,"builtin","completed",iso(1700000000),iso(1700000045)))
            db.commit(); db.close()
            result = subprocess.run([sys.executable,"-c",_LIST_SCRIPT.replace("/opt/data/cron/output",str(output))], capture_output=True,text=True,check=True)
            meta = json.loads(result.stdout)["__notification_sources__"]
            self.assertEqual(meta[JOB][RUN], {"source":"builtin","status":"completed", "finished_at": iso(1700000045)})
            db = sqlite3.connect(pathlib.Path(root) / "executions.db")
            db.execute("INSERT INTO executions VALUES (?,?,?,?,?)", (JOB,"direct","running",iso(1700000003),None))
            db.commit(); db.close()
            result = subprocess.run([sys.executable,"-c",_LIST_SCRIPT.replace("/opt/data/cron/output",str(output))], capture_output=True,text=True,check=True)
            self.assertEqual(json.loads(result.stdout)["__notification_sources__"][JOB][RUN]["source"], "ambiguous")


class CollectorWriteTests(unittest.TestCase):
    def test_run_body_is_published_atomically(self):
        with tempfile.TemporaryDirectory() as root:
            docker = FakeDocker({JOB: [RUN]}, {(JOB, RUN): "complete body"})
            replaced = []; original = os.replace
            def replace(source, destination):
                if str(destination).endswith(".md"):
                    self.assertFalse(pathlib.Path(destination).exists())
                    self.assertEqual(pathlib.Path(source).read_text(), "complete body")
                    replaced.append(str(destination))
                return original(source, destination)
            with mock.patch("cron_output_collector.os.replace", side_effect=replace):
                CronOutputCollector(root, runner=docker).collect(FakeTarget())
            self.assertEqual(len(replaced), 1)


    def test_execution_source_is_mirrored_without_output_content(self):
        with tempfile.TemporaryDirectory() as root:
            metadata = {JOB: {RUN: {"source": "direct", "status": "completed"}}}
            docker = FakeDocker({JOB: [RUN], "__notification_sources__": metadata}, {(JOB, RUN): "private output"})
            CronOutputCollector(root, runner=docker).collect(FakeTarget())
            index = pathlib.Path(root) / RUNTIME_ID / "run-notifications.json"
            self.assertTrue(index.exists())
            self.assertEqual(json.loads(index.read_text()), metadata)
            self.assertNotIn("private output", index.read_text())


    def test_writes_a_run_and_keeps_it_private(self) -> None:
        with tempfile.TemporaryDirectory() as root:
            docker = FakeDocker({JOB: [RUN]}, {(JOB, RUN): "# Fintech Pulse\n"})
            collector = CronOutputCollector(root, runner=docker)
            self.assertEqual(collector.collect(FakeTarget()), 1)

            written = pathlib.Path(root) / RUNTIME_ID / JOB / RUN
            self.assertEqual(written.read_text(encoding="utf-8"), "# Fintech Pulse\n")
            self.assertEqual(stat.S_IMODE(written.stat().st_mode), 0o600)
            self.assertEqual(stat.S_IMODE(pathlib.Path(root).stat().st_mode), 0o700)

    def test_already_collected_runs_are_not_fetched_again(self) -> None:
        with tempfile.TemporaryDirectory() as root:
            docker = FakeDocker({JOB: [RUN]}, {(JOB, RUN): "body"})
            collector = CronOutputCollector(root, runner=docker)
            self.assertEqual(collector.collect(FakeTarget()), 1)
            first_call_count = len(docker.commands)

            self.assertEqual(collector.collect(FakeTarget()), 0)
            # One more call for the listing, none for the body.
            self.assertEqual(len(docker.commands), first_call_count + 1)

    def test_runs_are_separated_by_runtime(self) -> None:
        with tempfile.TemporaryDirectory() as root:
            docker = FakeDocker({JOB: [RUN]}, {(JOB, RUN): "body"})
            collector = CronOutputCollector(root, runner=docker)
            other = "33333336-3333-4333-8333-000000000006"
            collector.collect(FakeTarget())
            collector.collect(FakeTarget(runtime_id=other))

            self.assertTrue((pathlib.Path(root) / RUNTIME_ID / JOB / RUN).is_file())
            self.assertTrue((pathlib.Path(root) / other / JOB / RUN).is_file())

    def test_same_job_in_two_profiles_has_separate_source_and_cache(self) -> None:
        with tempfile.TemporaryDirectory() as root:
            docker = FakeDocker({JOB: [RUN]}, {(JOB, RUN): "default output"})
            collector = CronOutputCollector(root, runner=docker)
            collector.collect(FakeTarget())
            docker.bodies[(JOB, RUN)] = "researcher output"
            collector.collect(FakeTarget(), profile="researcher")
            self.assertEqual((pathlib.Path(root) / RUNTIME_ID / JOB / RUN).read_text(), "default output")
            self.assertEqual((pathlib.Path(root) / RUNTIME_ID / "profiles" / "researcher" / JOB / RUN).read_text(), "researcher output")
            self.assertIn("HERMES_HOME=/opt/data/profiles/researcher", docker.commands[-1])
            self.assertIn("/opt/data/profiles/researcher/cron/output", docker.commands[-1][-1])
            with self.assertRaises(ValueError): collector.collect(FakeTarget(), profile="../default")

    def test_the_read_request_is_bounded(self) -> None:
        with tempfile.TemporaryDirectory() as root:
            docker = FakeDocker({JOB: [RUN]}, {(JOB, RUN): "body"})
            CronOutputCollector(root, runner=docker).collect(FakeTarget())
            read_script = docker.commands[-1][-1]
            self.assertIn(f".read({MAX_RUN_BYTES})", read_script)


class CollectorHostilePathTests(unittest.TestCase):
    """Names come from a directory the agent can write to, so they are untrusted."""

    def test_job_id_traversal_is_refused(self) -> None:
        with tempfile.TemporaryDirectory() as root:
            docker = FakeDocker({"../../etc": [RUN]}, {("../../etc", RUN): "pwned"})
            collector = CronOutputCollector(root, runner=docker)
            self.assertEqual(collector.collect(FakeTarget()), 0)
            self.assertEqual(list(pathlib.Path(root).rglob("*.md")), [])

    def test_run_name_traversal_is_refused(self) -> None:
        with tempfile.TemporaryDirectory() as root:
            hostile = "../../../../tmp/owned.md"
            docker = FakeDocker({JOB: [hostile]}, {(JOB, hostile): "pwned"})
            collector = CronOutputCollector(root, runner=docker)
            self.assertEqual(collector.collect(FakeTarget()), 0)

    def test_non_timestamp_run_names_are_refused(self) -> None:
        with tempfile.TemporaryDirectory() as root:
            docker = FakeDocker({JOB: ["notes.md", "2026-08-06_14-57-16.md.sh"]})
            collector = CronOutputCollector(root, runner=docker)
            self.assertEqual(collector.collect(FakeTarget()), 0)

    def test_uppercase_job_id_is_refused(self) -> None:
        with tempfile.TemporaryDirectory() as root:
            docker = FakeDocker({"3F884974D129": [RUN]})
            collector = CronOutputCollector(root, runner=docker)
            self.assertEqual(collector.collect(FakeTarget()), 0)


class CollectorPruneTests(unittest.TestCase):
    def test_only_the_newest_runs_are_kept(self) -> None:
        names = [f"2026-08-{day:02d}_09-00-00.md" for day in range(1, 8)]
        with tempfile.TemporaryDirectory() as root:
            docker = FakeDocker({JOB: names}, {(JOB, n): n for n in names})
            collector = CronOutputCollector(root, keep_runs=3, runner=docker)
            collector.collect(FakeTarget())

            kept = sorted(p.name for p in (pathlib.Path(root) / RUNTIME_ID / JOB).iterdir())
            self.assertEqual(kept, names[-3:])


class CollectorFailureTests(unittest.TestCase):
    def test_docker_failure_raises(self) -> None:
        with tempfile.TemporaryDirectory() as root:
            docker = FakeDocker({}, returncode=1)
            collector = CronOutputCollector(root, runner=docker)
            with self.assertRaises(CronCollectionError):
                collector.collect(FakeTarget())

    def test_non_json_listing_raises(self) -> None:
        with tempfile.TemporaryDirectory() as root:
            docker = FakeDocker({}, stdout="Traceback (most recent call last):")
            collector = CronOutputCollector(root, runner=docker)
            with self.assertRaises(CronCollectionError):
                collector.collect(FakeTarget())

    def test_collect_all_survives_one_bad_runtime(self) -> None:
        with tempfile.TemporaryDirectory() as root:
            good = FakeTarget()
            bad = FakeTarget(runtime_id="33333336-3333-4333-8333-000000000006", container_ref="c2")

            class Mixed(FakeDocker):
                def __call__(self, command, **kwargs):
                    if "c2" in command:
                        raise subprocess.TimeoutExpired(command, 30)
                    return super().__call__(command, **kwargs)

            docker = Mixed({JOB: [RUN]}, {(JOB, RUN): "body"})
            collector = CronOutputCollector(root, runner=docker)
            self.assertEqual(collector.collect_all([bad, good]), 1)
            self.assertTrue((pathlib.Path(root) / RUNTIME_ID / JOB / RUN).is_file())

    def test_collect_all_is_a_noop_when_unconfigured(self) -> None:
        docker = FakeDocker({JOB: [RUN]})
        self.assertEqual(CronOutputCollector(None, runner=docker).collect_all([FakeTarget()]), 0)
        self.assertEqual(docker.commands, [])


if __name__ == "__main__":
    unittest.main()
