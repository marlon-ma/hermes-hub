import assert from "node:assert/strict";
import test from "node:test";

import { humanizeTool, sourcesConsulted } from "./tool-presentation.ts";

test("namespaced browser tools have concise operation labels", () => {
  assert.equal(humanizeTool("mcp_hawala_hub_browser_execute"), "Operating the browser");
  assert.equal(humanizeTool("browser_request_session"), "Requesting a browser session");
});

test("Agent Reach Exa MCP events use a clear human label", () => {
  assert.equal(humanizeTool("mcp__exa__web_search_exa"), "Researching with Agent Reach");
  assert.equal(humanizeTool("mcp__exa__web_fetch_exa"), "Researching with Agent Reach");
});

test("Agent Reach, Exa and native fallback collapse to one provenance chip", () => {
  assert.deepEqual(
    sourcesConsulted([
      { name: "mcp__exa__web_search_exa" },
      { name: "mcp__exa__web_fetch_exa" },
      { name: "web_search" },
      { name: "web_extract" },
    ]),
    ["Web research"],
  );
});

test("native URL fallback has a human label", () => {
  assert.equal(humanizeTool("web_extract"), "Reading the web");
});

test("unrelated runtime tools are not mislabeled as web research", () => {
  assert.deepEqual(sourcesConsulted([{ name: "kanban_create" }]), []);
});
