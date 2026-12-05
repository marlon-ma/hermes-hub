import assert from "node:assert/strict";
import test, { beforeEach } from "node:test";
import { DEFAULT_MAX_AUDIT_BYTES, redactForAudit } from "./redaction.ts";
import {
  bytesBandOf,
  getComposioMetricsSnapshot,
  latencyBandOf,
  recordComposioMetric,
  resetComposioMetrics,
} from "./metrics.ts";

// ---------------------------------------------------------------------------
// Fixtures — realistic provider shapes. None of these secrets are real.
// ---------------------------------------------------------------------------

const GHP_TOKEN = "ghp_abcdEFGH0123456789ijklMNOP01234567";
const GHO_TOKEN = "gho_ZYXwvut0123456789srqponml98765432";
const XOXB_TOKEN = "xox" + "b-1234567890123-4567890123456-AbCdEfGhIjKlMnOpQrStUvWx";
const YA29_TOKEN = "ya29.a0AfH6SMBx7GhIjK-LmNoPqRsTuVwXyZ0123456789abcdefg";
const SK_TOKEN = "sk-proj-AbCd0123456789EfGh0123456789IjKl";
const AKIA_TOKEN = "AKIAIOSFODNN7EXAMPLE";
const JWT_TOKEN =
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJVadQssw5c";
const LONG_HEX = "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef";

const LONG_EMAIL_BODY =
  "Dear colleague, here is the quarterly financial summary you asked for. ".repeat(
    12,
  );
const LONG_BASE64_ATTACHMENT = "QmFzZTY0QXR0YWNobWVudERhdGE".repeat(40);

function gmailMessage() {
  return {
    id: "18c2f0a9b3d4e5f6",
    threadId: "18c2f0a9b3d4aaaa",
    labelIds: ["INBOX", "IMPORTANT"],
    snippet: "Dear colleague, here is the quarterly",
    payload: {
      mimeType: "multipart/mixed",
      body: { size: 0 },
      parts: [
        {
          mimeType: "text/plain",
          body: { size: LONG_EMAIL_BODY.length, data: LONG_BASE64_ATTACHMENT },
        },
        {
          mimeType: "application/pdf",
          filename: "q3-summary.pdf",
          body: { attachmentId: "att-1", size: 48213, data: LONG_BASE64_ATTACHMENT },
        },
      ],
    },
    sizeEstimate: 51234,
  };
}

function githubIssue() {
  return {
    number: 1337,
    state: "open",
    title: "CI fails after rotating deploy credentials",
    user: { login: "octocat", site_admin: false },
    body: `Repro: run \`export GITHUB_TOKEN=${GHP_TOKEN}\` then re-trigger the job.`,
    comments: 3,
  };
}

function slackEvent() {
  return {
    token: "verification-token-value",
    team_id: "T024BE7LD",
    event: {
      type: "message",
      channel: "C2147483705",
      text: `deploy finished, bot used ${XOXB_TOKEN} to post`,
      ts: "1355517523.000005",
    },
  };
}

function headersShape() {
  return {
    status: 200,
    response: {
      headers: {
        Authorization: "Bearer some-short-opaque-value",
        Cookie: "session=abc123; theme=dark",
        "Set-Cookie": "sid=xyz789; HttpOnly",
        "X-Api-Key": "shortkey",
        "content-type": "application/json",
      },
    },
  };
}

// ---------------------------------------------------------------------------
// redactForAudit
// ---------------------------------------------------------------------------

test("gmail: body/attachment data collapses to byte markers, structure and metadata survive", () => {
  const result = redactForAudit(gmailMessage()) as Record<string, unknown>;
  const serialized = JSON.stringify(result);

  assert.ok(!serialized.includes(LONG_BASE64_ATTACHMENT.slice(0, 40)));
  assert.equal(result.id, "18c2f0a9b3d4e5f6");
  assert.equal(result.sizeEstimate, 51234);
  assert.deepEqual(result.labelIds, ["INBOX", "IMPORTANT"]);

  const payload = result.payload as {
    parts: Array<{ mimeType: string; filename?: string; body: { size: number; data?: string } }>;
  };
  assert.equal(payload.parts.length, 2);
  assert.match(payload.parts[0].body.data as string, /^\[redacted:\d+ bytes\]$/);
  assert.match(payload.parts[1].body.data as string, /^\[redacted:\d+ bytes\]$/);
  // Sizes/mime/filenames are metadata and stay readable.
  assert.equal(payload.parts[1].filename, "q3-summary.pdf");
  assert.equal(payload.parts[1].body.size, 48213);
});

test("github: a token pasted inside an issue body is scrubbed in place", () => {
  const result = redactForAudit(githubIssue()) as Record<string, unknown>;
  const serialized = JSON.stringify(result);

  assert.ok(!serialized.includes(GHP_TOKEN));
  assert.equal(result.title, "CI fails after rotating deploy credentials");
  assert.equal((result.user as { login: string }).login, "octocat");
  // The body was short, so structure-in-string survives around the token.
  assert.match(result.body as string, /\[redacted:token\]/);
  assert.match(result.body as string, /^Repro: run/);
});

test("github: a long body collapses entirely to a byte marker", () => {
  const issue = githubIssue();
  issue.body = `${LONG_EMAIL_BODY} secret is ${GHP_TOKEN}`;
  const result = redactForAudit(issue) as Record<string, unknown>;
  assert.match(result.body as string, /^\[redacted:\d+ bytes\]$/);
  assert.ok(!JSON.stringify(result).includes(GHP_TOKEN));
});

test("slack: token field is dropped and xoxb token in message text is scrubbed", () => {
  const result = redactForAudit(slackEvent()) as Record<string, unknown>;
  const serialized = JSON.stringify(result);

  assert.equal(result.token, "[redacted]");
  assert.ok(!serialized.includes(XOXB_TOKEN));
  assert.ok(!serialized.includes("verification-token-value"));
  const event = result.event as Record<string, unknown>;
  assert.equal(event.type, "message");
  assert.equal(event.channel, "C2147483705");
  assert.match(event.text as string, /\[redacted:token\]/);
});

test("headers: authorization/cookie/set-cookie/api-key values vanish, benign headers stay", () => {
  const result = redactForAudit(headersShape()) as {
    status: number;
    response: { headers: Record<string, unknown> };
  };
  const headers = result.response.headers;
  assert.equal(headers.Authorization, "[redacted]");
  assert.equal(headers.Cookie, "[redacted]");
  assert.equal(headers["Set-Cookie"], "[redacted]");
  assert.equal(headers["X-Api-Key"], "[redacted]");
  assert.equal(headers["content-type"], "application/json");
  assert.equal(result.status, 200);
});

test("sensitive key names are matched case- and separator-insensitively at any depth", () => {
  const result = redactForAudit({
    nested: [{ deeper: { apiKey: "k", API_KEY: "k", refreshToken: "r", clientSecret: "s", PASSWORD: "p" } }],
  }) as { nested: Array<{ deeper: Record<string, unknown> }> };
  const deeper = result.nested[0].deeper;
  for (const key of Object.keys(deeper)) {
    assert.equal(deeper[key], "[redacted]", key);
  }
});

test("every credential shape is scrubbed from strings in deep arrays", () => {
  const value = {
    log: [
      [
        `gh ${GHO_TOKEN}`,
        `google ${YA29_TOKEN}`,
        `openai ${SK_TOKEN}`,
        `aws ${AKIA_TOKEN}`,
        `jwt ${JWT_TOKEN}`,
        `hex ${LONG_HEX}`,
      ],
    ],
  };
  const serialized = JSON.stringify(redactForAudit(value));
  for (const secret of [GHO_TOKEN, YA29_TOKEN, SK_TOKEN, AKIA_TOKEN, JWT_TOKEN, LONG_HEX]) {
    assert.ok(!serialized.includes(secret), secret);
  }
  assert.match(serialized, /\[redacted:token\]/);
});

test("short scalar metadata passes through untouched", () => {
  const value = {
    count: 7,
    ok: true,
    nothing: null,
    label: "quarterly report",
    ratio: 0.5,
  };
  assert.deepEqual(redactForAudit(value), value);
});

test("redaction is idempotent: redacting twice equals redacting once", () => {
  const fixtures = [gmailMessage(), githubIssue(), slackEvent(), headersShape()];
  for (const fixture of fixtures) {
    const once = redactForAudit(fixture);
    const twice = redactForAudit(once);
    assert.deepEqual(twice, once);
  }
});

test("cycles do not recurse forever", () => {
  const value: Record<string, unknown> = { name: "loop" };
  value.self = value;
  const result = redactForAudit(value) as Record<string, unknown>;
  assert.equal(result.name, "loop");
  assert.equal(result.self, "[redacted:cycle]");
});

test("hard output ceiling: oversized results collapse to a size marker", () => {
  const big: Record<string, string> = {};
  for (let i = 0; i < 200; i += 1) {
    // Spaces keep these strings clear of the long-base64 pattern; each is
    // short enough to dodge the content rule — only the TOTAL is oversized.
    big[`field_${i}`] = "plain words with spaces ".repeat(8);
  }
  const result = redactForAudit(big);
  assert.equal(typeof result, "string");
  assert.match(result as string, /^\[redacted:\d+ bytes\]$/);
  assert.ok((result as string).length < 64);
  // A custom ceiling is honored too.
  const small = redactForAudit({ a: "x".repeat(50) }, { maxBytes: 16 });
  assert.match(small as string, /^\[redacted:\d+ bytes\]$/);
  // And the default ceiling is what the contract says it is.
  assert.equal(DEFAULT_MAX_AUDIT_BYTES, 16 * 1024);
});

// ---------------------------------------------------------------------------
// metrics — privacy-preserving counters (small section per plan Task 14).
// ---------------------------------------------------------------------------

beforeEach(() => {
  resetComposioMetrics();
});

test("metrics: counts aggregate by kind, toolkit/outcome, risk class, and bands", () => {
  recordComposioMetric({
    kind: "execute",
    toolkit: "github",
    riskClass: "read",
    outcome: "ok",
    latencyMs: 420,
    bytesBand: 900,
  });
  recordComposioMetric({
    kind: "execute",
    toolkit: "github",
    riskClass: "approval",
    outcome: "refused",
    latencyMs: 2600,
    bytesBand: 20_000,
  });
  recordComposioMetric({ kind: "trigger_event", toolkit: "gmail", outcome: "ok" });

  const snapshot = getComposioMetricsSnapshot();
  assert.equal(snapshot.total, 3);
  assert.deepEqual(snapshot.byKind, { execute: 2, trigger_event: 1 });
  assert.deepEqual(snapshot.toolkits, [
    { toolkit: "github", total: 2, outcomes: { ok: 1, refused: 1 } },
    { toolkit: "gmail", total: 1, outcomes: { ok: 1 } },
  ]);
  assert.deepEqual(snapshot.riskClasses, { read: 1, approval: 1 });
  assert.equal(snapshot.latencyBands["<500ms"], 1);
  assert.equal(snapshot.latencyBands["<5s"], 1);
  assert.equal(snapshot.bytesBands["<1k"], 1);
  assert.equal(snapshot.bytesBands["<64k"], 1);
});

test("metrics: latency and bytes band edges", () => {
  assert.equal(latencyBandOf(499), "<500ms");
  assert.equal(latencyBandOf(500), "<2s");
  assert.equal(latencyBandOf(1999), "<2s");
  assert.equal(latencyBandOf(2000), "<5s");
  assert.equal(latencyBandOf(4999), "<5s");
  assert.equal(latencyBandOf(5000), ">=5s");
  assert.equal(bytesBandOf(1023), "<1k");
  assert.equal(bytesBandOf(1024), "<16k");
  assert.equal(bytesBandOf(16_383), "<16k");
  assert.equal(bytesBandOf(16_384), "<64k");
  assert.equal(bytesBandOf(65_535), "<64k");
  assert.equal(bytesBandOf(65_536), ">=64k");
});

test("metrics: email-shaped dimension values throw", () => {
  assert.throws(
    () =>
      recordComposioMetric({
        kind: "execute",
        toolkit: "admin@example.test",
        outcome: "ok",
      }),
    /email/,
  );
  assert.throws(
    () =>
      recordComposioMetric({
        kind: "execute",
        toolkit: "github",
        outcome: "sent to a@b.example",
      }),
    /email/,
  );
  assert.equal(getComposioMetricsSnapshot().total, 0);
});

test("metrics: uuid-shaped dimension values throw (auth/runtime ids stay out)", () => {
  for (const dim of [
    { toolkit: "0f8fad5b-d9cb-469f-a165-70867728950e", outcome: "ok" },
    { toolkit: "github", outcome: "user 0F8FAD5B-D9CB-469F-A165-70867728950E failed" },
    { toolkit: "github", outcome: "ok", riskClass: "0f8fad5b-d9cb-469f-a165-70867728950e" },
  ]) {
    assert.throws(
      () => recordComposioMetric({ kind: "execute", ...dim }),
      /UUID/,
    );
  }
  assert.equal(getComposioMetricsSnapshot().total, 0);
});

test("metrics: over-long free-text labels and unknown kinds throw", () => {
  assert.throws(
    () =>
      recordComposioMetric({
        kind: "execute",
        toolkit: "x".repeat(65),
        outcome: "ok",
      }),
    /64 characters/,
  );
  assert.throws(
    () =>
      recordComposioMetric({
        // @ts-expect-error deliberately invalid kind
        kind: "surveillance",
        toolkit: "github",
        outcome: "ok",
      }),
    /unknown kind/,
  );
});
