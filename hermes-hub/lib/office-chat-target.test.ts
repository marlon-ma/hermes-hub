import assert from "node:assert/strict";
import test from "node:test";
import { describeConversationId } from "./hermes/conversation-origin.ts";
import {
  isOfficeAgentId,
  isOfficeMainAgentId,
  officeChatHref,
  officeConversationId,
  officeFocusHref,
  officeMainAgentName,
  OFFICE_MAIN_AGENT_ID,
} from "./office-chat-target.ts";

test("office ids follow the presence upsert's shape", () => {
  for (const id of ["hermes", "support-triage-ab12cd", "A_b-9", "x".repeat(64)]) {
    assert.equal(isOfficeAgentId(id), true, id);
  }
  for (const id of ["", "-lead", "has space", "x".repeat(65), 7, null, undefined, "remote:x"]) {
    assert.equal(isOfficeAgentId(id), false, String(id));
  }
});

test("the office conversation id is the one the hub already badges as Office", () => {
  const id = officeConversationId("support-triage");
  assert.equal(id, "office-support-triage");
  assert.deepEqual(describeConversationId(id), { source: "office", sourceAgentId: "support-triage" });
  assert.deepEqual(describeConversationId(officeConversationId(OFFICE_MAIN_AGENT_ID)), {
    source: "office",
    sourceAgentId: "default",
  });
  // The main desk is the runtime's default profile; the Claw3D-era id still
  // resolves so conversations minted under it keep opening.
  assert.equal(isOfficeMainAgentId("default"), true);
  assert.equal(isOfficeMainAgentId("hermes"), true);
  assert.equal(isOfficeMainAgentId("researcher"), false);
});

test("deep links carry the workspace only when it is personal", () => {
  assert.equal(officeChatHref("saad"), "/office?chat=saad");
  assert.equal(officeChatHref("saad", "company"), "/office?chat=saad");
  assert.equal(officeChatHref("Support Triage", "personal"), "/office?chat=Support%20Triage&workspace=personal");
  assert.equal(officeFocusHref("saad", "personal"), "/office?focus=saad&workspace=personal");
  assert.equal(officeMainAgentName("company"), "Stack");
  assert.equal(officeMainAgentName("personal"), "Saad");
});
