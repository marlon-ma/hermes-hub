import assert from "node:assert/strict";
import test from "node:test";
import { getPersonalComposioConfig } from "./config-core.ts";

const VALID_SALT = "s".repeat(32);

// Next.js's type augmentation makes NODE_ENV a required ProcessEnv property;
// it is irrelevant to the code under test.
function env(overrides: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  return { NODE_ENV: "test", ...overrides };
}

function validEnv(overrides: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  return {
    NODE_ENV: "test",
    HERMES_COMPOSIO_ENABLED: "true",
    COMPOSIO_PERSONAL_API_KEY: "ck_test_1234567890",
    COMPOSIO_PERSONAL_ID_SALT: VALID_SALT,
    COMPOSIO_PERSONAL_CALLBACK_ORIGIN: "https://hub.example.com",
    ...overrides,
  };
}

test("disabled flag short-circuits without reading or validating other vars", () => {
  // Every other variable is missing or invalid on purpose: disabled must not care.
  assert.deepEqual(
    getPersonalComposioConfig(
      env({
        HERMES_COMPOSIO_ENABLED: "false",
        COMPOSIO_PERSONAL_ID_SALT: "short",
        COMPOSIO_PERSONAL_CALLBACK_ORIGIN: "not a url",
      }),
    ),
    { enabled: false },
  );
  assert.deepEqual(getPersonalComposioConfig(env()), { enabled: false });
  // Only the exact string "true" enables.
  assert.deepEqual(
    getPersonalComposioConfig(env({ HERMES_COMPOSIO_ENABLED: "TRUE" })),
    { enabled: false },
  );
  assert.deepEqual(
    getPersonalComposioConfig(env({ HERMES_COMPOSIO_ENABLED: "1" })),
    { enabled: false },
  );
});

test("enabled with complete configuration returns the full config", () => {
  const config = getPersonalComposioConfig(validEnv());
  assert.deepEqual(config, {
    enabled: true,
    apiKey: "ck_test_1234567890",
    idSalt: VALID_SALT,
    callbackOrigin: "https://hub.example.com",
    baseUrl: "https://backend.composio.dev",
  });
});

test("COMPOSIO_BASE_URL overrides the default base URL", () => {
  const config = getPersonalComposioConfig(
    validEnv({ COMPOSIO_BASE_URL: "https://backend.composio.example" }),
  );
  assert.equal(config.enabled, true);
  assert.equal(
    config.enabled && config.baseUrl,
    "https://backend.composio.example",
  );
});

test("enabled without an API key fails closed", () => {
  assert.throws(
    () => getPersonalComposioConfig(validEnv({ COMPOSIO_PERSONAL_API_KEY: undefined })),
    /COMPOSIO_PERSONAL_API_KEY/,
  );
  assert.throws(
    () => getPersonalComposioConfig(validEnv({ COMPOSIO_PERSONAL_API_KEY: "" })),
    /COMPOSIO_PERSONAL_API_KEY/,
  );
  assert.throws(
    () => getPersonalComposioConfig(validEnv({ COMPOSIO_PERSONAL_API_KEY: "   " })),
    /COMPOSIO_PERSONAL_API_KEY/,
  );
});

test("enabled without a salt fails closed", () => {
  assert.throws(
    () => getPersonalComposioConfig(validEnv({ COMPOSIO_PERSONAL_ID_SALT: undefined })),
    /COMPOSIO_PERSONAL_ID_SALT/,
  );
  assert.throws(
    () => getPersonalComposioConfig(validEnv({ COMPOSIO_PERSONAL_ID_SALT: "" })),
    /COMPOSIO_PERSONAL_ID_SALT/,
  );
});

test("salt length boundary: 31 chars fails, 32 chars passes", () => {
  assert.throws(
    () =>
      getPersonalComposioConfig(
        validEnv({ COMPOSIO_PERSONAL_ID_SALT: "s".repeat(31) }),
      ),
    /at least 32/,
  );
  const config = getPersonalComposioConfig(
    validEnv({ COMPOSIO_PERSONAL_ID_SALT: "s".repeat(32) }),
  );
  assert.equal(config.enabled, true);
});

test("enabled without a callback origin fails closed", () => {
  assert.throws(
    () =>
      getPersonalComposioConfig(
        validEnv({ COMPOSIO_PERSONAL_CALLBACK_ORIGIN: undefined }),
      ),
    /COMPOSIO_PERSONAL_CALLBACK_ORIGIN/,
  );
  assert.throws(
    () => getPersonalComposioConfig(validEnv({ COMPOSIO_PERSONAL_CALLBACK_ORIGIN: "" })),
    /COMPOSIO_PERSONAL_CALLBACK_ORIGIN/,
  );
});

test("callback origin must be https:// or http://localhost, and a bare origin", () => {
  const bad = [
    "not a url",
    "example.com",
    "ftp://example.com",
    "http://example.com", // http only allowed for localhost
    "https://hub.example.com/path", // not a bare origin
    "https://hub.example.com?q=1",
    "https://user:pass@hub.example.com",
  ];
  for (const origin of bad) {
    assert.throws(
      () =>
        getPersonalComposioConfig(
          validEnv({ COMPOSIO_PERSONAL_CALLBACK_ORIGIN: origin }),
        ),
      /COMPOSIO_PERSONAL_CALLBACK_ORIGIN/,
      `expected rejection for ${JSON.stringify(origin)}`,
    );
  }

  const good = [
    ["https://hub.example.com", "https://hub.example.com"],
    ["https://hub.example.com/", "https://hub.example.com"],
    ["https://hub.example.com:8443", "https://hub.example.com:8443"],
    ["http://localhost:3000", "http://localhost:3000"],
    ["http://localhost", "http://localhost"],
    ["http://127.0.0.1:3000", "http://127.0.0.1:3000"],
  ] as const;
  for (const [origin, expected] of good) {
    const config = getPersonalComposioConfig(
      validEnv({ COMPOSIO_PERSONAL_CALLBACK_ORIGIN: origin }),
    );
    assert.equal(config.enabled, true);
    assert.equal(
      config.enabled && config.callbackOrigin,
      expected,
      `expected acceptance for ${JSON.stringify(origin)}`,
    );
  }
});

test("NEXT_PUBLIC_* credentials are never read", () => {
  // A NEXT_PUBLIC_ key must never substitute for the server-only variable...
  assert.throws(
    () =>
      getPersonalComposioConfig(
        validEnv({
          COMPOSIO_PERSONAL_API_KEY: undefined,
          NEXT_PUBLIC_COMPOSIO_PERSONAL_API_KEY: "leaked-into-browser-bundle",
        }),
      ),
    /COMPOSIO_PERSONAL_API_KEY/,
  );
  // ...and its presence never influences the parsed result.
  const config = getPersonalComposioConfig(
    validEnv({ NEXT_PUBLIC_COMPOSIO_PERSONAL_API_KEY: "leaked-into-browser-bundle" }),
  );
  assert.deepEqual(config, {
    enabled: true,
    apiKey: "ck_test_1234567890",
    idSalt: VALID_SALT,
    callbackOrigin: "https://hub.example.com",
    baseUrl: "https://backend.composio.dev",
  });
});
