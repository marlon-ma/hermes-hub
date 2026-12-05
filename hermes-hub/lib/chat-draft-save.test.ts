import assert from "node:assert/strict";
import test from "node:test";
import { ChatDraftSave } from "./chat-draft-save.ts";

test("switching before the debounce ends persists the latest keystrokes", () => {
  const written: string[] = [];
  const draft = new ChatDraftSave((value) => written.push(value));
  draft.schedule("first keystroke");
  draft.schedule("latest draft");
  draft.flush();
  draft.flush();
  assert.deepEqual(written, ["latest draft"]);
});

test("sending clears queued draft text so unmount cannot restore it", () => {
  const written: string[] = [];
  const draft = new ChatDraftSave((value) => written.push(value));
  draft.schedule("message just sent");
  draft.clear();
  draft.flush();
  assert.deepEqual(written, [""]);
});
