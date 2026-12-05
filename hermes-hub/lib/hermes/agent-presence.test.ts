import assert from "node:assert/strict";
import test from "node:test";

import {
  agentStatusLabels,
  matchAssigneeDefinition,
  normalizeAgentStatus,
  presenceStripLine,
  presenceSubtitle,
  runtimeScopedAgentSlug,
  type AgentDefinitionRef,
  type AgentStatus,
} from "./agent-presence.ts";

test("normalizeAgentStatus passes the whole vocabulary through", () => {
  for (const status of Object.keys(agentStatusLabels) as AgentStatus[]) {
    assert.equal(normalizeAgentStatus(status), status);
  }
});

test("normalizeAgentStatus keeps the office presence vocabulary intact", () => {
  // The bridge posts these via office_presence_upsert; before this module the
  // hub collapsed the unknown ones to "offline" and lied about live agents.
  assert.equal(normalizeAgentStatus("working"), "working");
  assert.equal(normalizeAgentStatus("waiting"), "waiting");
  assert.equal(normalizeAgentStatus("needs_you"), "needs_you");
  assert.equal(normalizeAgentStatus("ready"), "ready");
});

test("normalizeAgentStatus maps anything unknown to offline", () => {
  assert.equal(normalizeAgentStatus("archived"), "offline");
  assert.equal(normalizeAgentStatus("Working"), "offline");
  assert.equal(normalizeAgentStatus(""), "offline");
});

test("every status renders a non-empty English label", () => {
  for (const label of Object.values(agentStatusLabels)) {
    assert.ok(label.trim().length > 0);
  }
  assert.equal(agentStatusLabels.working, "Working");
  assert.equal(agentStatusLabels.waiting, "Waiting");
  assert.equal(agentStatusLabels.needs_you, "Needs you");
});

test("presenceSubtitle shows detail only for live statuses", () => {
  assert.equal(presenceSubtitle("working", "Drafting the Monday update"), "Drafting the Monday update");
  assert.equal(presenceSubtitle("waiting", "Waiting on an approval"), "Waiting on an approval");
  for (const status of ["ready", "needs_you", "paused", "offline", "active", "draft", "needs_auth", "provisioning"] as AgentStatus[]) {
    assert.equal(presenceSubtitle(status, "Stale summary"), null);
  }
});

test("presenceSubtitle hides blank detail", () => {
  assert.equal(presenceSubtitle("working", ""), null);
  assert.equal(presenceSubtitle("working", "   "), null);
  assert.equal(presenceSubtitle("waiting", "\n\t"), null);
});

const RUNTIME_ID = "0b7f3d2a-9c41-4e58-8f10-2d6a7b9c0e13";

test("runtimeScopedAgentSlug mirrors the registrar's scoped slug", () => {
  // left(trim '-' from lower(regexp_replace(name, '[^a-zA-Z0-9]+', '-')), 53)
  // || '-' || left(runtime hex, 8) — 20260806080000_runtime_agent_registrar.sql.
  assert.equal(runtimeScopedAgentSlug("Fintech Pulse", RUNTIME_ID), "fintech-pulse-0b7f3d2a");
  assert.equal(runtimeScopedAgentSlug("office_helper", RUNTIME_ID), "office-helper-0b7f3d2a");
  assert.equal(runtimeScopedAgentSlug("--Deal--Desk--", RUNTIME_ID), "deal-desk-0b7f3d2a");
});

test("runtimeScopedAgentSlug caps the name part at 53 characters", () => {
  const slug = runtimeScopedAgentSlug("a".repeat(80), RUNTIME_ID);
  assert.equal(slug, `${"a".repeat(53)}-0b7f3d2a`);
});

const definitions: AgentDefinitionRef[] = [
  { id: "def-slug", name: "Renamed Agent", slug: "fintech-pulse-0b7f3d2a" },
  { id: "def-name", name: "Fintech Pulse", slug: "fintech-pulse-99999999" },
  { id: "def-null", name: "Deal Desk", slug: null },
];

test("matchAssigneeDefinition prefers the runtime-scoped slug", () => {
  assert.equal(matchAssigneeDefinition("fintech-pulse", RUNTIME_ID, definitions)?.id, "def-slug");
});

test("matchAssigneeDefinition falls back to a case-insensitive display name", () => {
  const others = definitions.filter((definition) => definition.id !== "def-slug");
  assert.equal(matchAssigneeDefinition("FINTECH PULSE", RUNTIME_ID, others)?.id, "def-name");
  assert.equal(matchAssigneeDefinition("deal desk", RUNTIME_ID, others)?.id, "def-null");
});

test("matchAssigneeDefinition returns null for unknown or blank assignees", () => {
  assert.equal(matchAssigneeDefinition("nobody-here", RUNTIME_ID, definitions), null);
  assert.equal(matchAssigneeDefinition("   ", RUNTIME_ID, definitions), null);
});

test("presenceStripLine reads as '<Agent> is working — <summary>'", () => {
  assert.equal(
    presenceStripLine("My Saad", "working", "Drafting the Monday update"),
    "My Saad is working — Drafting the Monday update",
  );
  assert.equal(
    presenceStripLine("Fintech Pulse", "waiting", "Waiting on an approval"),
    "Fintech Pulse is waiting — Waiting on an approval",
  );
});

test("presenceStripLine keeps the verb when the summary is blank", () => {
  assert.equal(presenceStripLine("My Saad", "working", ""), "My Saad is working");
  assert.equal(presenceStripLine("My Saad", "waiting", "  "), "My Saad is waiting");
});

test("presenceStripLine hides settled statuses and blank names", () => {
  for (const status of ["ready", "needs_you", "paused", "offline", "active"] as AgentStatus[]) {
    assert.equal(presenceStripLine("My Saad", status, "Stale summary"), null);
  }
  assert.equal(presenceStripLine("   ", "working", "Doing things"), null);
});
