"""Hourly rollup of the model gateway's spend ledger into Supabase.

The gateway (model-gateway/gateway.py) appends one content-free row per model
call to a droplet-local SQLite ledger. That file lives inside the
hermes-model-gateway container's volume, which rootless Docker makes
unreadable from the host — so, like every other in-container read this worker
does, the rollup goes through ``docker exec``. The in-container script
aggregates locally and prints day-level sums; only aggregates ever leave the
droplet, which is the privacy boundary the whole meter is built around.

Each pass recomputes absolute totals for the trailing window and upserts them
through the ``record_model_usage_rollup`` definer RPC, so the rollup is
idempotent — a crashed pass, a replayed pass, or a restored ledger all land on
the same numbers. The same pass prunes ledger rows past retention and
checkpoints the WAL (the "fsync on rollup" the spec asks for).

Soft budget: when MODEL_BUDGET_USD is set, month-to-date company spend at 80%
(and again at 100%) posts one alert per month per threshold to the #saad-ops
Slack rail. The gateway itself never hard-blocks.

Set MODEL_USAGE_GATEWAY_CONTAINER (normally ``hermes-model-gateway``) to
enable. Unset, the rollup is skipped entirely.
"""

from __future__ import annotations

import json
import os
import re
import subprocess
import time
from typing import Any

ROLLUP_INTERVAL_SECONDS = 3600.0
# Every hourly pass only recomputes this many trailing days — cheap, and
# comfortably covers same-day corrections/backfill. Upserting all 35 days
# cell-by-cell every hour was the actual cost; late arrivals older than this
# window still land correctly on the once-daily full pass below.
HOURLY_ROLLUP_WINDOW_DAYS = 2
# The full window, recomputed once a day instead of every hour. Comfortably
# covers a whole billing month plus late arrivals; the RPC rejects anything
# older than 60.
ROLLUP_WINDOW_DAYS = 35
DAILY_ROLLUP_INTERVAL_SECONDS = 24 * 3600.0
# Ledger rows older than this are pruned after a successful rollup. Retention
# outlives the recompute window so a missed pass never loses a day.
LEDGER_RETENTION_DAYS = 45

# Estimated USD per 1M tokens as (prompt, completion) — ballpark public API
# list prices as of 2026-08-07. The pilot's Codex traffic is
# subscription-billed, so these estimates are what the same tokens would have
# cost à la carte; models absent from the map roll up with est_cost null and
# the UI shows '—'.
PRICE_MAP_DATE = "2026-08-07"
PRICE_MAP: dict[str, tuple[float, float]] = {
    "gpt-5.5": (1.25, 10.00),
    "gpt-5.6": (1.25, 10.00),
    "gpt-5.6-sol": (1.25, 10.00),
    "gpt-5.6-terra": (2.50, 20.00),
    "gpt-5.6-mini": (0.25, 2.00),
}

_UUID_RE = re.compile(r"\A[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\Z")
_DAY_RE = re.compile(r"\A\d{4}-\d{2}-\d{2}\Z")

# Runs inside the gateway container via docker exec. Aggregates the ledger to
# day-level cells, prunes past retention, checkpoints the WAL, and prints one
# JSON array. Never emits row-level data.
_ROLLUP_SCRIPT = """
import json, sqlite3
conn = sqlite3.connect({path!r})
conn.execute("PRAGMA busy_timeout=5000")
rows = conn.execute(
    "SELECT date(ts, 'unixepoch') AS day, runtime_id, provider, model, source,"
    " COUNT(*), SUM(prompt_tokens), SUM(completion_tokens),"
    " SUM(CASE WHEN prompt_tokens IS NULL AND completion_tokens IS NULL THEN 1 ELSE 0 END)"
    " FROM model_usage"
    " WHERE ts >= strftime('%s', date('now', '-{day_offset} days'))"
    " GROUP BY day, runtime_id, provider, model, source"
).fetchall()
conn.execute(
    "DELETE FROM model_usage WHERE ts < strftime('%s', 'now') - {retention} * 86400"
)
conn.commit()
conn.execute("PRAGMA wal_checkpoint(TRUNCATE)")
print(json.dumps(rows))
"""


def estimate_cost_usd(
    model: str | None, prompt_tokens: int | None, completion_tokens: int | None
) -> float | None:
    """Cost of one aggregate cell from the static price map, or None.

    None means "no price to show" — model unknown, model unpriced, or every
    call in the cell had an unparseable usage block. Partially-metered cells
    price the tokens that were counted; the unmetered_requests column is how
    the UI knows to render the figure as approximate.
    """
    if not model or model not in PRICE_MAP:
        return None
    if prompt_tokens is None and completion_tokens is None:
        return None
    prompt_price, completion_price = PRICE_MAP[model]
    cost = (
        (prompt_tokens or 0) / 1_000_000 * prompt_price
        + (completion_tokens or 0) / 1_000_000 * completion_price
    )
    return round(cost, 4)


class ModelUsageRollup:
    def __init__(self, clock: Any = time.monotonic, runner: Any = subprocess.run) -> None:
        self.container = os.environ.get("MODEL_USAGE_GATEWAY_CONTAINER", "").strip()
        self.ledger_path = (
            os.environ.get("MODEL_USAGE_LEDGER_PATH", "").strip()
            or "/opt/model-usage/ledger.db"
        )
        self.docker_bin = os.environ.get("DOCKER_BIN", "docker")
        raw_budget = os.environ.get("MODEL_BUDGET_USD", "").strip()
        try:
            self.budget_usd = float(raw_budget) if raw_budget else None
        except ValueError:
            self.budget_usd = None
        if self.budget_usd is not None and self.budget_usd <= 0:
            self.budget_usd = None
        self._clock = clock
        self._run = runner
        # First pass shortly after start; hourly after that.
        self._next_run = 0.0
        # First pass is also a full-window pass (recomputes 35 days once at
        # startup so a long-down worker repairs its whole window immediately);
        # daily after that.
        self._next_full_run = 0.0
        # One alert per (month, threshold). In-memory on purpose: a worker
        # restart re-alerting once is fine, a DB table for it is not worth it.
        self._alerted: set[tuple[str, int]] = set()

    @property
    def configured(self) -> bool:
        return bool(self.container)

    def due(self) -> bool:
        return self.configured and self._clock() >= self._next_run

    def run(self, bridge: Any) -> int:
        """One rollup pass. Returns the number of cells upserted.

        Every hourly tick recomputes only HOURLY_ROLLUP_WINDOW_DAYS; once a
        day the pass instead covers the full ROLLUP_WINDOW_DAYS, so a late
        arrival or a missed hour still gets repaired without every pass
        paying the 35-day cost.
        """
        now = self._clock()
        full_pass = now >= self._next_full_run
        # Schedule the next pass first so a failing gateway can't hot-loop.
        self._next_run = now + ROLLUP_INTERVAL_SECONDS
        if full_pass:
            self._next_full_run = now + DAILY_ROLLUP_INTERVAL_SECONDS
        window_days = ROLLUP_WINDOW_DAYS if full_pass else HOURLY_ROLLUP_WINDOW_DAYS
        try:
            cells = self.collect(window_days)
        except Exception as error:  # noqa: BLE001 - a stuck container is not fatal
            print(f"model_usage_collect_failed type={type(error).__name__}", flush=True)
            return 0
        upserted = 0
        for cell in cells:
            try:
                bridge.rest(
                    "rpc/record_model_usage_rollup",
                    method="POST",
                    payload={
                        "target_runtime_id": cell["runtime_id"],
                        "target_day": cell["day"],
                        "target_provider": cell["provider"],
                        "target_model": cell["model"],
                        "target_source": cell["source"],
                        "target_requests": cell["requests"],
                        "target_prompt_tokens": cell["prompt_tokens"],
                        "target_completion_tokens": cell["completion_tokens"],
                        "target_unmetered_requests": cell["unmetered_requests"],
                        "target_est_cost_usd": cell["est_cost_usd"],
                    },
                )
                upserted += 1
            except Exception as error:  # noqa: BLE001 - one bad cell must not stop the rest
                print(
                    f"model_usage_upsert_failed runtime={cell['runtime_id'][:8]} "
                    f"type={type(error).__name__}",
                    flush=True,
                )
        # Month-to-date spend can only be summed correctly off the full
        # window (a 2-day hourly window would wildly undercount every day
        # past the 2nd of the month) — budget alerting stays daily-granular,
        # which is plenty for a soft 80%/100% notice.
        if full_pass:
            self._check_budget(cells)
        return upserted

    def collect(self, window_days: int = ROLLUP_WINDOW_DAYS) -> list[dict[str, Any]]:
        """Aggregate the in-container ledger into rollup cells over the
        trailing ``window_days`` (HOURLY_ROLLUP_WINDOW_DAYS on an hourly
        pass, ROLLUP_WINDOW_DAYS on the once-daily full pass)."""
        # Align the cutoff to a calendar-day (UTC midnight) boundary rather
        # than a rolling `now - window*86400` — a rolling cutoff lands mid-day
        # on the oldest day in the window, and since
        # record_model_usage_rollup is an absolute-replacement upsert, that
        # partial slice overwrites a previously complete day total every
        # single pass. `date('now', '-N days')` is a date string, which
        # SQLite's strftime('%s', ...) treats as that date's midnight.
        script = _ROLLUP_SCRIPT.format(
            path=self.ledger_path,
            day_offset=window_days - 1,
            retention=LEDGER_RETENTION_DAYS,
        )
        completed = self._run(
            [self.docker_bin, "exec", "-i", self.container, "python3", "-c", script],
            check=False,
            capture_output=True,
            text=True,
            timeout=120,
        )
        if completed.returncode != 0:
            raise RuntimeError(f"gateway ledger exec failed rc={completed.returncode}")
        raw = completed.stdout.strip()
        payload = json.loads(raw.splitlines()[-1]) if raw else []
        if not isinstance(payload, list):
            raise RuntimeError("gateway ledger aggregate was not a list")
        cells: list[dict[str, Any]] = []
        for row in payload:
            cell = self._cell_of(row)
            if cell is not None:
                cells.append(cell)
        return cells

    @staticmethod
    def _cell_of(row: Any) -> dict[str, Any] | None:
        if not isinstance(row, list) or len(row) != 9:
            return None
        day, runtime_id, provider, model, source, requests, prompt, completion, unmetered = row
        if not isinstance(day, str) or not _DAY_RE.match(day):
            return None
        # The ledger is written from route data, but it crossed a container
        # boundary — validate before it becomes an RPC argument.
        if not isinstance(runtime_id, str) or not _UUID_RE.match(runtime_id.lower()):
            return None
        if not isinstance(provider, str) or not re.match(r"\A[a-z0-9][a-z0-9_-]{0,31}\Z", provider):
            return None
        if model is not None and (not isinstance(model, str) or not 1 <= len(model) <= 128):
            return None
        if source not in ("company", "personal"):
            return None
        if not isinstance(requests, int) or requests <= 0:
            return None
        prompt = prompt if isinstance(prompt, int) and prompt >= 0 else None
        completion = completion if isinstance(completion, int) and completion >= 0 else None
        unmetered = unmetered if isinstance(unmetered, int) and 0 <= unmetered <= requests else 0
        return {
            "day": day,
            "runtime_id": runtime_id.lower(),
            "provider": provider,
            "model": model,
            "source": source,
            "requests": requests,
            "prompt_tokens": prompt,
            "completion_tokens": completion,
            "unmetered_requests": unmetered,
            "est_cost_usd": estimate_cost_usd(model, prompt, completion),
        }

    def _check_budget(self, cells: list[dict[str, Any]]) -> None:
        """Soft alert at 80% / 100% of MODEL_BUDGET_USD — never a block."""
        if self.budget_usd is None:
            return
        month = time.strftime("%Y-%m", time.gmtime())
        spend = sum(
            cell["est_cost_usd"] or 0.0
            for cell in cells
            if cell["source"] == "company" and cell["day"].startswith(month)
        )
        percent = spend / self.budget_usd * 100
        for threshold in (100, 80):
            if percent < threshold or (month, threshold) in self._alerted:
                continue
            self._alerted.add((month, threshold))
            try:
                from hermes_runtime_worker import ops_notify

                ops_notify(
                    f"model_budget_{threshold}",
                    f"Model spend at {threshold}% of budget "
                    f"(~${spend:.2f} of ${self.budget_usd:.2f} this month)",
                )
            except Exception:  # noqa: BLE001 - alerting must never break the rollup
                pass
            break
