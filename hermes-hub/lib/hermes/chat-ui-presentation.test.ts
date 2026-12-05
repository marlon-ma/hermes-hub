import assert from "node:assert/strict";
import test from "node:test";

import {
  initialChatUiPresentation,
  resolveChatUiPresentation,
} from "./chat-ui-presentation.ts";

test("inline is the safe initial mode and carousel stays in-flow", () => {
  assert.equal(initialChatUiPresentation(), "inline");
});

test("only a user gesture can escalate into fullscreen or picture-in-picture", () => {
  assert.equal(resolveChatUiPresentation("inline", "fullscreen", false), "inline");
  assert.equal(resolveChatUiPresentation("inline", "pip", false), "inline");
  assert.equal(resolveChatUiPresentation("inline", "fullscreen", true), "fullscreen");
  assert.equal(resolveChatUiPresentation("inline", "pip", true), "pip");
});

test("closing and in-flow modes never require escalation", () => {
  assert.equal(resolveChatUiPresentation("fullscreen", "inline", false), "inline");
  assert.equal(resolveChatUiPresentation("pip", "carousel", false), "carousel");
  assert.equal(resolveChatUiPresentation("inline", "unknown" as never, true), "inline");
});
