"""Materialise an approved Company Brain release into the company runtime.

Plumbing constraints this module is built around (verified on the pilot):

- The company volume belongs to the container's uid namespace (host uid
  109999, mode 0700), so the worker user cannot touch it host-side. Every
  file write goes through ``docker exec --user 0:0`` — the same envelope
  ApprovalSync uses — and never through HERMES_COMPANY_CONFIG_PATH, which is
  not even configured on the pilot host.
- ``company_config_jobs.request`` is capped at 64 KiB, so the job carries only
  {release_id, version, retire_release_id}. Item content is fetched from
  Supabase under the runtime-worker RLS policies that ship with this feature,
  and verified against each row's content_hash before a byte reaches the
  container.
- Status flips happen *after* the container write succeeds, retiring the old
  release first so the one-active-release index is never violated. A failure
  mid-write therefore leaves the previous release live, which is exactly what
  the UI promises ("The previous release is still live.").
"""

from __future__ import annotations

import hashlib
import json
import os
import pathlib
import re
import subprocess
from datetime import datetime, timedelta, timezone
from typing import Any

KNOWLEDGE_DIR = "/opt/data/knowledge"
BIN_PATH = "/opt/data/bin/brain-search"
SKILL_PATH = "/opt/data/skills/hawala/company-brain-search/SKILL.md"
ITEM_KINDS = ("instruction", "knowledge", "workflow", "example")

_UUID_RE = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", re.IGNORECASE)
# Manifest paths are written by the operator-authed Hub route, but the worker
# treats them as untrusted: one flat filename under a fixed kind directory,
# shell-safe charset, no traversal possible by construction.
_PATH_RE = re.compile(
    r"^knowledge/(instruction|knowledge|workflow|example)/[A-Za-z0-9][A-Za-z0-9._-]{0,150}\.md$"
)

SKILL_DOCUMENT = """---
name: company-brain-search
description: "Search Hawala's approved company knowledge before answering questions about policy, process, product, or history. Run brain-search '<query>' and cite the item title and release version."
user-invocable: true
argument-hint: "[what to look up]"
---

# Company Brain search

Before answering questions about Hawala policy, process, product, or history:

1. Run `brain-search '<query>'` (`--kind instruction|knowledge|workflow|example`
   narrows, `--limit N` widens). `/opt/data/bin` holds the executable; use the
   full path if `brain-search` alone is not found.
2. **Citation contract.** When your answer uses an approved knowledge item,
   cite it inline as `[Brain v{release_version} · {title}]` — both fields are
   in every brain-search result. If the person asks where it came from, the
   result's `credited_to` and `approved_at` answer that. When your answer
   comes from a live source instead (Intercom, GitHub, the replica, web
   search), say which one. When it comes only from conversation memory, say
   so. **Never present uncited recall as approved company knowledge.**
3. If it returns `[]`, say the Company Brain has no approved answer yet and
   offer to check Intercom, GitHub, or the replica instead. Do not guess.
   If a result carries `"stale": true`, its review-by date has passed — hedge
   explicitly: "per Brain v{release_version} (last reviewed {review_by} — may
   be outdated)". The flag is precomputed; never do date math yourself.
4. `brain-search --history '<query>'` searches raw Slack history. That corpus
   is **unapproved** — every result says "history match — not reviewed
   knowledge"; keep that label when you relay one.
5. On `index_rebuild_required`, run `brain-search --rebuild` once and retry.

`/opt/data/knowledge/INDEX.md` lists every approved item if you prefer to
browse instead of search. The index refreshes on every release activation.
"""


class BrainReleaseError(RuntimeError):
    def __init__(self, error_code: str, detail: str) -> None:
        super().__init__(detail)
        self.error_code = error_code


def _require_uuid(value: Any, name: str) -> str:
    if not isinstance(value, str) or not _UUID_RE.match(value):
        raise BrainReleaseError("brain_release_request_invalid", f"invalid {name}")
    return value.lower()


class BrainReleaseApplier:
    """Writes a release's items into the company volume and flips its state."""

    def __init__(self) -> None:
        self.docker_bin = os.environ.get("DOCKER_BIN", "docker")

    @staticmethod
    def enabled(runtime: Any) -> bool:
        # Any docker-reachable target is enough: the claim query already scopes
        # to this worker's runtime ids, and the pilot targets file predates the
        # workspace_mode field (absent means RuntimeTarget defaults 'personal'),
        # so keying on that field here would disable the applier exactly where
        # it is needed.
        return any(target.container_ref for target in runtime.targets.values())

    def _exec(
        self,
        target: Any,
        args: list[str],
        stdin: str | None = None,
        timeout: int = 120,
    ) -> subprocess.CompletedProcess[str]:
        return subprocess.run(
            [
                self.docker_bin, "exec", "-i", "--user", "0:0",
                "--env", "HERMES_HOME=/opt/data",
                target.container_ref, *args,
            ],
            check=False, capture_output=True, text=True, input=stdin, timeout=timeout,
        )

    def _write_file(self, target: Any, path: str, content: str, mode: str = "0644") -> None:
        parent = path.rsplit("/", 1)[0]
        completed = self._exec(
            target,
            ["sh", "-c", f"mkdir -p '{parent}' && cat > '{path}' && chmod {mode} '{path}'"],
            stdin=content,
        )
        if completed.returncode != 0:
            raise BrainReleaseError(
                "brain_release_container_write", f"write failed for {path}: {completed.stderr[:160]}"
            )

    # ------------------------------------------------------------------ fetch

    def _fetch_release(self, bridge: Any, job: dict[str, Any], request: dict[str, Any]) -> dict[str, Any]:
        release_id = _require_uuid(request.get("release_id"), "release_id")
        rows = bridge.rest(
            "company_brain_releases",
            query=[
                ("select", "id,organization_id,version,status,title,manifest,approved_at"),
                ("id", f"eq.{release_id}"),
            ],
        )
        if not rows:
            raise BrainReleaseError("brain_release_missing", f"release {release_id} not found")
        release = rows[0]
        if release.get("organization_id") != job.get("organization_id"):
            raise BrainReleaseError("brain_release_mismatch", "release organization mismatch")
        if request.get("version") != release.get("version"):
            raise BrainReleaseError("brain_release_mismatch", "release version mismatch")
        return release

    def _fetch_items(self, bridge: Any, release: dict[str, Any]) -> list[dict[str, Any]]:
        rows = bridge.rest(
            "company_brain_release_items",
            query=[
                ("select", "id,candidate_id,item_kind,title,content,content_hash"),
                ("release_id", f"eq.{release['id']}"),
                ("order", "created_at.asc"),
            ],
        )
        if not rows:
            raise BrainReleaseError("brain_release_empty", "release has no items")
        return rows

    @staticmethod
    def _review_by(entry: dict[str, Any], release: dict[str, Any]) -> str:
        """The item's review-by date (YYYY-MM-DD), or '' for evergreen.

        `review_after_days: null` is an explicit "No review needed"; a manifest
        written before the freshness feature has no key at all and defaults to
        the standard 90-day cycle. A [Still accurate] confirmation restarts the
        cycle from `review_confirmed_at`.
        """
        if "review_after_days" in entry:
            days = entry.get("review_after_days")
            if days is None:
                return ""
            if not isinstance(days, int) or isinstance(days, bool) or not 1 <= days <= 3650:
                raise BrainReleaseError(
                    "brain_release_manifest_invalid", f"invalid review_after_days: {days!r:.40}"
                )
        else:
            days = 90
        base = entry.get("review_confirmed_at") or release.get("approved_at")
        if not isinstance(base, str) or not base:
            return ""
        try:
            start = datetime.fromisoformat(base.replace("Z", "+00:00"))
        except ValueError:
            raise BrainReleaseError(
                "brain_release_manifest_invalid", f"invalid review base date: {base!r:.40}"
            ) from None
        return (start + timedelta(days=days)).date().isoformat()

    @staticmethod
    def _manifest_paths(
        release: dict[str, Any], items: list[dict[str, Any]]
    ) -> tuple[dict[str, str], dict[str, str], dict[str, str]]:
        manifest = release.get("manifest") or {}
        entries = manifest.get("items") if isinstance(manifest, dict) else None
        if not isinstance(entries, list):
            raise BrainReleaseError("brain_release_manifest_invalid", "manifest has no items")
        paths: dict[str, str] = {}
        credits: dict[str, str] = {}
        reviews: dict[str, str] = {}
        seen: set[str] = set()
        for entry in entries:
            if not isinstance(entry, dict):
                raise BrainReleaseError("brain_release_manifest_invalid", "manifest entry not an object")
            path = entry.get("path")
            candidate_id = entry.get("candidate_id")
            if not isinstance(path, str) or not _PATH_RE.match(path):
                raise BrainReleaseError("brain_release_manifest_invalid", f"unsafe manifest path: {path!r:.80}")
            if path in seen:
                raise BrainReleaseError("brain_release_manifest_invalid", f"duplicate manifest path: {path}")
            seen.add(path)
            key = _require_uuid(candidate_id, "manifest candidate_id")
            paths[key] = path
            reviews[key] = BrainReleaseApplier._review_by(entry, release)
            credited = entry.get("credited_to")
            if isinstance(credited, str) and credited.strip():
                credits[key] = " ".join(credited.split())[:160]
        missing = [item["candidate_id"] for item in items if item.get("candidate_id") not in paths]
        if missing or len(entries) != len(items):
            raise BrainReleaseError("brain_release_manifest_invalid", "manifest does not cover release items")
        return paths, credits, reviews

    @staticmethod
    def _verify_integrity(items: list[dict[str, Any]]) -> None:
        for item in items:
            content = item.get("content")
            digest = hashlib.sha256(str(content).encode("utf-8")).hexdigest()
            if digest != item.get("content_hash"):
                raise BrainReleaseError(
                    "brain_release_integrity",
                    f"content hash mismatch for item {item.get('id')}",
                )

    # -------------------------------------------------------------- materialise

    @staticmethod
    def _render_item(
        item: dict[str, Any],
        release: dict[str, Any],
        credited_to: str,
        approved_by: str,
        review_by: str = "",
    ) -> str:
        front = "\n".join(
            [
                "---",
                f"brain_item_id: {item['id']}",
                f"release_version: {release['version']}",
                f"title: {json.dumps(item['title'], ensure_ascii=False)}",
                f"kind: {item['item_kind']}",
                f"approved_at: {release.get('approved_at') or ''}",
                f"approved_by: {json.dumps(approved_by, ensure_ascii=False)}",
                f"credited_to: {json.dumps(credited_to, ensure_ascii=False)}",
                # Empty means evergreen — "No review needed" in the composer.
                f"review_by: {review_by}",
                "source: learning",
                "---",
            ]
        )
        return f"{front}\n\n{item['content']}\n"

    @staticmethod
    def _render_index(
        release: dict[str, Any],
        items: list[dict[str, Any]],
        paths: dict[str, str],
        credits: dict[str, str],
    ) -> str:
        approved = str(release.get("approved_at") or "")[:10]
        lines = [
            f"# Company Brain — release v{release['version']}",
            "",
            f"{release.get('title', '')} · approved {approved or 'n/a'} · {len(items)} items.",
            "Search with `brain-search '<query>'`; browse below.",
            "",
        ]
        for item in sorted(items, key=lambda row: (row["item_kind"], row["title"])):
            credit = credits.get(item["candidate_id"], "a Hawala teammate")
            lines.append(
                f"- [{item['item_kind']}] {item['title']} — {paths[item['candidate_id']]}"
                f" (approved {approved} · credited to {credit})"
            )
        return "\n".join(lines) + "\n"

    def _stage_and_promote(
        self,
        target: Any,
        release: dict[str, Any],
        items: list[dict[str, Any]],
        paths: dict[str, str],
        credits: dict[str, str],
        approved_by: str,
        reviews: dict[str, str] | None = None,
    ) -> None:
        version = release["version"]
        if not isinstance(version, int) or version <= 0:
            raise BrainReleaseError("brain_release_request_invalid", "invalid version")
        staging = f"{KNOWLEDGE_DIR}/.staging-v{version}"
        reset = self._exec(target, ["sh", "-c", f"rm -rf '{staging}' && mkdir -p '{staging}'"])
        if reset.returncode != 0:
            raise BrainReleaseError("brain_release_container_write", f"staging reset failed: {reset.stderr[:160]}")
        for item in items:
            relative = paths[item["candidate_id"]].removeprefix("knowledge/")
            credited = credits.get(item["candidate_id"], "a Hawala teammate")
            review_by = (reviews or {}).get(item["candidate_id"], "")
            self._write_file(
                target, f"{staging}/{relative}",
                self._render_item(item, release, credited, approved_by, review_by),
            )
        self._write_file(
            target, f"{staging}/INDEX.md", self._render_index(release, items, paths, credits)
        )
        # Old kind directories and INDEX.md go away in the same shell as the
        # staging move, so there is no moment with a half-empty tree.
        promote = self._exec(
            target,
            [
                "sh", "-c",
                f"set -e; cd '{KNOWLEDGE_DIR}'; "
                "rm -rf instruction knowledge workflow example INDEX.md; "
                f"mv '{staging}'/* .; rmdir '{staging}'; chmod -R a+rX .",
            ],
        )
        if promote.returncode != 0:
            raise BrainReleaseError("brain_release_container_write", f"promote failed: {promote.stderr[:160]}")

    def _install_search(self, target: Any) -> None:
        source = pathlib.Path(__file__).with_name("brain_search.py").read_text(encoding="utf-8")
        self._write_file(target, BIN_PATH, source, mode="0755")
        self._write_file(target, SKILL_PATH, SKILL_DOCUMENT)

    def _rebuild_index(self, target: Any, expected: int) -> int:
        completed = self._exec(target, ["python", BIN_PATH, "--rebuild"], timeout=180)
        if completed.returncode != 0:
            raise BrainReleaseError("brain_release_index", f"rebuild failed: {completed.stderr[:160]}")
        try:
            indexed = json.loads(completed.stdout.strip() or "{}").get("indexed")
        except json.JSONDecodeError:
            indexed = None
        if indexed != expected:
            raise BrainReleaseError(
                "brain_release_index", f"index count {indexed!r} != expected {expected}"
            )
        return indexed

    # ------------------------------------------------------------------- flips

    @staticmethod
    def _now() -> str:
        return datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")

    def _flip_statuses(
        self,
        bridge: Any,
        release: dict[str, Any],
        items: list[dict[str, Any]],
        retire_release_id: str | None,
    ) -> None:
        timestamp = self._now()
        if retire_release_id:
            bridge.rest(
                "company_brain_releases",
                method="PATCH",
                query=[("id", f"eq.{retire_release_id}"), ("status", "eq.active")],
                payload={"status": "retired", "updated_at": timestamp},
                prefer="return=minimal",
            )
        bridge.rest(
            "company_brain_releases",
            method="PATCH",
            query=[("id", f"eq.{release['id']}"), ("status", "eq.approved")],
            payload={"status": "active", "activated_at": timestamp, "updated_at": timestamp},
            prefer="return=minimal",
        )
        candidate_ids = sorted({item["candidate_id"] for item in items})
        bridge.rest(
            "company_learning_candidates",
            method="PATCH",
            query=[
                ("id", f"in.({','.join(candidate_ids)})"),
                ("status", "eq.approved"),
            ],
            payload={"status": "published", "updated_at": timestamp},
            prefer="return=minimal",
        )

    def mark_failed(self, bridge: Any, request: Any) -> None:
        """Best-effort terminal state so the UI shows 'Needs attention'."""
        try:
            release_id = _require_uuid((request or {}).get("release_id"), "release_id")
            bridge.rest(
                "company_brain_releases",
                method="PATCH",
                query=[("id", f"eq.{release_id}"), ("status", "eq.approved")],
                payload={"status": "failed", "updated_at": self._now()},
                prefer="return=minimal",
            )
        except BaseException:
            pass

    # ------------------------------------------------------------------- apply

    def apply(self, bridge: Any, runtime: Any, job: dict[str, Any]) -> dict[str, Any]:
        request = job.get("request")
        if not isinstance(request, dict) or request.get("schema_version") != 1:
            raise BrainReleaseError("brain_release_request_invalid", "unsupported request schema")
        retire_raw = request.get("retire_release_id")
        retire_release_id = _require_uuid(retire_raw, "retire_release_id") if retire_raw else None

        target = runtime.target(job)
        if not target.container_ref:
            raise BrainReleaseError("brain_release_no_container", "runtime target has no container")

        release = self._fetch_release(bridge, job, request)
        items = self._fetch_items(bridge, release)
        paths, credits, reviews = self._manifest_paths(release, items)
        self._verify_integrity(items)

        raw_approver = request.get("approved_by_name")
        approved_by = (
            " ".join(str(raw_approver).split())[:160]
            if isinstance(raw_approver, str) and raw_approver.strip()
            else "a Hawala admin"
        )
        self._stage_and_promote(target, release, items, paths, credits, approved_by, reviews)
        self._install_search(target)
        indexed = self._rebuild_index(target, expected=len(items))
        runtime.health_target(target)

        self._flip_statuses(bridge, release, items, retire_release_id)
        return {
            "schema_version": 1,
            "kind": "brain_release",
            "version": release["version"],
            "files_written": len(items) + 1,
            "indexed": indexed,
            "retired_release_id": retire_release_id,
        }
