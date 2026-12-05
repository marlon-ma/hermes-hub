from __future__ import annotations

import importlib.util
import json
import pathlib
import unittest
from unittest import mock


WORKER_PATH = pathlib.Path(__file__).with_name("hermes_runtime_worker.py")
WORKER_SPEC = importlib.util.spec_from_file_location("hermes_runtime_worker_multimodal_test", WORKER_PATH)
assert WORKER_SPEC and WORKER_SPEC.loader
WORKER = importlib.util.module_from_spec(WORKER_SPEC)
WORKER_SPEC.loader.exec_module(WORKER)

RUNTIME_ID = "11111111-1111-4111-8111-111111111111"


class RuntimeMultimodalTests(unittest.TestCase):
    def runtime(self):
        runtime = WORKER.HermesRuntime.__new__(WORKER.HermesRuntime)
        runtime.targets = {
            RUNTIME_ID: WORKER.RuntimeTarget(
                RUNTIME_ID,
                {
                    "api_key": "test-key",
                    "base_url": "http://127.0.0.1:9001",
                    "profile": "default",
                },
            )
        }
        return runtime

    def job(self, input_content=None):
        return {
            "conversation_id": "vision-test",
            "input_content": input_content,
            "message": "fallback text",
            "organization_id": "org-1",
            "runtime_id": RUNTIME_ID,
            "session_id": "session-1",
            "user_id": "user-1",
            "workspace_mode": "company",
        }

    @mock.patch.object(WORKER.urllib.request, "urlopen")
    def test_stream_forwards_native_multimodal_content(self, urlopen) -> None:
        content = [
            {"type": "text", "text": "Describe this image"},
            {
                "type": "image_url",
                "image_url": {"url": "data:image/png;base64,iVBORw0KGgo=", "detail": "auto"},
            },
        ]
        sentinel = object()
        urlopen.return_value = sentinel

        response = self.runtime().stream(self.job(content))

        self.assertIs(response, sentinel)
        request = urlopen.call_args.args[0]
        self.assertEqual(json.loads(request.data), {"message": content})

    @mock.patch.object(WORKER.urllib.request, "urlopen")
    def test_stream_keeps_text_fallback_for_legacy_jobs(self, urlopen) -> None:
        urlopen.return_value = object()

        self.runtime().stream(self.job())

        request = urlopen.call_args.args[0]
        self.assertEqual(json.loads(request.data), {"message": "fallback text"})


if __name__ == "__main__":
    unittest.main()
