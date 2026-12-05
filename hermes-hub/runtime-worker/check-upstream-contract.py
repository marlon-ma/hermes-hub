#!/usr/bin/env python3
"""Verify a candidate hermes-agent image still honours everything Hawala calls.

Runs *inside* a container built from the image under test — that is the only
place the upstream packages exist. Imports every symbol in `upstream_contract`,
checks the keywords we pass are still accepted, and probes the CLI subcommands
with --help so nothing is mutated.

    docker run --rm -v .../upstream_contract.py:/tmp/upstream_contract.py:ro \\
        -v .../check-upstream-contract.py:/tmp/check.py:ro \\
        hermes-agent:<candidate> python /tmp/check.py

Exit 0 means the 16 places we touch upstream are intact and the image is safe to
roll to a canary runtime. Exit 1 lists exactly what moved, which is the report
you want *before* recreating a container, not after an employee hits Connect.

This verifies our integration surface only. It is not a test of Hermes itself.
"""

from __future__ import annotations

import argparse
import importlib
import inspect
import json
import re
import subprocess
import sys
from typing import Any

sys.path.insert(0, str(__import__("pathlib").Path(__file__).resolve().parent))

from upstream_contract import CLI_CONTRACT, CONFIG_CONTRACT, METHOD_CONTRACT, PYTHON_CONTRACT  # noqa: E402


def accepts_keyword(target: Any, keyword: str) -> bool:
    """True when `target` can be called with `keyword=`.

    A **kwargs catch-all counts: upstream may forward through a wrapper, and that
    still accepts the call we make.
    """
    try:
        signature = inspect.signature(target)
    except (TypeError, ValueError):
        # Builtins and C-implemented callables expose no signature. Treat as
        # unknown rather than broken — the import check already passed.
        return True
    for parameter in signature.parameters.values():
        if parameter.kind is inspect.Parameter.VAR_KEYWORD:
            return True
        if parameter.name == keyword and parameter.kind in {
            inspect.Parameter.POSITIONAL_OR_KEYWORD,
            inspect.Parameter.KEYWORD_ONLY,
        }:
            return True
    return False


def check_python(failures: list[str]) -> dict[str, Any]:
    resolved: dict[str, Any] = {}
    for module_name, symbols in sorted(PYTHON_CONTRACT.items()):
        try:
            module = importlib.import_module(module_name)
        except Exception as error:
            failures.append(f"module {module_name} does not import: {type(error).__name__}: {error}")
            continue
        for symbol, keywords in sorted(symbols.items()):
            target = getattr(module, symbol, None)
            if target is None:
                failures.append(f"{module_name}.{symbol} is gone")
                continue
            if not callable(target):
                failures.append(f"{module_name}.{symbol} is no longer callable")
                continue
            resolved[f"{module_name}:{symbol}"] = target
            for keyword in keywords:
                if not accepts_keyword(target, keyword):
                    failures.append(f"{module_name}.{symbol} no longer accepts {keyword}=")
    return resolved


def check_methods(resolved: dict[str, Any], failures: list[str]) -> None:
    for owner, methods in sorted(METHOD_CONTRACT.items()):
        target = resolved.get(owner)
        if target is None:
            # The owning symbol already failed above; do not double-report.
            continue
        module_name, symbol = owner.split(":", 1)
        if symbol == "get_manager":
            # A factory: inspect what it returns, not the factory itself.
            try:
                target = target()
            except Exception as error:
                failures.append(f"{owner}() raised {type(error).__name__}: {error}")
                continue
        for method, keywords in sorted(methods.items()):
            bound = getattr(target, method, None)
            if bound is None or not callable(bound):
                failures.append(f"{module_name}.{symbol}.{method}() is gone")
                continue
            for keyword in keywords:
                if not accepts_keyword(bound, keyword):
                    failures.append(f"{module_name}.{symbol}.{method}() no longer accepts {keyword}=")


def check_config(failures: list[str]) -> None:
    """Verify the image still reads every config key the baseline sets.

    Each kind mirrors how the key is actually consumed (see CONFIG_CONTRACT).
    A key that stops being read does not error at runtime — the gateway just
    falls back to its default, which is exactly the failure this catches.
    """
    import dataclasses
    import inspect as _inspect

    for dotted, spec in sorted(CONFIG_CONTRACT.items()):
        kind = spec[0]
        try:
            if kind == "default":
                defaults = importlib.import_module("hermes_cli.config_defaults").DEFAULT_CONFIG
                node: Any = defaults
                for part in dotted.split("."):
                    if not isinstance(node, dict) or part not in node:
                        failures.append(f"config key {dotted} is gone from DEFAULT_CONFIG")
                        break
                    node = node[part]
            elif kind == "root":
                known = importlib.import_module("hermes_cli.config")._KNOWN_ROOT_KEYS
                if dotted not in known:
                    failures.append(f"config root {dotted} is no longer an accepted root key")
            elif kind == "field":
                _, module_name, class_name = spec
                owner = getattr(importlib.import_module(module_name), class_name, None)
                field = dotted.rsplit(".", 1)[-1]
                if owner is None:
                    failures.append(f"{module_name}.{class_name} is gone (read {dotted})")
                elif field not in {f.name for f in dataclasses.fields(owner)}:
                    failures.append(f"{module_name}.{class_name} no longer has field {field} (read {dotted})")
            elif kind == "display_override":
                overrides = importlib.import_module("gateway.display_config")._GLOBAL_DEFAULTS
                if dotted.split(".", 1)[1] not in overrides:
                    failures.append(f"config key {dotted} is gone from display overrides")
            elif kind == "source":
                source = _inspect.getsource(importlib.import_module(spec[1]))
                key = dotted.rsplit(".", 1)[-1]
                if not re.search(rf"[\"']{re.escape(key)}[\"']", source):
                    failures.append(f"{spec[1]} no longer reads config key {dotted}")
            elif kind == "provider_namespace":
                # Provider names are intentionally user-defined; upstream must
                # keep reading the generic `providers` mapping, not hard-code
                # our model-gateway aliases as source literals.
                source = _inspect.getsource(importlib.import_module(spec[1]))
                if not re.search(r"[\"']providers[\"']", source):
                    failures.append(f"{spec[1]} no longer reads the providers namespace for {dotted}")
            else:
                failures.append(f"config contract kind {kind!r} for {dotted} is not implemented")
        except Exception as error:
            failures.append(f"config key {dotted} could not be verified: {type(error).__name__}: {error}")


def check_cli(failures: list[str], executable: str) -> None:
    for group, subcommands in sorted(CLI_CONTRACT.items()):
        for subcommand, flags in sorted(subcommands.items()):
            try:
                completed = subprocess.run(
                    [executable, group, subcommand, "--help"],
                    capture_output=True,
                    check=False,
                    text=True,
                    timeout=60,
                )
            except (OSError, subprocess.SubprocessError) as error:
                failures.append(f"`{executable} {group} {subcommand}` could not run: {type(error).__name__}")
                continue
            if completed.returncode != 0:
                detail = " ".join(completed.stderr.strip().split())[:160]
                failures.append(f"`{executable} {group} {subcommand} --help` exited {completed.returncode}: {detail}")
                continue
            help_text = f"{completed.stdout}\n{completed.stderr}"
            for flag in flags:
                # Word-boundary match so --parent does not satisfy --parent-task.
                if not re.search(rf"{re.escape(flag)}\b", help_text):
                    failures.append(f"`{executable} {group} {subcommand}` no longer documents {flag}")


async def _exercise_session_chat_races(owner: Any) -> list[str]:
    """Run deterministic completion-vs-Stop and status-merge regressions.

    This executes inside the patched candidate image.  Static source checks
    prove the seams exist; these probes prove their ordering semantics with the
    real APIServerAdapter and aiohttp handlers.
    """
    import asyncio
    import json
    import types

    from aiohttp import web
    from aiohttp.test_utils import TestClient, TestServer
    from gateway.config import PlatformConfig

    race_failures: list[str] = []

    class _SessionDB:
        def get_session(self, session_id: str) -> dict[str, Any]:
            return {"id": session_id, "source": "api_server", "model": None}

        def resolve_resume_session_id(self, session_id: str) -> str:
            return session_id

        def get_messages_as_conversation(self, _session_id: str) -> list[Any]:
            return []

    def _events(body: str) -> list[tuple[str, dict[str, Any]]]:
        parsed: list[tuple[str, dict[str, Any]]] = []
        for block in body.split("\n\n"):
            event = ""
            payload: dict[str, Any] | None = None
            for line in block.splitlines():
                if line.startswith("event: "):
                    event = line[7:]
                elif line.startswith("data: "):
                    candidate = json.loads(line[6:])
                    if isinstance(candidate, dict):
                        payload = candidate
            if event and payload is not None:
                parsed.append((event, payload))
        return parsed

    # The Stop endpoint wins the HTTP race but the executor subsequently
    # acknowledges an already-durable normal result.  Intent must not erase it.
    try:
        adapter = owner(PlatformConfig(enabled=True))
        adapter._api_key = ""
        adapter._session_db = _SessionDB()
        executor_started = asyncio.Event()
        allow_executor_return = asyncio.Event()

        async def _fake_run_agent(**_kwargs: Any) -> tuple[dict[str, Any], dict[str, int]]:
            executor_started.set()
            await allow_executor_return.wait()
            return (
                {
                    "final_response": "durable answer",
                    "session_id": "session-race",
                    "interrupted": False,
                    "messages": [],
                },
                {"total_tokens": 1},
            )

        async def _fake_pointer(**_kwargs: Any) -> str:
            return "42"

        adapter._run_agent = _fake_run_agent
        adapter._persisted_terminal_message_id = _fake_pointer

        app = web.Application()
        app.router.add_post(
            "/api/sessions/{session_id}/chat/stream",
            adapter._handle_session_chat_stream,
        )
        app.router.add_post("/v1/runs/{run_id}/stop", adapter._handle_stop_run)
        app.router.add_get("/v1/runs/{run_id}", adapter._handle_get_run)

        async with TestClient(TestServer(app)) as client:
            stream_response = await client.post(
                "/api/sessions/session-race/chat/stream",
                json={"message": "finish exactly once"},
            )
            await asyncio.wait_for(executor_started.wait(), timeout=2)
            run_id = stream_response.headers.get("X-Hermes-Run-Id", "")
            stop_response = await client.post(f"/v1/runs/{run_id}/stop")
            stop_payload = await stop_response.json()
            if stop_response.status != 200 or stop_payload.get("status") != "stopping":
                race_failures.append("session-chat Stop race did not enter stopping")

            allow_executor_return.set()
            body = await asyncio.wait_for(stream_response.text(), timeout=2)
            events = _events(body)
            completed = [
                payload
                for event, payload in events
                if event == "assistant.completed"
            ]
            if not completed or completed[-1].get("persisted_message_id") != "42":
                race_failures.append(
                    "session-chat completion-vs-Stop race lost the durable pointer"
                )
            if any(event == "run.cancelled" for event, _payload in events):
                race_failures.append(
                    "session-chat completion-vs-Stop race emitted cancelled"
                )

            poll_response = await client.get(f"/v1/runs/{run_id}")
            snapshot = await poll_response.json()
            if (
                poll_response.status != 200
                or snapshot.get("status") != "completed"
                or snapshot.get("output") != "durable answer"
                or snapshot.get("persisted_message_id") != "42"
            ):
                race_failures.append(
                    "session-chat completion-vs-Stop race did not poll completed"
                )
    except Exception as error:
        race_failures.append(
            "session-chat completion-vs-Stop probe raised "
            f"{type(error).__name__}: {error}"
        )

    # The generic /v1/runs path is upstream-owned since v0.21
    # (api_server_runs.py) and is not on the Hub's integration surface; its
    # executor-acknowledgement rule is covered by the static check above.

    # A tool callback can land after Stop from an executor thread.  Its
    # metadata update is monotonic and must neither replay "running" nor
    # resurrect a record removed by the terminal-status sweeper.
    try:
        adapter = owner(PlatformConfig(enabled=True))
        adapter._api_key = ""
        adapter._set_run_status("run-race", "running", tool_activity=False)
        adapter._set_run_status(
            "run-race",
            "stopping",
            last_event="run.stopping",
        )
        updated = adapter._update_run_status_fields(
            "run-race",
            status="running",
            tool_activity=True,
        )
        adapter._set_run_status("run-race", "stopping", tool_activity=False)
        snapshot = adapter._run_status_snapshot("run-race") or {}
        missing = adapter._update_run_status_fields("missing", tool_activity=True)
        finalizing_adapter = owner(PlatformConfig(enabled=True))
        finalizing_adapter._api_key = ""
        finalizing_adapter._set_run_status("run-finalizing", "finalizing")
        active_api_runs, _process_depth, _delegations = (
            finalizing_adapter._readiness_work_counts()
        )
        if (
            not updated
            or updated.get("status") != "stopping"
            or updated.get("last_event") != "run.stopping"
            or snapshot.get("tool_activity") is not True
            or missing is not None
            or adapter._run_status_snapshot("missing") is not None
            or active_api_runs != 1
        ):
            race_failures.append(
                "run status metadata/readiness is not field-only/monotonic"
            )
    except Exception as error:
        race_failures.append(
            "tool activity status-race probe raised "
            f"{type(error).__name__}: {error}"
        )

    return race_failures


def check_session_chat_run_control(failures: list[str]) -> int:
    """Verify the Hub's patched session-chat-v1 recovery/control contract.

    This runs against the code *inside the candidate image*, after the updater
    applies its patch. It intentionally checks semantic seams the generic
    upstream contract cannot see: exact persisted pointers, compression-tip
    execution, Stop latching, and executor-backed terminal acknowledgement.
    """
    checks = 0
    try:
        module = importlib.import_module("gateway.platforms.api_server")
        owner = getattr(module, "APIServerAdapter")
        stream = inspect.getsource(owner._handle_session_chat_stream)
        stop = inspect.getsource(owner._handle_stop_run)
        run_agent = inspect.getsource(owner._run_agent)
        capabilities = inspect.getsource(owner._handle_capabilities)
        get_run = inspect.getsource(owner._handle_get_run)
        runs = inspect.getsource(owner._handle_runs)
        readiness = inspect.getsource(owner._readiness_work_counts)
        set_status = inspect.getsource(owner._set_run_status)
        update_fields = inspect.getsource(owner._update_run_status_fields)
        snapshot = inspect.getsource(owner._run_status_snapshot)
        mark_stopping = inspect.getsource(owner._mark_run_stopping)
        full_source = inspect.getsource(owner)
    except Exception as error:
        failures.append(
            "session-chat-v1 contract could not be inspected: "
            f"{type(error).__name__}: {error}"
        )
        return 1

    required = {
        "capability session-chat-v1": (capabilities, '"session_chat_run_control": "session-chat-v1"'),
        "response capability header": (stream, '"X-Hermes-Run-Control": "session-chat-v1"'),
        "response run-id header": (stream, '"X-Hermes-Run-Id": run_id'),
        "compression-tip execution": (stream, "resolve_resume_session_id"),
        "pollable session-chat registration": (stream, 'surface="session_chat"'),
        "mandatory tool-activity baseline": (stream, "tool_activity=False"),
        "Stop latch passed to executor": (stream, "stop_event=stop_event"),
        "canonical tool start IDs": (stream, "tool_start_callback=_on_tool_start"),
        "canonical tool completion IDs": (stream, "tool_complete_callback=_on_tool_complete"),
        "semantic observation failure event": (stream, '"observation_failed"'),
        "real model request watcher": (stream, "self._watch_session_execution("),
        "configurable model wait budget": (stream, '"model_wait_timeout_seconds"'),
        "configurable turn budget": (stream, '"turn_timeout_seconds"'),
        # Multi-agent seam (2026-09-04): hosted rooms, delegation status and
        # subagent steering mirrored over HTTP; delegation lifecycle on the
        # session-chat stream. The Hub's rooms page and subagent cards depend
        # on these; losing them on a rebase must fail the roll, not the UI.
        "capability hosted_rooms_rest": (capabilities, '"hosted_rooms_rest": True'),
        "capability subagent_steer": (capabilities, '"subagent_steer": True'),
        "capability session_chat_subagent_events": (capabilities, '"session_chat_subagent_events": True'),
        "groups REST mirror handler": (full_source, "async def _handle_groups_rpc"),
        "groups mirror runs the tui handler off-loop": (full_source, 'asyncio.to_thread(handler, rid, params)'),
        "subagent steer route": (full_source, '"/v1/runs/{run_id}/subagents/{subagent_id}/steer"'),
        "subagent steer gated on run ownership": (full_source, 'code="subagent_not_owned"'),
        "delegation status route": (full_source, '"/v1/delegation/status"'),
        "subagent lifecycle on session-chat stream": (stream, '{"subagent.start", "subagent.complete"}'),
        "executor shield": (stream, "await asyncio.shield(executor_task)"),
        "repeated-cancellation executor acknowledgement": (stream, "executor_task.result()"),
        "durable pointer resolver": (stream, "_persisted_terminal_message_id"),
        "assistant exact persisted pointer": (stream, 'completed_payload["persisted_message_id"]'),
        "completed status output": (stream, "output=raw_final_response"),
        "completed status persisted pointer": (stream, "persisted_message_id=persisted_message_id"),
        "tool external-effect marker": (stream, "tool_activity=True"),
        "cross-thread run-status lock": (full_source, "self._run_status_lock = threading.RLock()"),
        "field-only status metadata update": (stream, "self._update_run_status_fields("),
        "locked status writes": (set_status, "with self._run_status_lock:"),
        "locked status snapshots": (snapshot, "with self._run_status_lock:"),
        "atomic Stop transition": (mark_stopping, "with self._run_status_lock:"),
        "finalizing readiness accounting": (readiness, '"finalizing"'),
        "non-terminal finalization barrier": (stream, '"finalizing"'),
        "late-disconnect terminal preservation": (
            mark_stopping,
            'current_status in {"finalizing", "completed", "failed", "cancelled"}',
        ),
        "prepare-time disconnect latch": (stream, "_latch_stream_disconnect"),
        "pollable GET status": (get_run, "self._run_status_snapshot(run_id)"),
        "cross-thread Stop registry": (full_source, "self._run_stop_events"),
    }
    for description, (source, needle) in required.items():
        checks += 1
        if needle not in source:
            failures.append(f"session-chat-v1 is missing {description}")

    checks += 1
    parameters = inspect.signature(owner._run_agent).parameters
    if "run_id" not in parameters or "stop_event" not in parameters:
        failures.append("APIServerAdapter._run_agent lacks run_id/stop_event Stop-latch inputs")

    checks += 1
    latch_index = stop.find("stop_event.set()")
    interrupt_index = stop.find("request_hard_interrupt")
    if latch_index < 0 or interrupt_index < 0 or latch_index > interrupt_index:
        failures.append("run Stop does not latch before attempting agent interrupt")

    checks += 1
    if re.search(r"(?<![\w])(?:task|executor_task)\.cancel\(\)", stream):
        failures.append("session-chat disconnect cancels wrapper before executor acknowledgement")

    checks += 1
    tool_start = stream.find("def _tool_progress")
    # The callback ends where the turn coroutine begins; older patched trees
    # had an ``agent_ref`` declaration between the two, newer ones do not.
    tool_end = stream.find("async def _run_and_signal", tool_start)
    tool_source = stream[tool_start:tool_end]
    if (
        tool_start < 0
        or tool_end < 0
        or "_set_run_status" in tool_source
        or "last_event=" in tool_source
    ):
        failures.append("session-chat tool callback can replay lifecycle status metadata")

    checks += 1
    # Upstream (>= v0.21) moved the /v1/runs body into api_server_runs.py and
    # adopted the same rule itself: the executor's result decides
    # interruption, not the Stop intent.  Follow the delegation when present.
    runs_source = runs
    if "_api_runs._handle_runs(" in runs:
        try:
            runs_source = inspect.getsource(
                importlib.import_module("gateway.platforms.api_server_runs")._handle_runs
            )
        except Exception as error:
            failures.append(f"/v1/runs implementation could not be inspected: {type(error).__name__}: {error}")
            runs_source = ""
    post_executor = runs_source.split("run_in_executor(None, _run_sync)", 1)[-1]
    post_executor = post_executor.split("# Check for structured failure", 1)[0]
    if "stop_event.is_set()" in post_executor or 'result.get("interrupted")' not in post_executor:
        failures.append("/v1/runs does not let the acknowledged executor result decide interruption")

    checks += 1
    if (
        "fields.pop(\"status\", None)" not in update_fields
        or "current.get(\"tool_activity\") or fields[\"tool_activity\"]" not in update_fields
    ):
        failures.append("run status field updater can regress status/tool_activity")

    checks += 1
    preflight_index = run_agent.find("stop_event.is_set()")
    conversation_index = run_agent.find("agent.run_conversation")
    if preflight_index < 0 or conversation_index < 0 or preflight_index > conversation_index:
        failures.append("session-chat Stop latch is not checked before agent.run_conversation")

    checks += 1
    if getattr(owner, "_RUN_STATUS_TTL", 0) < 3600:
        failures.append("run terminal status retention is shorter than Hub restart reconciliation window")

    dynamic_checks = 2
    checks += dynamic_checks
    try:
        import asyncio

        failures.extend(asyncio.run(_exercise_session_chat_races(owner)))
    except Exception as error:
        failures.append(
            "session-chat-v1 dynamic race checks could not run: "
            f"{type(error).__name__}: {error}"
        )
    return checks


def check_browser_multimodal(failures: list[str]) -> int:
    """Exercise installed image + fallback contracts without a model/network call."""
    checks = 7
    try:
        import asyncio
        import base64
        import io
        import tempfile
        from pathlib import Path
        from types import SimpleNamespace
        from PIL import Image
        from tools import browser_multimodal, mcp_tool
        from run_agent import AIAgent

        handler_source = inspect.getsource(mcp_tool._make_tool_handler)
        transport_source = inspect.getsource(mcp_tool.MCPServerTask._run_http)
        if "adapt_hermes_browser_result" not in handler_source:
            failures.append("browser screenshot bridge is not wired into the MCP adapter")
        if "browser_header_hook" not in transport_source or '"request"' not in transport_source:
            failures.append("browser scoped credential rotation is not wired into HTTP requests")
        output = io.BytesIO()
        Image.new("RGB", (16, 16), "green").save(output, "PNG")
        encoded = base64.b64encode(output.getvalue()).decode()
        result = SimpleNamespace(content=[SimpleNamespace(type="text", text=json.dumps({
            "ok": True, "result": {"id": "11111111-1111-4111-8111-111111111111", "action": "screenshot", "status": "succeeded"}
        })), SimpleNamespace(type="image", data=encoded, mime_type="image/png")])

        async def probe():
            async def unsupported(_messages, _path):
                return '{"success":true,"analysis":"[Unsupported Image]"}'
            with tempfile.TemporaryDirectory() as home:
                options = dict(server_name="hawala-hub", tool_name="browser_execute",
                               arguments={"session_id": "22222222-2222-4222-8222-222222222222"},
                               home=Path(home), call_vision=unsupported)
                native = await browser_multimodal.adapt_browser_result(result, native_vision=True, **options)
                unavailable = json.loads(await browser_multimodal.adapt_browser_result(result, native_vision=False, **options))
                if not native.get("_multimodal") or native["content"][1]["image_url"]["url"].split(",", 1)[1] != encoded:
                    failures.append("native browser pixels do not survive the tool contract")
                if len(native["content"][0]["text"]) > 2048 or "base64" in native["content"][0]["text"]:
                    failures.append("browser screenshot bytes leaked into text metadata")
                if unavailable.get("error") != "vision_unavailable" or unavailable.get("success") is not False:
                    failures.append("HTTP-successful but unavailable vision is accepted as observation")
                agent = AIAgent.__new__(AIAgent)
                agent.provider, agent.model = "openai", "contract-vision"
                agent._model_supports_vision = lambda: True
                agent._provider_supports_vision_tool_messages = lambda: True
                actual = agent._tool_result_content_for_active_model("mcp_hawala_hub_browser_execute", native)
                if not isinstance(actual, list) or actual[1].get("type") != "image_url":
                    failures.append("active-model tool message conversion drops supported browser images")
                agent._model_supports_vision = lambda: False
                dropped = agent._tool_result_content_for_active_model("mcp_hawala_hub_browser_execute", native)
                if json.loads(dropped).get("error") != "vision_unavailable":
                    failures.append("dropped image falsely reports visual observation")
        asyncio.run(probe())
    except Exception as error:
        failures.append(f"browser multimodal contract raised {type(error).__name__}: {error}")
    return checks


def check_native_execution_schema(failures: list[str]) -> int:
    """Initialize disposable native stores and verify the actual read contract."""
    import sqlite3
    import tempfile
    from pathlib import Path
    checks = 0
    try:
        from cron import executions
        from hermes_cli import kanban_db
        with tempfile.TemporaryDirectory(prefix="hermes-native-contract-") as temp:
            cron = sqlite3.connect(Path(temp) / "executions.db")
            executions._initialize_schema(cron)
            expected = {
                "executions": {"id","job_id","source","status","claimed_at","started_at","finished_at","error"},
            }
            for table, columns in expected.items():
                actual = {row[1] for row in cron.execute(f"PRAGMA table_info({table})")}
                checks += 1
                if not columns <= actual: failures.append(f"native {table} missing columns: {sorted(columns-actual)}")
            cron.close()
            board = kanban_db.connect(Path(temp) / "kanban.db")
            for table, columns in {
                "task_runs": {"id","task_id","profile","status","outcome","started_at","ended_at","summary","metadata","error"},
                "task_events": {"id","task_id","kind","payload"},
                "tasks": {"id","title","status","assignee","idempotency_key"},
                "task_comments": {"task_id","body","id"},
            }.items():
                actual = {row[1] for row in board.execute(f"PRAGMA table_info({table})")}
                checks += 1
                if not columns <= actual: failures.append(f"native {table} missing columns: {sorted(columns-actual)}")
            board.close()
    except Exception as error:
        failures.append(f"native execution schema unavailable: {type(error).__name__}: {error}")
    return checks


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--hermes", default="hermes", help="Path to the hermes CLI inside the image.")
    parser.add_argument("--skip-cli", action="store_true", help="Python surface only.")
    parser.add_argument("--json", action="store_true", help="Emit the report as JSON.")
    args = parser.parse_args()

    failures: list[str] = []
    resolved = check_python(failures)
    check_methods(resolved, failures)
    check_config(failures)
    session_chat_checks = check_session_chat_run_control(failures)
    browser_checks = check_browser_multimodal(failures)
    native_execution_checks = check_native_execution_schema(failures)
    if not args.skip_cli:
        check_cli(failures, args.hermes)

    checked = (
        sum(len(symbols) for symbols in PYTHON_CONTRACT.values())
        + sum(len(methods) for methods in METHOD_CONTRACT.values())
        + len(CONFIG_CONTRACT)
        + session_chat_checks
        + browser_checks
        + native_execution_checks
        + (0 if args.skip_cli else sum(
            1 + len(flags)
            for subcommands in CLI_CONTRACT.values()
            for flags in subcommands.values()
        ))
    )
    if args.json:
        print(json.dumps({"checked": checked, "failures": failures, "ok": not failures}, indent=2, sort_keys=True))
    elif failures:
        print(f"upstream contract BROKEN — {len(failures)} of {checked} checks failed:\n")
        for failure in failures:
            print(f"  ✗ {failure}")
        print("\nDo not roll this image. Fix the callers first (runtime-worker/*_helper.py).")
    else:
        print(f"upstream contract intact — {checked} checks passed. Safe to roll to a canary runtime.")
    return 1 if failures else 0


if __name__ == "__main__":
    raise SystemExit(main())
