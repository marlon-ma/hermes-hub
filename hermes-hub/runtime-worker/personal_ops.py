"""Personal persona, skills, and event triggers — worker side.

Three cooperating pieces, one module (see the wiring note in
hermes_runtime_worker.py for the three main()-loop hooks):

  PersonalOps        — claims personal_runtime_ops rows (owner-enqueued jobs:
                       rewrite SOUL.md, toggle a skill, provision a webhook
                       trigger) and executes them in the owner's container.
  PersonalMirror     — cadenced read-only mirrors: the skill inventory →
                       personal_skills_mirror, SOUL.md →
                       personal_persona_state.
  TriggerFireRelay   — claims personal_trigger_fires rows (Hub ingress) and
                       replays the payload into the container with
                       `hermes webhook test <name> --payload …`, the only
                       route into the in-container webhook server since the
                       container publishes nothing but the profile API.

All container work goes through personal_ops_helper.py, staged into
/opt/data/.hub via docker cp on first use (and re-staged whenever the local
copy's hash changes). Secrets travel over stdin JSON, never argv.
"""

from __future__ import annotations

import hashlib
import json
import os
import pathlib
import re
import subprocess
import time
from datetime import UTC, datetime, timedelta
from typing import Any

HELPER_SOURCE = pathlib.Path(__file__).resolve().parent / "personal_ops_helper.py"
HELPER_TARGET = "/opt/data/.hub/personal_ops_helper.py"
HELPER_PYTHON = "/opt/hermes/.venv/bin/python"

OPS_CLAIM_INTERVAL_SECONDS = 5.0
FAST_MIRROR_INTERVAL_SECONDS = 45.0
SLOW_MIRROR_INTERVAL_SECONDS = 600.0
FIRE_CLAIM_INTERVAL_SECONDS = 5.0
# The claim loops run every 5s to keep dispatch latency low, but the
# lease-expiry sweep (recovering rows a crashed worker left `running`) does
# not need that cadence — every claim tick was paying for an unconditional
# PATCH that almost always touches zero rows. Once a minute is still fast
# relative to the 3-minute lease.
EXPIRY_SWEEP_INTERVAL_SECONDS = 60.0

TRIGGER_NAME_RE = re.compile(r"^[a-z0-9][a-z0-9-]{1,47}$")
EVENTS_RE = re.compile(r"^[a-z0-9_.,*-]{0,200}$")
SKILL_NAME_RE = re.compile(r"^[a-z0-9][a-z0-9._-]{0,127}$")
SKILL_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._/@-]{0,128}$")
UUID_RE = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")


def _iso(value: datetime | None = None) -> str:
    return (value or datetime.now(UTC)).isoformat().replace("+00:00", "Z")


class PersonalOpError(RuntimeError):
    def __init__(self, code: str) -> None:
        super().__init__(code)
        self.code = code if re.fullmatch(r"[a-z0-9_]{1,80}", code) else "operation_failed"


class ContainerHelper:
    """Stage-and-exec wrapper around personal_ops_helper.py."""

    def __init__(self) -> None:
        self.docker_bin = os.environ.get("DOCKER_BIN", "docker")
        self._staged: dict[str, str] = {}

    def _local_hash(self) -> str:
        return hashlib.sha256(HELPER_SOURCE.read_bytes()).hexdigest()

    def _remote_hash(self, container: str) -> str | None:
        completed = subprocess.run(
            [self.docker_bin, "exec", "--user", "10000:10000", container,
             "sha256sum", HELPER_TARGET],
            check=False, capture_output=True, text=True, timeout=30,
        )
        if completed.returncode != 0:
            return None
        parts = completed.stdout.split()
        return parts[0] if parts else None

    def ensure_staged(self, container: str) -> None:
        local = self._local_hash()
        if self._staged.get(container) == local:
            return
        if self._remote_hash(container) != local:
            # Self-heal: fresh runtimes may have a root-owned 0700 /opt/data/.hub
            # (provisioner writes it as host uid 1000 -> container root), which
            # blocks the agent uid from reading any helper inside it.
            subprocess.run(
                [self.docker_bin, "exec", "--user", "0:0", container,
                 "chown", "10000:10000", "/opt/data/.hub"],
                check=False, capture_output=True, text=True, timeout=30,
            )
            subprocess.run(
                [self.docker_bin, "cp", str(HELPER_SOURCE), f"{container}:{HELPER_TARGET}"],
                check=True, capture_output=True, text=True, timeout=60,
            )
            subprocess.run(
                [self.docker_bin, "exec", "--user", "0:0", container,
                 "chmod", "0644", HELPER_TARGET],
                check=False, capture_output=True, text=True, timeout=30,
            )
        self._staged[container] = local

    def call(self, container: str, op: str, request: dict[str, Any] | None = None,
             timeout: int = 60) -> dict[str, Any]:
        """Stage the helper (once per container per content hash), exec it with
        the request on stdin, and return the last JSON object on stdout."""
        self.ensure_staged(container)
        completed = subprocess.run(
            [
                self.docker_bin, "exec", "-i", "--user", "10000:10000",
                "--env", "HERMES_HOME=/opt/data",
                container, HELPER_PYTHON, HELPER_TARGET, op,
            ],
            input=json.dumps(request or {}, separators=(",", ":")),
            check=False, capture_output=True, text=True, timeout=timeout,
        )
        payload: dict[str, Any] = {}
        for line in reversed((completed.stdout or "").splitlines()):
            line = line.strip()
            if not line:
                continue
            try:
                candidate = json.loads(line)
            except json.JSONDecodeError:
                continue
            if isinstance(candidate, dict):
                payload = candidate
            break
        if completed.returncode != 0 or not payload.get("ok"):
            raise PersonalOpError(str(payload.get("error") or "helper_failed"))
        return payload

    def hermes(self, container: str, args: list[str], timeout: int = 60) -> subprocess.CompletedProcess:
        self.ensure_staged(container)
        return subprocess.run(
            [
                self.docker_bin, "exec", "-i", "--user", "10000:10000",
                "--env", "HERMES_HOME=/opt/data",
                container, "hermes", *args,
            ],
            check=False, capture_output=True, text=True, timeout=timeout,
        )

    def restart_gateway(self, container: str) -> None:
        """Ask the gateway to restart. `hermes gateway restart` makes the
        gateway exit 75 after draining; the container's restart policy brings
        it straight back (verified against gateway/restart.py in the pinned
        image). Failure is non-fatal: the config is already written and the
        next restart picks it up.
        """
        try:
            self.hermes(container, ["gateway", "restart"], timeout=90)
        except (subprocess.TimeoutExpired, OSError):
            pass


def _stderr_tail(completed: Any) -> str:
    lines = [
        re.sub(r"[^\x20-\x7e]", "?", line.strip())[:240]
        for line in (completed.stderr or "").splitlines()
        if line.strip()
    ]
    return lines[-1] if lines else f"exited {completed.returncode}"


class PersonalOps:
    """Claim and execute personal_runtime_ops rows."""

    def __init__(self, helper: ContainerHelper | None = None, clock: Any = time.monotonic) -> None:
        self.helper = helper or ContainerHelper()
        self._clock = clock
        self._next_claim = 0.0
        self._next_expiry_sweep = 0.0

    def due(self) -> bool:
        return self._clock() >= self._next_claim

    # -- bridge plumbing ----------------------------------------------------

    def claim(self, bridge: Any) -> dict[str, Any] | None:
        self._next_claim = self._clock() + OPS_CLAIM_INTERVAL_SECONDS
        try:
            if self._clock() >= self._next_expiry_sweep:
                self._next_expiry_sweep = self._clock() + EXPIRY_SWEEP_INTERVAL_SECONDS
                bridge.rest(
                    "personal_runtime_ops",
                    method="PATCH",
                    query=[
                        ("status", "eq.running"),
                        ("claimed_by", f"eq.{bridge.user_id}"),
                        ("lease_expires_at", f"lt.{_iso()}"),
                    ],
                    payload={
                        "error_code": "worker_timeout",
                        "request": {},
                        "result": {},
                        "status": "failed",
                        "updated_at": _iso(),
                    },
                    prefer="return=minimal",
                )
            runtime_filter = f"in.({','.join(bridge.runtime_ids)})"
            jobs = bridge.rest(
                "personal_runtime_ops",
                query=[
                    ("select", "id,organization_id,user_id,runtime_id,op_kind,platform,request,status"),
                    ("status", "eq.queued"),
                    ("runtime_id", runtime_filter),
                    ("order", "created_at.asc"),
                    ("limit", "1"),
                ],
            )
        except Exception as error:  # noqa: BLE001 - includes table-missing 404s
            status = getattr(error, "status", None)
            if status != 404:
                print(f"personal_ops_claim_failed type={type(error).__name__}", flush=True)
            return None
        if not jobs:
            return None
        job = jobs[0]
        timestamp = datetime.now(UTC)
        try:
            claimed = bridge.rest(
                "personal_runtime_ops",
                method="PATCH",
                query=[
                    ("id", f"eq.{job['id']}"),
                    ("status", "eq.queued"),
                    ("claimed_by", "is.null"),
                ],
                payload={
                    "claimed_at": _iso(timestamp),
                    "claimed_by": bridge.user_id,
                    "lease_expires_at": _iso(timestamp + timedelta(minutes=3)),
                    "status": "running",
                    "updated_at": _iso(timestamp),
                },
                prefer="return=representation",
            )
        except Exception as error:  # noqa: BLE001
            print(f"personal_ops_claim_failed type={type(error).__name__}", flush=True)
            return None
        return claimed[0] if claimed else None

    @staticmethod
    def finish(bridge: Any, op_id: str, *, result: dict[str, Any] | None = None,
               error_code: str | None = None) -> None:
        payload: dict[str, Any] = {
            "status": "failed" if error_code else "completed",
            "result": result or {},
            "error_code": error_code,
            "updated_at": _iso(),
        }
        try:
            bridge.rest(
                "personal_runtime_ops",
                method="PATCH",
                query=[("id", f"eq.{op_id}")],
                payload=payload,
                prefer="return=minimal",
            )
        except Exception as error:  # noqa: BLE001
            print(f"personal_ops_finish_failed op={op_id[:8]} type={type(error).__name__}", flush=True)

    # -- op handlers --------------------------------------------------------

    @staticmethod
    def _request_of(op: dict[str, Any]) -> dict[str, Any]:
        request = op.get("request")
        return request if isinstance(request, dict) else {}

    def _handle_soul_write(self, container: str, op: dict[str, Any]) -> dict[str, Any]:
        content = self._request_of(op).get("content")
        if not isinstance(content, str) or not content.strip():
            raise PersonalOpError("soul_content_empty")
        if len(content) > 65536:
            raise PersonalOpError("soul_content_too_large")
        written = self.helper.call(container, "soul_write", {"content": content})
        return {"bytes": written.get("bytes")}

    def _handle_skill_toggle(self, container: str, op: dict[str, Any]) -> dict[str, Any]:
        request = self._request_of(op)
        name = str(request.get("name") or "")
        enabled = request.get("enabled")
        if not SKILL_NAME_RE.fullmatch(name):
            raise PersonalOpError("invalid_skill_name")
        if not isinstance(enabled, bool):
            raise PersonalOpError("invalid_enabled_flag")
        toggled = self.helper.call(container, "skill_toggle", {"name": name, "enabled": enabled})
        return {"name": name, "enabled": enabled, "changed": bool(toggled.get("changed"))}

    def _handle_skill_install(self, container: str, op: dict[str, Any]) -> dict[str, Any]:
        skill_id = str(self._request_of(op).get("skill_id") or "").strip()
        if not SKILL_ID_RE.fullmatch(skill_id) or ".." in skill_id:
            raise PersonalOpError("invalid_skill_id")
        # SKILL_ID_RE forbids a leading dash, so the id can never read as a flag.
        completed = self.helper.hermes(
            container, ["skills", "install", skill_id], timeout=240
        )
        if completed.returncode != 0:
            raise PersonalOpError("skill_install_failed")
        return {"skill_id": skill_id, "installed": True}

    def _handle_trigger_create(self, container: str, op: dict[str, Any]) -> dict[str, Any]:
        request = self._request_of(op)
        trigger_id = str(request.get("trigger_id") or "")
        name = str(request.get("name") or "")
        events = str(request.get("events") or "")
        instruction = str(request.get("instruction") or "").strip()
        if not UUID_RE.fullmatch(trigger_id):
            raise PersonalOpError("invalid_trigger_id")
        if not TRIGGER_NAME_RE.fullmatch(name):
            raise PersonalOpError("invalid_trigger_name")
        if not EVENTS_RE.fullmatch(events):
            raise PersonalOpError("invalid_trigger_events")
        if not 1 <= len(instruction) <= 4000:
            raise PersonalOpError("invalid_trigger_instruction")

        enabled = self.helper.call(container, "webhook_enable", {})
        if enabled.get("changed"):
            # First trigger on this runtime: the webhook platform section was
            # just switched on and the gateway reads it at startup.
            self.helper.restart_gateway(container)

        args = ["webhook", "subscribe", name,
                "--prompt", instruction,
                "--description", "Hawala Hub trigger"]
        if events:
            args += ["--events", events]
        completed = self.helper.hermes(container, args, timeout=90)
        if completed.returncode != 0:
            raise PersonalOpError("trigger_subscribe_failed")
        return {"trigger_id": trigger_id, "name": name, "active": True}

    def _handle_trigger_remove(self, container: str, op: dict[str, Any]) -> dict[str, Any]:
        name = str(self._request_of(op).get("name") or "")
        if not TRIGGER_NAME_RE.fullmatch(name):
            raise PersonalOpError("invalid_trigger_name")
        completed = self.helper.hermes(container, ["webhook", "remove", name], timeout=60)
        # Removing a subscription that is already gone is success, not failure.
        return {"name": name, "removed": completed.returncode == 0}

    def _handle_trigger_test(self, container: str, op: dict[str, Any]) -> dict[str, Any]:
        name = str(self._request_of(op).get("name") or "")
        if not TRIGGER_NAME_RE.fullmatch(name):
            raise PersonalOpError("invalid_trigger_name")
        completed = self.helper.hermes(container, ["webhook", "test", name], timeout=120)
        if completed.returncode != 0:
            raise PersonalOpError("trigger_test_failed")
        output = re.sub(r"[^\x20-\x7e\n]", "?", completed.stdout or "").strip()[:2000]
        return {"name": name, "output": output}

    # -- reporting back to trigger rows -------------------------------------

    @staticmethod
    def _report_trigger(bridge: Any, trigger_id: str, status: str | None,
                        error_code: str | None = None, fire_status: str | None = None) -> None:
        if not UUID_RE.fullmatch(trigger_id or ""):
            return
        try:
            bridge.rest(
                "rpc/report_personal_trigger_status",
                method="POST",
                payload={
                    "target_trigger_id": trigger_id,
                    "target_status": status,
                    "target_error_code": error_code,
                    "target_fire_status": fire_status,
                },
            )
        except Exception as error:  # noqa: BLE001
            print(f"trigger_report_failed trigger={trigger_id[:8]} "
                  f"type={type(error).__name__}", flush=True)

    # -- entry point --------------------------------------------------------

    def process(self, bridge: Any, runtime: Any, op: dict[str, Any]) -> None:
        op_id = str(op.get("id") or "")
        kind = str(op.get("op_kind") or "")
        request = self._request_of(op)
        try:
            target = runtime.target(op)
            if not target.container_ref:
                raise PersonalOpError("runtime_container_missing")
            container = target.container_ref
            if kind == "soul_write":
                result = self._handle_soul_write(container, op)
            elif kind == "skill_toggle":
                result = self._handle_skill_toggle(container, op)
            elif kind == "skill_install":
                result = self._handle_skill_install(container, op)
            elif kind == "trigger_create":
                result = self._handle_trigger_create(container, op)
                self._report_trigger(bridge, str(request.get("trigger_id") or ""), "active")
            elif kind == "trigger_remove":
                result = self._handle_trigger_remove(container, op)
            elif kind == "trigger_test":
                result = self._handle_trigger_test(container, op)
            else:
                raise PersonalOpError("unsupported_operation")
        except PersonalOpError as error:
            if kind == "trigger_create":
                self._report_trigger(bridge, str(request.get("trigger_id") or ""),
                                     "error", error.code)
            self.finish(bridge, op_id, error_code=error.code)
            return
        except subprocess.TimeoutExpired:
            self.finish(bridge, op_id, error_code="container_timeout")
            return
        except Exception as error:  # noqa: BLE001 - one bad op must not kill the loop
            print(f"personal_op_failed op={op_id[:8]} kind={kind} "
                  f"type={type(error).__name__}", flush=True)
            self.finish(bridge, op_id, error_code="operation_failed")
            return
        self.finish(bridge, op_id, result=result)

    def run(self, bridge: Any, runtime: Any) -> int:
        """Claim-and-process at most one op per pass; returns ops handled."""
        op = self.claim(bridge)
        if not op:
            return 0
        self.process(bridge, runtime, op)
        return 1


class PersonalMirror:
    """Cadenced mirrors of container state into Supabase (definer RPCs only)."""

    def __init__(self, helper: ContainerHelper | None = None, clock: Any = time.monotonic) -> None:
        self.helper = helper or ContainerHelper()
        self._clock = clock
        self._next_fast = 0.0
        self._next_slow = 0.0
        # Per-(runtime, duty) sha256 of the last payload actually sent. Most
        # ticks find nothing changed (a quiet container's skill inventory and
        # SOUL.md do not move every 45s), so this turns most mirror ticks into
        # zero RPCs instead of one each.
        self._last_sent: dict[tuple[str, str], str] = {}

    def due(self) -> bool:
        return self._clock() >= self._next_fast

    def _rpc(self, bridge: Any, function: str, payload: dict[str, Any]) -> None:
        bridge.rest(f"rpc/{function}", method="POST", payload=payload)

    def _rpc_if_changed(
        self, bridge: Any, function: str, runtime_id: str, duty: str, payload: dict[str, Any]
    ) -> None:
        """Like _rpc, but skipped when this exact payload was already the last
        one sent for this (runtime, duty). The hash is recorded only after a
        successful call, so a failed send is retried next tick rather than
        silently marked as delivered."""
        digest = hashlib.sha256(
            json.dumps(payload, sort_keys=True, separators=(",", ":"), default=str).encode()
        ).hexdigest()
        key = (runtime_id, duty)
        if self._last_sent.get(key) == digest:
            return
        self._rpc(bridge, function, payload)
        self._last_sent[key] = digest

    def mirror_skills(self, bridge: Any, target: Any) -> None:
        payload = self.helper.call(target.container_ref, "skills_list", {}, timeout=120)
        skills = [
            entry for entry in payload.get("skills", [])
            if isinstance(entry, dict) and entry.get("name")
        ][:1000]
        self._rpc_if_changed(bridge, "sync_personal_skills", target.runtime_id, "skills", {
            "target_runtime_id": target.runtime_id,
            "target_skills": skills,
        })

    def mirror_soul(self, bridge: Any, target: Any) -> None:
        payload = self.helper.call(target.container_ref, "soul_read", {})
        content = payload.get("content")
        if not isinstance(content, str):
            return
        self._rpc_if_changed(bridge, "sync_personal_persona", target.runtime_id, "soul", {
            "target_runtime_id": target.runtime_id,
            "target_soul": content[:65536],
            "target_updated_at": payload.get("updated_at"),
        })

    def run(self, bridge: Any, runtime: Any) -> None:
        include_slow = self._clock() >= self._next_slow
        self._next_fast = self._clock() + FAST_MIRROR_INTERVAL_SECONDS
        if include_slow:
            self._next_slow = self._clock() + SLOW_MIRROR_INTERVAL_SECONDS
        for target in runtime.targets.values():
            if target.workspace_mode != "personal" or not target.container_ref:
                continue
            duties = [self.mirror_skills]
            if include_slow:
                duties += [self.mirror_soul]
            for duty in duties:
                try:
                    duty(bridge, target)
                except Exception as error:  # noqa: BLE001 - per-runtime, per-duty isolation
                    status = getattr(error, "status", None)
                    if status != 404:
                        print(
                            f"personal_mirror_failed runtime={target.runtime_id[:8]} "
                            f"duty={duty.__name__} type={type(error).__name__}",
                            flush=True,
                        )


class TriggerFireRelay:
    """Deliver Hub-ingress trigger fires into the container's webhook route."""

    def __init__(self, helper: ContainerHelper | None = None, clock: Any = time.monotonic) -> None:
        self.helper = helper or ContainerHelper()
        self._clock = clock
        self._next_claim = 0.0
        self._next_expiry_sweep = 0.0

    def due(self) -> bool:
        return self._clock() >= self._next_claim

    def claim(self, bridge: Any) -> dict[str, Any] | None:
        self._next_claim = self._clock() + FIRE_CLAIM_INTERVAL_SECONDS
        try:
            if self._clock() >= self._next_expiry_sweep:
                self._next_expiry_sweep = self._clock() + EXPIRY_SWEEP_INTERVAL_SECONDS
                bridge.rest(
                    "personal_trigger_fires",
                    method="PATCH",
                    query=[
                        ("status", "eq.running"),
                        ("claimed_by", f"eq.{bridge.user_id}"),
                        ("lease_expires_at", f"lt.{_iso()}"),
                    ],
                    payload={
                        "error_code": "worker_timeout",
                        "status": "failed",
                        "updated_at": _iso(),
                    },
                    prefer="return=minimal",
                )
            runtime_filter = f"in.({','.join(bridge.runtime_ids)})"
            fires = bridge.rest(
                "personal_trigger_fires",
                query=[
                    ("select", "id,trigger_id,runtime_id,payload,status"),
                    ("status", "eq.queued"),
                    ("runtime_id", runtime_filter),
                    ("order", "created_at.asc"),
                    ("limit", "1"),
                ],
            )
        except Exception as error:  # noqa: BLE001
            status = getattr(error, "status", None)
            if status != 404:
                print(f"trigger_fire_claim_failed type={type(error).__name__}", flush=True)
            return None
        if not fires:
            return None
        fire = fires[0]
        timestamp = datetime.now(UTC)
        try:
            claimed = bridge.rest(
                "personal_trigger_fires",
                method="PATCH",
                query=[
                    ("id", f"eq.{fire['id']}"),
                    ("status", "eq.queued"),
                    ("claimed_by", "is.null"),
                ],
                payload={
                    "claimed_by": bridge.user_id,
                    "lease_expires_at": _iso(timestamp + timedelta(minutes=3)),
                    "status": "running",
                    "updated_at": _iso(timestamp),
                },
                prefer="return=representation",
            )
        except Exception as error:  # noqa: BLE001
            print(f"trigger_fire_claim_failed type={type(error).__name__}", flush=True)
            return None
        return claimed[0] if claimed else None

    @staticmethod
    def _finish(bridge: Any, fire_id: str, *, error_code: str | None = None) -> None:
        try:
            bridge.rest(
                "personal_trigger_fires",
                method="PATCH",
                query=[("id", f"eq.{fire_id}")],
                payload={
                    "status": "failed" if error_code else "delivered",
                    "error_code": error_code,
                    # The payload was delivered (or abandoned); it has no
                    # business sitting in the queue table afterwards.
                    "payload": {},
                    "updated_at": _iso(),
                },
                prefer="return=minimal",
            )
        except Exception as error:  # noqa: BLE001
            print(f"trigger_fire_finish_failed fire={fire_id[:8]} "
                  f"type={type(error).__name__}", flush=True)

    def _trigger_row(self, bridge: Any, trigger_id: str) -> dict[str, Any] | None:
        try:
            rows = bridge.rest(
                "personal_triggers",
                query=[
                    ("select", "id,name,status"),
                    ("id", f"eq.{trigger_id}"),
                    ("limit", "1"),
                ],
            )
        except Exception:  # noqa: BLE001
            return None
        return rows[0] if rows else None

    def process(self, bridge: Any, runtime: Any, fire: dict[str, Any]) -> None:
        fire_id = str(fire.get("id") or "")
        trigger_id = str(fire.get("trigger_id") or "")
        trigger = self._trigger_row(bridge, trigger_id)
        if not trigger or trigger.get("status") not in {"active", "pending"}:
            self._finish(bridge, fire_id, error_code="trigger_not_active")
            return
        name = str(trigger.get("name") or "")
        if not TRIGGER_NAME_RE.fullmatch(name):
            self._finish(bridge, fire_id, error_code="invalid_trigger_name")
            return
        try:
            target = runtime.target(fire)
            if not target.container_ref:
                raise PersonalOpError("runtime_container_missing")
            payload = fire.get("payload") if isinstance(fire.get("payload"), dict) else {}
            rendered = json.dumps(payload, separators=(",", ":"))[:262144]
            completed = self.helper.hermes(
                target.container_ref,
                ["webhook", "test", name, "--payload", rendered],
                timeout=120,
            )
            ok = completed.returncode == 0
        except PersonalOpError as error:
            self._finish(bridge, fire_id, error_code=error.code)
            PersonalOps._report_trigger(bridge, trigger_id, None, fire_status="failed")
            return
        except subprocess.TimeoutExpired:
            self._finish(bridge, fire_id, error_code="container_timeout")
            PersonalOps._report_trigger(bridge, trigger_id, None, fire_status="failed")
            return
        except Exception as error:  # noqa: BLE001
            print(f"trigger_fire_failed fire={fire_id[:8]} type={type(error).__name__}", flush=True)
            self._finish(bridge, fire_id, error_code="trigger_delivery_failed")
            PersonalOps._report_trigger(bridge, trigger_id, None, fire_status="failed")
            return
        self._finish(bridge, fire_id, error_code=None if ok else "trigger_delivery_failed")
        PersonalOps._report_trigger(
            bridge, trigger_id, None, fire_status="ok" if ok else "failed"
        )

    def run(self, bridge: Any, runtime: Any) -> int:
        fire = self.claim(bridge)
        if not fire:
            return 0
        self.process(bridge, runtime, fire)
        return 1
