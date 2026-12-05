"""Auto turns must never rely on the runtime's own (possibly stale) default."""

from __future__ import annotations

import importlib.util
import pathlib
import unittest
from unittest import mock

WORKER_PATH = pathlib.Path(__file__).with_name("hermes_runtime_worker.py")
SPEC = importlib.util.spec_from_file_location("hermes_runtime_worker_job_model_test", WORKER_PATH)
assert SPEC and SPEC.loader
WORKER = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(WORKER)


class FakeBridge:
    def __init__(self, rows_by_table: dict[str, list[dict]]) -> None:
        self.rows_by_table = rows_by_table

    def rest(self, table: str, *, query=None, **kwargs):
        return list(self.rows_by_table.get(table, []))


class JobModelResolutionTests(unittest.TestCase):
    def setUp(self) -> None:
        WORKER._JOB_MODEL_CACHE.clear()

    def test_explicit_model_wins(self) -> None:
        job = {
            "model": "openai-codex/gpt-5.6-sol",
            "provider": "",
            "runtime_id": "11111111-1111-4111-8111-111111111111",
        }
        self.assertEqual(
            WORKER.resolve_job_model(FakeBridge({}), job),
            ("openai-codex/gpt-5.6-sol", None),
        )

    def test_personal_connection_preference_wins(self) -> None:
        job = {
            "organization_id": "00000000-0000-4000-8000-000000000001",
            "user_id": "22222222-2222-4222-8222-222222222222",
            "runtime_id": "11111111-1111-4111-8111-111111111111",
        }
        bridge = FakeBridge({
            "runtime_instances": [{"workspace_mode": "personal"}],
            "workspace_model_preferences": [{
                "model_source": "personal",
                "personal_model_connection_id": "33333333-3333-4333-8333-333333333333",
            }],
            "model_connections": [{"provider": "deepseek", "default_model": "deepseek-v4-flash"}],
        })
        self.assertEqual(
            WORKER.resolve_job_model(bridge, job),
            ("deepseek-v4-flash", "deepseek"),
        )

    def test_company_and_keyless_users_get_company_default(self) -> None:
        job = {
            "organization_id": "00000000-0000-4000-8000-000000000001",
            "user_id": "22222222-2222-4222-8222-222222222222",
            "runtime_id": "11111111-1111-4111-8111-111111111111",
        }
        bridge = FakeBridge({"runtime_instances": [{"workspace_mode": "personal"}]})
        self.assertEqual(
            WORKER.resolve_job_model(bridge, job),
            (WORKER.COMPANY_DEFAULT_MODEL_ID, None),
        )
        bridge = FakeBridge({"runtime_instances": [{"workspace_mode": "company"}]})
        self.assertEqual(
            WORKER.resolve_job_model(bridge, job),
            (WORKER.COMPANY_DEFAULT_MODEL_ID, None),
        )


if __name__ == "__main__":
    unittest.main()
