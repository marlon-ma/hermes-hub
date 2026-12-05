import assert from "node:assert/strict";
import test from "node:test";
import { derivePersonalComposioUserId } from "./identity.ts";

const SALT_A = "salt-A-0123456789-0123456789-0123456789";
const SALT_B = "salt-B-0123456789-0123456789-0123456789";

const USER_A = "11111111-2222-3333-4444-555555555555";
const USER_B = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
const USER_C = "0f8fad5b-d9cb-469f-a165-70867728950e";
const USER_D = "7c9e6679-7425-40de-944b-e07fc1f90ae7";

const OUTPUT_PATTERN = /^cmp_p_[A-Za-z0-9_-]+$/;

test("deterministic: same inputs always derive the same ID", () => {
  const first = derivePersonalComposioUserId(SALT_A, USER_A);
  const second = derivePersonalComposioUserId(SALT_A, USER_A);
  assert.equal(first, second);
});

test("different users derive different IDs", () => {
  const ids = [USER_A, USER_B, USER_C, USER_D].map((user) =>
    derivePersonalComposioUserId(SALT_A, user),
  );
  assert.equal(new Set(ids).size, ids.length);
});

test("different salts derive different IDs for the same user", () => {
  assert.notEqual(
    derivePersonalComposioUserId(SALT_A, USER_A),
    derivePersonalComposioUserId(SALT_B, USER_A),
  );
});

test("version bump changes the output", () => {
  const v1 = derivePersonalComposioUserId(SALT_A, USER_A, 1);
  const v2 = derivePersonalComposioUserId(SALT_A, USER_A, 2);
  assert.notEqual(v1, v2);
  // Default version is 1.
  assert.equal(v1, derivePersonalComposioUserId(SALT_A, USER_A));
});

test("output leaks neither the raw UUID nor its hex form", () => {
  const id = derivePersonalComposioUserId(SALT_A, USER_C);
  const lower = id.toLowerCase();
  assert.ok(!lower.includes(USER_C.toLowerCase()));
  const hex = USER_C.replaceAll("-", "").toLowerCase();
  assert.ok(!lower.includes(hex));
  // Not even a fragment of the UUID's hex groups.
  for (const group of USER_C.toLowerCase().split("-")) {
    if (group.length >= 8) assert.ok(!lower.includes(group));
  }
});

test("output is cmp_p_ plus base64url charset only, no padding", () => {
  for (const user of [USER_A, USER_B, USER_C, USER_D]) {
    const id = derivePersonalComposioUserId(SALT_A, user);
    assert.match(id, OUTPUT_PATTERN);
    assert.ok(!id.includes("="));
    assert.ok(!id.includes("+"));
    assert.ok(!id.includes("/"));
  }
});

test("rejects a salt shorter than 32 characters", () => {
  assert.throws(
    () => derivePersonalComposioUserId("s".repeat(31), USER_A),
    /at least 32 characters/,
  );
  // Exactly 32 is accepted.
  assert.match(
    derivePersonalComposioUserId("s".repeat(32), USER_A),
    OUTPUT_PATTERN,
  );
});

test("rejects non-UUID user IDs", () => {
  const badUserIds = [
    "",
    "admin@example.com",
    "user-1",
    "11111111-2222-3333-4444-55555555555", // one hex short
    "11111111-2222-3333-4444-5555555555556", // one hex long
    "11111111222233334444555555555555", // missing dashes
    "g1111111-2222-3333-4444-555555555555", // non-hex char
    "' OR '1'='1", // SQL-ish
    "11111111-2222-3333-4444-555555555555; DROP TABLE users;--",
    " 11111111-2222-3333-4444-555555555555", // leading whitespace
    "11111111-2222-3333-4444-555555555555\n",
  ];
  for (const bad of badUserIds) {
    assert.throws(
      () => derivePersonalComposioUserId(SALT_A, bad),
      /strict auth\.users UUID/,
      `expected rejection for ${JSON.stringify(bad)}`,
    );
  }
});

test("rejects non-positive and non-integer versions", () => {
  for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.throws(
      () => derivePersonalComposioUserId(SALT_A, USER_A, bad),
      /positive integer/,
      `expected rejection for version ${bad}`,
    );
  }
});

// SECURITY PRIME DIRECTIVE: user A's identity must never collide with user
// B's. A map keyed by derived ID must keep one distinct entry per user.
test("cross-user confusion: a map keyed by derived ID cannot collide", () => {
  const users = [USER_A, USER_B, USER_C, USER_D];
  const byId = new Map<string, string>();
  for (const user of users) {
    const id = derivePersonalComposioUserId(SALT_A, user);
    assert.ok(
      !byId.has(id),
      `derived ID for ${user} collided with ${byId.get(id)}`,
    );
    byId.set(id, user);
  }
  assert.equal(byId.size, users.length);
});

// Postgres uuids are case-insensitive: the SAME user presented with different
// UUID casing must derive the SAME identity, otherwise one human would get two
// Composio identities (and two disjoint sets of connected accounts) depending
// on which layer stringified the uuid.
test("uuid case variants normalize to the same identity", () => {
  const lower = "0f8fad5b-d9cb-469f-a165-70867728950e";
  const upper = "0F8FAD5B-D9CB-469F-A165-70867728950E";
  const mixed = "0f8FAD5b-D9cb-469F-a165-70867728950E";
  const idLower = derivePersonalComposioUserId(SALT_A, lower);
  assert.equal(derivePersonalComposioUserId(SALT_A, upper), idLower);
  assert.equal(derivePersonalComposioUserId(SALT_A, mixed), idLower);
});
