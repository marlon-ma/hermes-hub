import assert from "node:assert/strict";
import test from "node:test";

import {
  NOTIFICATION_FEED_DEFAULT_LIMIT,
  NOTIFICATION_FEED_MAX_LIMIT,
  NOTIFICATION_FEED_MAX_OFFSET,
  notificationHref,
  parseNotificationFeedQuery,
} from "./notification-feed.ts";

test("unread feed filtering is explicit and preserves kind and paging", () => {
  assert.deepEqual(parseNotificationFeedQuery(new URLSearchParams("read=unread&kind=agent_run_failed&offset=30")), { ok: true, query: { kind: "agent_run_failed", limit: 30, offset: 30, unreadOnly: true } });
  assert.equal(parseNotificationFeedQuery(new URLSearchParams("read=invalid")).ok, false);
});

test("notificationHref keeps stored in-app paths as-is", () => {
  assert.equal(
    notificationHref({ event_kind: "agent_run_failed", hub_link: "/tasks?task=t-1" }),
    "/tasks?task=t-1",
  );
});

test("notificationHref reduces absolute worker links to path + search", () => {
  assert.equal(
    notificationHref({
      event_kind: "task_blocked_needs_input",
      hub_link: "https://hub.example.com/tasks?task=t-9&tab=comments",
    }),
    "/tasks?task=t-9&tab=comments",
  );
});

test("notificationHref falls back by kind when no link was stored", () => {
  assert.equal(notificationHref({ event_kind: "approval_pending", hub_link: null }), "/approvals");
  assert.equal(notificationHref({ event_kind: "agent_run_completed", hub_link: "" }), "/agents");
  assert.equal(notificationHref({ event_kind: "agent_run_failed", hub_link: null }), "/tasks");
  assert.equal(notificationHref({ event_kind: "something_new", hub_link: null }), "/tasks");
});

test("notificationHref survives a malformed https link", () => {
  // "https://" alone throws in `new URL` — the kind fallback must catch it.
  assert.equal(notificationHref({ event_kind: "approval_pending", hub_link: "https://" }), "/approvals");
});

test("parseNotificationFeedQuery defaults reproduce the bell's plain GET", () => {
  const result = parseNotificationFeedQuery(new URLSearchParams());
  assert.ok(result.ok);
  assert.deepEqual(result.query, {
    kind: null,
    limit: NOTIFICATION_FEED_DEFAULT_LIMIT,
    offset: 0,
  });
});

test("parseNotificationFeedQuery accepts explicit paging and a known kind", () => {
  const result = parseNotificationFeedQuery(
    new URLSearchParams("limit=50&offset=30&kind=approval_pending"),
  );
  assert.ok(result.ok);
  assert.deepEqual(result.query, { kind: "approval_pending", limit: 50, offset: 30 });
});

test("parseNotificationFeedQuery accepts the boundary values", () => {
  const result = parseNotificationFeedQuery(
    new URLSearchParams(`limit=${NOTIFICATION_FEED_MAX_LIMIT}&offset=${NOTIFICATION_FEED_MAX_OFFSET}`),
  );
  assert.ok(result.ok);
  assert.deepEqual(result.query, {
    kind: null,
    limit: NOTIFICATION_FEED_MAX_LIMIT,
    offset: NOTIFICATION_FEED_MAX_OFFSET,
  });
});

test("parseNotificationFeedQuery rejects malformed limits instead of guessing", () => {
  for (const bad of ["0", "-1", "101", "abc", "1.5", ""]) {
    const result = parseNotificationFeedQuery(new URLSearchParams(`limit=${bad}`));
    assert.equal(result.ok, false, `limit=${bad} should be rejected`);
  }
});

test("parseNotificationFeedQuery rejects malformed offsets", () => {
  for (const bad of ["-1", "10001", "x", "2.5"]) {
    const result = parseNotificationFeedQuery(new URLSearchParams(`offset=${bad}`));
    assert.equal(result.ok, false, `offset=${bad} should be rejected`);
  }
});

test("parseNotificationFeedQuery rejects unknown kinds", () => {
  const result = parseNotificationFeedQuery(new URLSearchParams("kind=daily_digest"));
  assert.equal(result.ok, false);
});
test("notification links never navigate to a protocol-relative external host", () => {
  assert.equal(notificationHref({ event_kind: "agent_run_completed", hub_link: "//evil.example/path" }), "/agents");
  assert.equal(notificationHref({ event_kind: "agent_run_completed", hub_link: "/\\evil.example/path" }), "/agents");
});
