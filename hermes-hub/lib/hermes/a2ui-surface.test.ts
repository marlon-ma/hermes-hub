import assert from "node:assert/strict";
import test from "node:test";

import { validateA2UiSurface } from "./a2ui-surface.ts";
import type { A2UiPart } from "./chat-ui-parts.ts";

const catalogId = "https://a2ui.org/specification/v0_9/catalogs/basic/catalog.json";
const valid: A2UiPart = {
  id: "assistant-1:weather",
  kind: "a2ui",
  messages: [
    { version: "v0.9", createSurface: { surfaceId: "weather", catalogId } },
    {
      version: "v0.9",
      updateComponents: {
        surfaceId: "weather",
        components: [
          { id: "root", component: "Column", children: ["title", "refresh"] },
          { id: "title", component: "Text", text: "Weather" },
          { id: "refresh", component: "Button", child: "title", action: { event: { name: "refresh_weather" } } },
        ],
      },
    },
  ],
  phase: "ready",
  presentation: "inline",
  surfaceId: "weather",
  version: 1,
};

test("validates official v0.9 and v0.9.1 basic-catalog messages", () => {
  const result = validateA2UiSurface(valid);
  assert.equal(result.ok, true);
  assert.equal(result.ok && result.messages.length, 2);
  assert.equal(validateA2UiSurface({
    ...valid,
    messages: valid.messages.map((message) => ({ ...(message as object), version: "v0.9.1" })),
  }).ok, true);
});

test("rejects unsupported versions, catalogs, components, and cross-surface mutations", () => {
  const variants = [
    [{ version: "v1", createSurface: { surfaceId: "weather", catalogId } }],
    [{ version: "v0.9", createSurface: { surfaceId: "weather", catalogId: "https://evil.test/catalog" } }],
    [valid.messages[0], { version: "v0.9", updateComponents: { surfaceId: "other", components: [] } }],
    [valid.messages[0], { version: "v0.9", updateComponents: { surfaceId: "weather", components: [{ id: "x", component: "Script" }] } }],
  ];
  for (const messages of variants) assert.equal(validateA2UiSurface({ ...valid, messages }).ok, false);
});

test("requires a createSurface and bounded, safe action names", () => {
  assert.equal(validateA2UiSurface({ ...valid, messages: valid.messages.slice(1) }).ok, false);
  const unsafe = structuredClone(valid.messages);
  const update = unsafe[1] as { updateComponents: { components: Array<Record<string, unknown>> } };
  update.updateComponents.components[2].action = { event: { name: "delete everything!" } };
  assert.equal(validateA2UiSurface({ ...valid, messages: unsafe }).ok, false);

  const many = structuredClone(valid.messages);
  const manyUpdate = many[1] as { updateComponents: { components: Array<Record<string, unknown>> } };
  manyUpdate.updateComponents.components = Array.from({ length: 501 }, (_, index) => ({
    component: "Text",
    id: `text-${index}`,
    text: "bounded",
  }));
  assert.equal(validateA2UiSurface({ ...valid, messages: many }).ok, false);
});
