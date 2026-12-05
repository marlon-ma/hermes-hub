"""Routes-only model_routing_sync: broker store → gateway routes file."""

from __future__ import annotations

import importlib.util
import hashlib
import json
import pathlib
import tempfile
import unittest
from unittest import mock


SYNC_PATH = pathlib.Path(__file__).resolve().parents[2] / "deploy" / "model_routing_sync.py"
SPEC = importlib.util.spec_from_file_location("model_routing_sync_test", SYNC_PATH)
assert SPEC and SPEC.loader
SYNC = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(SYNC)


RUNTIME_ID = "11111111-1111-4111-8111-111111111111"
USER_ID = "22222222-2222-4222-8222-222222222222"


class RoutesRefreshTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tempdir = tempfile.TemporaryDirectory()
        self.addCleanup(self._tempdir.cleanup)
        self.root = pathlib.Path(self._tempdir.name)
        self.secrets = self.root / "secrets"
        self.broker = self.root / "broker-store"
        self.routes_file = self.root / "routes" / "model-gateway-routes.json"
        self.routes_file.parent.mkdir(parents=True)
        self.secrets.mkdir()
        self._env = mock.patch.dict(
            SYNC.os.environ,
            {
                "HERMES_RUNTIME_ROOT": str(self.root),
                "HERMES_RUNTIME_TARGETS_FILE": str(self.root / "targets.json"),
                "HERMES_MODEL_CREDENTIAL_STORE": str(self.broker),
                "NEXT_PUBLIC_SUPABASE_URL": "https://test.supabase.co",
                "SUPABASE_SECRET_KEY": "test-key",
            },
            clear=False,
        )
        self._env.start()
        self.addCleanup(self._env.stop)

    def _write_targets(self, workspace_mode: str = "personal") -> None:
        (self.root / "targets.json").write_text(json.dumps({
            RUNTIME_ID: {
                "api_key": "k",
                "base_url": "http://127.0.0.1:9200",
                "container_ref": "hermes-test",
                "profile": "default",
                "workspace_mode": workspace_mode,
            },
        }), encoding="utf-8")

    def _write_secret_env(self) -> None:
        (self.secrets / "u-test-personal.env").write_text(
            "MODEL_GATEWAY_RUNTIME_TOKEN=rtoken123\nOPENAI_BASE_URL=http://model-gateway:8787/v1\n",
            encoding="utf-8",
        )

    def _seed_routes(self) -> None:
        digest = hashlib.sha256(b"rtoken123").hexdigest()
        self.routes_file.write_text(json.dumps({
            "token_hashes": {digest: {"runtime_id": RUNTIME_ID, "model_source": "company"}},
        }), encoding="utf-8")

    def test_company_route_when_no_broker_key(self) -> None:
        self._write_targets("personal")
        self._write_secret_env()
        self._seed_routes()
        before = self.routes_file.read_text()
        code = SYNC.run_pass(dry_run=True)
        self.assertEqual(code, 0)
        # dry-run must not write the file
        self.assertEqual(self.routes_file.read_text(), before)

    def test_personal_route_uses_the_broker_intent(self) -> None:
        self._write_targets("personal")
        self._write_secret_env()
        self._seed_routes()
        user_dir = self.broker / USER_ID
        user_dir.mkdir(parents=True)
        (user_dir / "deepseek.json").write_text(json.dumps({
            "provider": "deepseek",
            "broker_reference": "ref-123",
            "default_model": "deepseek-v4-flash",
            "updated_at": "2026-08-08T00:00:00Z",
        }), encoding="utf-8")
        (self.root / "secrets" / "model-gateway.env").write_text(
            "HERMES_MODEL_CREDENTIAL_BROKER_URL=http://broker\nHERMES_MODEL_CREDENTIAL_BROKER_TOKEN=t\n",
            encoding="utf-8",
        )
        with mock.patch.object(
            SYNC, "fetch_runtime_instances", return_value={RUNTIME_ID: {"user_id": USER_ID, "workspace_mode": "personal"}}
        ):
            code = SYNC.run_pass(dry_run=True)
        self.assertEqual(code, 0)

    def test_write_updates_the_routes_file(self) -> None:
        self._write_targets("personal")
        self._write_secret_env()
        self._seed_routes()
        (self.root / "secrets" / "model-gateway.env").write_text(
            "HERMES_MODEL_CREDENTIAL_BROKER_URL=http://broker\nHERMES_MODEL_CREDENTIAL_BROKER_TOKEN=t\n",
            encoding="utf-8",
        )
        user_dir = self.broker / USER_ID
        user_dir.mkdir(parents=True)
        (user_dir / "deepseek.json").write_text(json.dumps({
            "provider": "deepseek",
            "broker_reference": "ref-123",
            "updated_at": "2026-08-08T00:00:00Z",
        }), encoding="utf-8")
        routes_script = self.root / "model-gateway" / "write-runtime-routes.py"
        routes_script.parent.mkdir(parents=True)
        routes_script.write_text(
            "import json, sys\n"
            "out = sys.argv[sys.argv.index('--output') + 1]\n"
            "specs = [sys.argv[i + 1] for i in range(len(sys.argv)) if sys.argv[i] == '--runtime' and i + 1 < len(sys.argv)]\n"
            "routes = {}\n"
            "for spec in specs:\n"
            "    parts = spec.split(',')\n"
            "    routes[parts[0]] = {'model_source': parts[3] if len(parts) > 3 else 'company'}\n"
            "json.dump({'token_hashes': routes}, open(out, 'w'))\n",
            encoding="utf-8",
        )
        with mock.patch.object(
            SYNC, "fetch_runtime_instances", return_value={RUNTIME_ID: {"user_id": USER_ID, "workspace_mode": "personal"}}
        ):
            code = SYNC.run_pass(dry_run=False)
        self.assertEqual(code, 0)
        written = json.loads(self.routes_file.read_text())["token_hashes"]
        self.assertEqual(len(written), 1)
        route = next(iter(written.values()))
        self.assertEqual(route["model_source"], "personal")


if __name__ == "__main__":
    unittest.main()
