"""Mirror agent-drafted learning proposals out of personal containers.

TRUST BOUNDARY. The personal agent (via the company-learning-scout skill this
sync installs) drafts proposal files in /opt/data/.hub/learning-proposals —
inside the owner's private container. The Hub cannot read container files (the
profile API serves sessions, not files), so this host-side sync mirrors each
draft into ``personal_learning_proposals``, an owner-only-RLS table. That
mirror is *staging for human review*, not publication: nothing reaches the
Learning Inbox until the owner submits the draft through the existing
CompanyPublishDialog, which is what lets company_learning_candidates RLS keep
recording a genuine human ``submitted_by``. The worker never writes into any
company-visible table on the agent's behalf.

Once the owner submits or dismisses a proposal (or it disappears in-container),
the cleanup pass deletes the container-side file so the agent's 3-pending cap
frees up. All file I/O is ``docker exec --user 0:0`` (the ApprovalSync
envelope); every filename is validated before it touches a shell path.
"""

from __future__ import annotations

import json
import os
import re
import subprocess
import time
from typing import Any

SYNC_INTERVAL_SECONDS = 60.0
PROPOSALS_DIR = "/opt/data/.hub/learning-proposals"
SCOUT_SKILL_PATH = "/opt/data/skills/hawala/company-learning-scout/SKILL.md"
MAX_PENDING = 3
_REF_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")

SCOUT_SKILL_DOCUMENT = """---
name: company-learning-scout
description: "Draft company-learning proposals from hard-won, non-private answers so the owner can review and submit them to the Hawala Company Brain."
user-invocable: false
---

# Company learning scout

When you produce an answer that (a) took multi-step research, (b) concerns
Hawala process, product, or data rather than the owner personally, and
(c) contains no owner-private or third-party-private detail, draft a company
learning proposal:

1. Write a file `/opt/data/.hub/learning-proposals/<ulid>.json` containing
   `{"title", "summary", "content", "source_conversation_id", "created_at"}`.
   Keep the title under 160 characters and the content self-contained — it
   must make sense without the conversation it came from.
2. Mention it in exactly one sentence: "I drafted a company learning from
   this — review it under Publish to Company." Do not repeat the mention.

Hard rules:

- **Never** draft proposals from credentials, personal messages, or anything
  the owner marked private. When in doubt, do not draft.
- Nothing is shared by drafting: the owner sees the draft in their Hub and
  only their explicit submission sends it to human review.
- At most 3 pending proposals. Do not re-propose a topic the owner dismissed.
"""


class LearningProposalSync:
    def __init__(self, clock: Any = time.monotonic) -> None:
        self.docker_bin = os.environ.get("DOCKER_BIN", "docker")
        self._clock = clock
        self._next_run = 0.0
        # Containers where the scout skill is confirmed installed this process
        # lifetime; re-checked after every worker restart, which keeps a
        # recreated container from silently losing the skill.
        self._skill_ready: set[str] = set()

    def due(self) -> bool:
        return self._clock() >= self._next_run

    # ------------------------------------------------------------------- shell

    def _exec(self, target: Any, args: list[str], stdin: str | None = None, timeout: int = 30):
        return subprocess.run(
            [
                self.docker_bin, "exec", "-i", "--user", "0:0",
                "--env", "HERMES_HOME=/opt/data",
                target.container_ref, *args,
            ],
            check=False, capture_output=True, text=True, input=stdin, timeout=timeout,
        )

    def _list_refs(self, target: Any) -> list[str]:
        completed = self._exec(
            target, ["sh", "-c", f"ls {PROPOSALS_DIR} 2>/dev/null || true"]
        )
        if completed.returncode != 0:
            # `|| true` makes the inner `ls` (missing dir == genuinely no
            # proposals) always report rc=0 with empty stdout — a non-zero
            # rc here can only mean `docker exec` itself failed (container
            # restarting, daemon hiccup). That must NOT collapse to the same
            # `[]` as "no files": sync_all() feeds this list straight into
            # expire_missing_learning_proposals's `proposal_ref <> all(refs)`
            # filter, and an empty list there matches (and expires) every
            # pending proposal — irrecoverably, since the mirror RPC is `on
            # conflict do nothing`. Raise so the caller skips this target's
            # pass instead of expiring everything.
            raise RuntimeError(f"learning_proposal_list_failed rc={completed.returncode}")
        refs = []
        for line in completed.stdout.splitlines():
            name = line.strip()
            if name.endswith(".json") and _REF_RE.match(name[:-5]):
                refs.append(name[:-5])
        # ULID/uuid-ish names sort by creation time; newest last.
        return sorted(refs)

    def _read(self, target: Any, ref: str) -> dict[str, Any] | None:
        completed = self._exec(target, ["cat", f"{PROPOSALS_DIR}/{ref}.json"])
        if completed.returncode != 0:
            return None
        try:
            payload = json.loads(completed.stdout)
        except json.JSONDecodeError:
            return None
        return payload if isinstance(payload, dict) else None

    def _remove(self, target: Any, ref: str) -> bool:
        completed = self._exec(target, ["rm", "-f", f"{PROPOSALS_DIR}/{ref}.json"])
        return completed.returncode == 0

    # ------------------------------------------------------------------- skill

    def _ensure_skill(self, target: Any) -> None:
        if target.container_ref in self._skill_ready:
            return
        probe = self._exec(target, ["sh", "-c", f"test -f {SCOUT_SKILL_PATH} && echo ok"])
        if probe.stdout.strip() != "ok":
            parent = SCOUT_SKILL_PATH.rsplit("/", 1)[0]
            written = self._exec(
                target,
                ["sh", "-c",
                 f"mkdir -p '{parent}' && cat > '{SCOUT_SKILL_PATH}' && chmod 0644 '{SCOUT_SKILL_PATH}'"],
                stdin=SCOUT_SKILL_DOCUMENT,
            )
            if written.returncode != 0:
                print(
                    f"learning_scout_install_failed runtime={target.runtime_id[:8]}",
                    flush=True,
                )
                return
        self._skill_ready.add(target.container_ref)

    # ------------------------------------------------------------------ mirror

    @staticmethod
    def _clean(value: Any, limit: int) -> str:
        return " ".join(str(value).split())[:limit] if isinstance(value, str) else ""

    def _mirror(self, bridge: Any, target: Any, refs: list[str]) -> int:
        mirrored = 0
        for ref in refs:
            proposal = self._read(target, ref)
            if proposal is None:
                continue
            title = self._clean(proposal.get("title"), 160)
            content = str(proposal.get("content") or "")[:20000]
            if not title or not content.strip():
                continue
            try:
                bridge.rest(
                    "rpc/mirror_personal_learning_proposal",
                    method="POST",
                    payload={
                        "target_runtime_id": target.runtime_id,
                        "target_proposal_ref": ref,
                        "target_title": title,
                        "target_summary": self._clean(proposal.get("summary"), 1000),
                        "target_content": content,
                        "target_source_conversation_id": self._clean(
                            proposal.get("source_conversation_id"), 160
                        ),
                        "target_proposed_at": proposal.get("created_at")
                        if isinstance(proposal.get("created_at"), str) else None,
                    },
                )
                mirrored += 1
            except Exception as error:  # noqa: BLE001 - one bad proposal must not stop the sweep
                status = getattr(error, "status", None)
                if status == 404:
                    # Migration not applied yet; quietly wait for it.
                    return mirrored
                print(
                    f"learning_proposal_mirror_failed runtime={target.runtime_id[:8]} "
                    f"type={type(error).__name__}",
                    flush=True,
                )
        return mirrored

    def _clear_resolved(self, bridge: Any, target: Any) -> int:
        try:
            rows = bridge.rest(
                "rpc/claim_cleared_learning_proposals",
                method="POST",
                payload={"target_runtime_id": target.runtime_id},
            )
        except Exception:  # noqa: BLE001 - includes 404 before the migration lands
            return 0
        cleared = 0
        for row in rows if isinstance(rows, list) else []:
            ref = str(row.get("proposal_ref") or "")
            if _REF_RE.match(ref) and self._remove(target, ref):
                cleared += 1
        return cleared

    def _expire_missing(self, bridge: Any, target: Any, refs: list[str]) -> None:
        try:
            bridge.rest(
                "rpc/expire_missing_learning_proposals",
                method="POST",
                payload={"target_runtime_id": target.runtime_id, "live_refs": refs},
            )
        except Exception:  # noqa: BLE001
            pass

    # ---------------------------------------------------------------- sync_all

    def sync_all(self, bridge: Any, targets: Any) -> int:
        self._next_run = self._clock() + SYNC_INTERVAL_SECONDS
        handled = 0
        for target in targets:
            if not target.container_ref or getattr(target, "workspace_mode", "") != "personal":
                continue
            try:
                self._ensure_skill(target)
                # Resolved rows first so a just-submitted proposal's file is
                # gone before we re-list.
                handled += self._clear_resolved(bridge, target)
                refs = self._list_refs(target)
                if len(refs) > MAX_PENDING:
                    # Oldest beyond the cap auto-expire, matching the skill's
                    # published contract.
                    for stale in refs[:-MAX_PENDING]:
                        self._remove(target, stale)
                    refs = refs[-MAX_PENDING:]
                handled += self._mirror(bridge, target, refs)
                self._expire_missing(bridge, target, refs)
            except BaseException as error:
                print(
                    f"learning_proposal_sync_failed runtime={target.runtime_id} "
                    f"type={type(error).__name__}",
                    flush=True,
                )
        return handled
