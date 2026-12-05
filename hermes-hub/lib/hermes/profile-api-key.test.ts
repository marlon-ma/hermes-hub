import assert from "node:assert/strict";
import test from "node:test";

import { profileScopedApiKey } from "./profile-api-key.ts";

test("a profile-prefixed request signs with the derived per-profile key the worker wrote", () => {
  // Same fixture as runtime-worker/test_profile_multiplex_sync.py.
  assert.equal(profileScopedApiKey("runtime-key", "researcher"), "b4fda22884ae21c2be36d1c11690a45adea3573518d31365dc3c0460b6a30765");
  assert.notEqual(profileScopedApiKey("runtime-key", "analyst"), profileScopedApiKey("runtime-key", "researcher"));
});
