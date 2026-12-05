"""send_agent_message / agent_message_status: the sidecar side of agent-to-agent messages."""

from __future__ import annotations

import sys
import unittest
from pathlib import Path
from typing import Any

sys.path.insert(0, str(Path(__file__).resolve().parent))

import agent_registry_mcp as REGISTRY

RUNTIME_ID = "5ca1ab1e-0000-4000-8000-000000000658"
MESSAGE_ID = "11111111-2222-4333-8444-555555555555"


class ScriptedSession:
    def __init__(self, statuses: list[dict[str, Any]], agents: list[dict[str, Any]] | None = None) -> None:
        self.calls: list[tuple[str, dict[str, Any]]] = []
        self.statuses = list(statuses)
        self.agents = agents if agents is not None else [{"slug": "saad"}]

    def rpc(self, name: str, payload: dict[str, Any]) -> Any:
        self.calls.append((name, payload))
        if name == "enqueue_agent_peer_message":
            return {"message_id": MESSAGE_ID, "recipient": "librarian", "recipient_name": "Librarian", "replayed": False}
        if name == "agent_peer_message_status":
            return self.statuses.pop(0) if len(self.statuses) > 1 else self.statuses[0]
        if name == "list_runtime_agent_definitions":
            return self.agents
        raise AssertionError(name)


class SendAgentMessageTests(unittest.TestCase):
    def test_enqueues_then_polls_until_the_reply_lands(self) -> None:
        session = ScriptedSession([{"status": "running"}, {"status": "succeeded", "reply": "pong"}])
        registry = REGISTRY.AgentRegistry(session, RUNTIME_ID)
        naps: list[float] = []
        result = registry.send_agent_message(
            recipient="librarian", message="ping", sender="saad", wait_seconds=30, request_id="r1", sleep=naps.append,
        )
        name, payload = session.calls[0]
        self.assertEqual(name, "enqueue_agent_peer_message")
        self.assertEqual(payload["target_runtime_id"], RUNTIME_ID)
        self.assertEqual(payload["target_sender_slug"], "saad")
        self.assertEqual(payload["target_recipient"], "librarian")
        self.assertEqual(payload["target_body"], "ping")
        self.assertEqual(payload["target_idempotency_key"], "r1")
        self.assertEqual(result["status"], "succeeded")
        self.assertEqual(result["reply"], "pong")
        self.assertEqual(result["recipient"], "librarian")
        self.assertIsNone(result["next"])
        self.assertEqual(naps, [3.0])

    def test_returns_pending_past_the_wait_budget(self) -> None:
        session = ScriptedSession([{"status": "running"}])
        registry = REGISTRY.AgentRegistry(session, RUNTIME_ID)
        result = registry.send_agent_message(recipient="librarian", message="ping", sender="saad", wait_seconds=0, sleep=lambda _: None)
        self.assertEqual(result["status"], "running")
        self.assertIn("agent_message_status", result["next"])
        self.assertEqual(result["message_id"], MESSAGE_ID)

    def test_sender_is_implied_when_the_runtime_hosts_one_agent(self) -> None:
        session = ScriptedSession([{"status": "succeeded", "reply": "ok"}], agents=[{"slug": "solo"}])
        registry = REGISTRY.AgentRegistry(session, RUNTIME_ID)
        registry.send_agent_message(recipient="x", message="hi", sleep=lambda _: None)
        self.assertEqual(session.calls[1][1]["target_sender_slug"], "solo")

    def test_sender_is_required_when_the_runtime_hosts_several(self) -> None:
        session = ScriptedSession([{"status": "succeeded"}], agents=[{"slug": "a"}, {"slug": "b"}])
        registry = REGISTRY.AgentRegistry(session, RUNTIME_ID)
        with self.assertRaises(REGISTRY.RegistryError) as caught:
            registry.send_agent_message(recipient="x", message="hi", sleep=lambda _: None)
        self.assertIn("sender", str(caught.exception))

    def test_wait_is_clamped_and_status_reads_back(self) -> None:
        session = ScriptedSession([{"status": "succeeded", "reply": "done"}])
        registry = REGISTRY.AgentRegistry(session, RUNTIME_ID)
        registry.send_agent_message(recipient="x", message="hi", sender="saad", wait_seconds=10_000, sleep=lambda _: None)
        status = registry.agent_message_status(message_id=MESSAGE_ID)
        self.assertEqual(status["reply"], "done")
        self.assertEqual(session.calls[-1][1]["target_message_id"], MESSAGE_ID)


if __name__ == "__main__":
    unittest.main()
