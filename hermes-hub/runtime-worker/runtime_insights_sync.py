"""Daily runtime usage insights, computed in-container, mirrored as aggregates.

The vendored runtime already ships a full insights engine
(``/opt/hermes/agent/insights.py`` — the thing behind ``hermes insights``)
that reads the runtime's own state.db. The CLI has no ``--json`` flag, so the
worker runs a tiny wrapper through the established ``docker exec python -c``
envelope (the KanbanSync/cron-collector pattern) that drives the engine
directly and prints one JSON document. The wrapper opens state.db strictly
read-only (``mode=ro`` URI) — this sync must never write inside a runtime.

Verified against the live pinned image (hermes-agent:1be70d6, 2026-08-07):
``InsightsEngine(db).generate(days=N)`` returns overview/models/tools dicts,
and per-day figures come from the engine's session rows. "Turns" are message
counts attributed to the session's start day — the engine itself only exposes
window totals, so day rows are computed from sessions and the trailing-30-day
top-tools/model-split snapshots ride the newest day row only.

Aggregates only ever leave the container: counts, token sums, tool names with
counts, model names with shares. No content, no titles, no per-session rows.
Results land through the ``upsert_runtime_usage_daily`` definer RPC.
"""

from __future__ import annotations

import json
import os
import re
import subprocess
import time
from datetime import UTC, datetime, timedelta
from typing import Any, Iterable, Protocol

SYNC_INTERVAL_SECONDS = 24 * 3600.0
# Recompute this many trailing days each pass; upserts are idempotent, so the
# overlap just heals any day a previous pass missed.
DAILY_WINDOW_DAYS = 8
SNAPSHOT_DAYS = 30
TOP_TOOLS_LIMIT = 8
MODEL_BREAKDOWN_LIMIT = 8

_DAY_RE = re.compile(r"\A\d{4}-\d{2}-\d{2}\Z")


def window_cutoff_epoch(window_days: int, now: float | None = None) -> float:
    """Calendar-day-aligned cutoff for a trailing ``window_days`` window.

    A rolling ``now - window_days*86400`` cutoff lands mid-day on the oldest
    day in the window, and drifts *through* that day as the time-of-day the
    pass happens to run varies — so on that day's LAST pass inside the
    window (right before it rolls out and stops being recomputed forever),
    it can be captured as a partial slice. Because
    ``upsert_runtime_usage_daily`` is an absolute-replacement upsert, that
    partial total then overwrites what was a complete day for good. Aligning
    to midnight UTC of ``today - (window_days - 1)`` guarantees the oldest
    day is always captured from its own start, in full, right up until it
    exits the window. Computed host-side (not inside the in-container
    script) so it is unit-testable without a container.
    """
    moment = datetime.now(UTC) if now is None else datetime.fromtimestamp(now, UTC)
    cutoff_date = (moment - timedelta(days=window_days - 1)).date()
    return datetime(cutoff_date.year, cutoff_date.month, cutoff_date.day, tzinfo=UTC).timestamp()


# Runs inside a runtime container. Read-only by construction: the SessionDB
# shim wraps a mode=ro sqlite connection, so even the engine's flush hook
# (absent on the shim) cannot touch the file.
_INSIGHTS_SCRIPT = """
import json, sqlite3, sys, time
from datetime import datetime, timezone
sys.path.insert(0, "/opt/hermes")
from agent.insights import InsightsEngine, _estimate_cost

class _ReadOnlyDB:
    pass

db = _ReadOnlyDB()
db._conn = sqlite3.connect("file:/opt/data/state.db?mode=ro", uri=True)
db._conn.row_factory = sqlite3.Row
engine = InsightsEngine(db)
report = engine.generate(days=%(snapshot_days)d)
# Cutoff is computed host-side (calendar-day-aligned) and passed in as a
# literal — see window_cutoff_epoch() in runtime_insights_sync.py.
cutoff = %(cutoff)r
daily = {}
for session in engine._get_sessions(cutoff, None):
    started = session.get("started_at")
    if not started:
        continue
    day = datetime.fromtimestamp(started, timezone.utc).strftime("%%Y-%%m-%%d")
    row = daily.setdefault(day, {
        "turns": 0, "sessions": 0, "tokens_in": 0, "tokens_out": 0,
        "cost": 0.0, "statuses": [],
    })
    row["turns"] += int(session.get("message_count") or 0)
    row["sessions"] += 1
    row["tokens_in"] += int(session.get("input_tokens") or 0)
    row["tokens_out"] += int(session.get("output_tokens") or 0)
    estimate, status = _estimate_cost(session)
    row["cost"] += float(estimate or 0.0)
    row["statuses"].append(status)
tools = [
    {"name": tool.get("tool"), "count": tool.get("count")}
    for tool in (report.get("tools") or [])[:%(tools_limit)d]
]
total_tokens = sum(int(m.get("total_tokens") or 0) for m in (report.get("models") or []))
models = [
    {
        "model": m.get("model"),
        "tokens": int(m.get("total_tokens") or 0),
        "share": (int(m.get("total_tokens") or 0) / total_tokens) if total_tokens else 0.0,
        "cost_status": m.get("cost_status"),
    }
    for m in (report.get("models") or [])[:%(models_limit)d]
]
db._conn.close()
print(json.dumps({"daily": daily, "top_tools": tools, "model_breakdown": models}))
"""


class RuntimeTargetLike(Protocol):
    runtime_id: str
    container_ref: str | None


def day_cost_status(statuses: list[Any]) -> str | None:
    """Collapse the engine's per-session cost statuses into one label."""
    present = {status for status in statuses if isinstance(status, str)}
    if not present:
        return None
    if present <= {"included"}:
        return "included"
    if present - {"unknown"}:
        return "estimated"
    return "unknown"


class RuntimeInsightsSync:
    def __init__(self, clock: Any = time.monotonic, runner: Any = subprocess.run) -> None:
        self.docker_bin = os.environ.get("DOCKER_BIN", "docker")
        interval_raw = os.environ.get("RUNTIME_INSIGHTS_INTERVAL_SECONDS", "").strip()
        try:
            self.interval = float(interval_raw) if interval_raw else SYNC_INTERVAL_SECONDS
        except ValueError:
            self.interval = SYNC_INTERVAL_SECONDS
        self.interval = max(self.interval, 600.0)
        self._clock = clock
        self._run = runner
        # First pass shortly after start (a worker restart doubles as an
        # immediate refresh), then daily.
        self._next_run = 0.0

    def due(self) -> bool:
        return self._clock() >= self._next_run

    def run(self, bridge: Any, targets: Iterable[RuntimeTargetLike]) -> int:
        """One sync pass over every runtime. Returns rows upserted."""
        self._next_run = self._clock() + self.interval
        upserted = 0
        for target in targets:
            if not target.container_ref:
                continue
            try:
                upserted += self.sync_target(bridge, target)
            except Exception as error:  # noqa: BLE001 - one runtime must not stop the rest
                print(
                    f"runtime_insights_failed runtime={target.runtime_id[:8]} "
                    f"type={type(error).__name__}",
                    flush=True,
                )
        return upserted

    def sync_target(self, bridge: Any, target: RuntimeTargetLike) -> int:
        report = self._collect(target)
        daily = report.get("daily")
        if not isinstance(daily, dict) or not daily:
            return 0
        top_tools = self._bounded_tools(report.get("top_tools"))
        model_breakdown = self._bounded_models(report.get("model_breakdown"))
        latest_day = max(day for day in daily if _DAY_RE.match(str(day)))
        upserted = 0
        for day in sorted(daily):
            if not _DAY_RE.match(str(day)):
                continue
            row = daily[day]
            if not isinstance(row, dict):
                continue
            statuses = row.get("statuses")
            is_latest = day == latest_day
            try:
                bridge.rest(
                    "rpc/upsert_runtime_usage_daily",
                    method="POST",
                    payload={
                        "target_runtime_id": target.runtime_id,
                        "target_day": day,
                        "target_turns": self._count(row.get("turns"), 10_000_000),
                        "target_sessions": self._count(row.get("sessions"), 1_000_000),
                        "target_tokens_in": self._count(row.get("tokens_in")),
                        "target_tokens_out": self._count(row.get("tokens_out")),
                        "target_est_cost_usd": round(float(row.get("cost") or 0.0), 4),
                        "target_cost_status": day_cost_status(
                            statuses if isinstance(statuses, list) else []
                        ),
                        # Trailing-30d snapshots ride the newest row only.
                        "target_top_tools": top_tools if is_latest else None,
                        "target_model_breakdown": model_breakdown if is_latest else None,
                    },
                )
                upserted += 1
            except Exception as error:  # noqa: BLE001 - one bad day must not stop the rest
                print(
                    f"runtime_insights_upsert_failed runtime={target.runtime_id[:8]} "
                    f"day={day} type={type(error).__name__}",
                    flush=True,
                )
        return upserted

    def _collect(self, target: RuntimeTargetLike) -> dict[str, Any]:
        script = _INSIGHTS_SCRIPT % {
            "snapshot_days": SNAPSHOT_DAYS,
            "cutoff": window_cutoff_epoch(DAILY_WINDOW_DAYS),
            "tools_limit": TOP_TOOLS_LIMIT,
            "models_limit": MODEL_BREAKDOWN_LIMIT,
        }
        completed = self._run(
            [
                self.docker_bin, "exec", "-i",
                "--user", "10000:10000",
                "--env", "HERMES_HOME=/opt/data",
                str(target.container_ref),
                "python", "-c", script,
            ],
            check=False,
            capture_output=True,
            text=True,
            timeout=120,
        )
        if completed.returncode != 0:
            raise RuntimeError(f"insights exec failed rc={completed.returncode}")
        raw = completed.stdout.strip()
        if not raw:
            return {}
        payload = json.loads(raw.splitlines()[-1])
        return payload if isinstance(payload, dict) else {}

    @staticmethod
    def _count(value: Any, cap: int = 1_000_000_000_000) -> int:
        if not isinstance(value, int) or isinstance(value, bool) or value < 0:
            return 0
        return min(value, cap)

    @staticmethod
    def _bounded_tools(tools: Any) -> list[dict[str, Any]] | None:
        if not isinstance(tools, list):
            return None
        bounded = [
            {"name": str(tool["name"])[:64], "count": int(tool["count"])}
            for tool in tools[:TOP_TOOLS_LIMIT]
            if isinstance(tool, dict)
            and isinstance(tool.get("name"), str)
            and isinstance(tool.get("count"), int)
            and tool["count"] >= 0
        ]
        return bounded or None

    @staticmethod
    def _bounded_models(models: Any) -> list[dict[str, Any]] | None:
        if not isinstance(models, list):
            return None
        bounded = []
        for model in models[:MODEL_BREAKDOWN_LIMIT]:
            if not isinstance(model, dict) or not isinstance(model.get("model"), str):
                continue
            tokens = model.get("tokens")
            share = model.get("share")
            bounded.append({
                "model": model["model"][:128],
                "tokens": tokens if isinstance(tokens, int) and tokens >= 0 else 0,
                "share": round(share, 4) if isinstance(share, (int, float)) and 0 <= share <= 1 else 0,
                "cost_status": model.get("cost_status")
                if model.get("cost_status") in ("estimated", "included", "unknown")
                else None,
            })
        return bounded or None
