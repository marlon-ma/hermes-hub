import json
import os
import pathlib
import unittest
from unittest import mock

import hermes_plugin


class FakeContext:
    def __init__(self, settings=None):
        self.settings = settings or {}
        self.tools = {}
        self.hooks = []

    def get_config(self, key, default=None):
        return self.settings.get(key, default)

    def register_tool(self, *, name, toolset, schema, handler, check_fn=None, description="", **_kwargs):
        self.tools[name] = {"toolset": toolset, "schema": schema, "handler": handler, "check_fn": check_fn, "description": description}

    def register_hook(self, name, callback):
        self.hooks.append((name, callback))


class RegisterTests(unittest.TestCase):
    def test_registers_two_tools_and_no_gate_by_default(self) -> None:
        ctx = FakeContext()
        hermes_plugin.register(ctx)
        self.assertEqual(set(ctx.tools), {"jev_decide", "jev_route"})
        self.assertEqual(ctx.tools["jev_decide"]["toolset"], "jev")
        self.assertEqual(ctx.hooks, [])
        for tool in ctx.tools.values():
            self.assertEqual(tool["schema"]["parameters"]["type"], "object")

    def test_gate_hook_registers_only_when_enabled(self) -> None:
        ctx = FakeContext({"gate_mode": "approval", "gate_tools": ["terminal"]})
        hermes_plugin.register(ctx)
        self.assertEqual([name for name, _cb in ctx.hooks], ["pre_tool_call"])
        ctx = FakeContext({"gate_mode": "nonsense"})
        hermes_plugin.register(ctx)
        self.assertEqual(ctx.hooks, [])

    def test_tools_are_hidden_without_a_credential(self) -> None:
        ctx = FakeContext()
        with mock.patch.dict(os.environ, {}, clear=True):
            hermes_plugin.register(ctx)
            self.assertFalse(ctx.tools["jev_decide"]["check_fn"]())
            envelope = json.loads(ctx.tools["jev_decide"]["handler"]({"state": "x", "questions": {"q": {"type": "noul", "instructions": "?"}}}))
        self.assertEqual(envelope["error"], "not_configured")

    def test_tools_appear_with_gateway_credentials(self) -> None:
        ctx = FakeContext()
        env = {"MODEL_GATEWAY_RUNTIME_TOKEN": "rt", "OPENAI_BASE_URL": "http://model-gateway:8787/v1", "HERMES_HOME": "/nonexistent"}
        with mock.patch.dict(os.environ, env, clear=True):
            hermes_plugin.register(ctx)
            self.assertTrue(ctx.tools["jev_route"]["check_fn"]())

    def test_secret_reader_falls_back_to_environment(self) -> None:
        with mock.patch.dict(os.environ, {"TYPESAFE_API_KEY": "k"}, clear=True):
            self.assertEqual(hermes_plugin.read_secret("TYPESAFE_API_KEY"), "k")
            self.assertEqual(hermes_plugin.read_secret("MISSING"), "")

    def test_manifest_matches_registration(self) -> None:
        manifest = (pathlib.Path(hermes_plugin.__file__).resolve().parent.parent / "plugin.yaml").read_text(encoding="utf-8")
        self.assertIn("name: hawala-jev", manifest)
        for key in ("gate_mode", "gate_tools", "gate_threshold", "review_threshold", "timeout_seconds", "model", "endpoint"):
            self.assertIn(f"  {key}:", manifest)


if __name__ == "__main__":
    unittest.main()
