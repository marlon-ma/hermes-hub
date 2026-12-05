import assert from "node:assert/strict";
import test from "node:test";

import {
  parseCompanyBrainSearchPayload,
  parseCompanyBrainToolResult,
} from "./company-brain-chat-results.ts";

test("parses bounded source cards and removes search highlight markup", () => {
  const payload = parseCompanyBrainSearchPayload({
    items: Array.from({ length: 8 }, (_, index) => ({
      approvedAt: "2026-08-20T12:00:00.000Z",
      id: `item-${index}`,
      kind: "policy",
      releaseVersion: 3,
      snippet: `Use <mark>approved</mark> source ${index}`,
      title: `Policy ${index}`,
    })),
  });

  assert.equal(payload.items.length, 5);
  assert.deepEqual(payload.items[0], {
    approvedAt: "2026-08-20T12:00:00.000Z",
    id: "item-0",
    kind: "policy",
    releaseVersion: 3,
    snippet: "Use approved source 0",
    title: "Policy 0",
  });
});

test("understands structured tool-result wrappers and snake_case fields", () => {
  assert.deepEqual(parseCompanyBrainToolResult({
    structuredContent: {
      results: [{
        approved_at: "2026-08-20T12:00:00.000Z",
        id: "refunds",
        kind: "policy",
        release_version: 4,
        snippet: "Use the approved refund flow.",
        title: "Refund policy",
        url: "https://docs.example.com/refunds",
      }],
    },
  }), {
    items: [{
      approvedAt: "2026-08-20T12:00:00.000Z",
      href: "https://docs.example.com/refunds",
      id: "refunds",
      kind: "policy",
      releaseVersion: 4,
      snippet: "Use the approved refund flow.",
      title: "Refund policy",
    }],
  });
});

test("drops invalid dates and unsafe URLs while clamping large display fields", () => {
  const payload = parseCompanyBrainSearchPayload({
    results: [
      {
        approvedAt: "not-a-date",
        id: "bad-date",
        kind: "policy",
        releaseVersion: 1,
        snippet: "ignored",
        title: "Ignored",
      },
      {
        approvedAt: "2026-08-20T12:00:00.000Z",
        id: "safe",
        kind: "policy-kind-that-is-longer-than-the-visible-chip-needs-to-be",
        releaseVersion: 1,
        snippet: `<b>${"detail ".repeat(150)}</b>`,
        title: "T".repeat(200),
        url: "javascript:alert(1)",
      },
    ],
    message: "m".repeat(500),
  });
  assert.equal(payload.items.length, 1);
  assert.equal(payload.items[0]?.href, undefined);
  assert.equal(payload.items[0]?.kind.length, 40);
  assert.equal(payload.items[0]?.snippet.length, 600);
  assert.equal(payload.items[0]?.title.length, 120);
  assert.equal(payload.message?.length, 200);
});

test("drops malformed source records while preserving an empty-result message", () => {
  assert.deepEqual(
    parseCompanyBrainSearchPayload({
      items: [null, { id: "missing-fields" }],
      message: "No approved knowledge matches.",
    }),
    { items: [], message: "No approved knowledge matches." },
  );
  assert.deepEqual(parseCompanyBrainSearchPayload(null), { items: [] });
  assert.equal(parseCompanyBrainToolResult(undefined), null);
});
