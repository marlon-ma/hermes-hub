import assert from "node:assert/strict";
import test from "node:test";
import { agentTemplates, findAgentTemplate, templateCapabilities } from "./agent-templates.ts";

test("agent templates have stable, unique, slg-able ids", () => {
  const ids = agentTemplates.map((template) => template.id);
  assert.equal(new Set(ids).size, ids.length);
  for (const template of agentTemplates) {
    assert.match(template.id, /^[a-z0-9-]{1,40}$/);
    assert.ok(template.name.length > 0, "template name is non-empty");
    assert.ok(
      template.brief.length >= 60,
      "template brief is a real role prompt, not a placeholder",
    );
  }
});

test("findAgentTemplate resolves known ids and fails closed", () => {
  assert.equal(findAgentTemplate(agentTemplates[0].id)?.id, agentTemplates[0].id);
  assert.equal(findAgentTemplate("does-not-exist"), null);
  assert.equal(findAgentTemplate(null), null);
  assert.equal(findAgentTemplate(""), null);
});

test("templateCapabilities splits the Tools and Boundaries segments", () => {
  const result = templateCapabilities(
    "A Researcher. Tools: web search + page reading. Boundaries: cites every claim; never posts without approval.",
  );
  assert.equal(result.can, "web search + page reading");
  assert.equal(result.wont, "cites every claim; never posts without approval");
});

test("templateCapabilities falls back to the first sentence for free text", () => {
  const result = templateCapabilities("Does one thing well. Then does another.");
  assert.equal(result.can, "Does one thing well");
  assert.equal(result.wont, null);
});

test("every shipped template exposes both a Can and a Won't line", () => {
  for (const template of agentTemplates) {
    const result = templateCapabilities(template.brief);
    assert.ok(result.can, `${template.id} has no Tools segment`);
    assert.ok(result.wont, `${template.id} has no Boundaries segment`);
  }
});
