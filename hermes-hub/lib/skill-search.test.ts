import assert from "node:assert/strict";
import test from "node:test";
import { skillMatchesQuery } from "./skill-search.ts";
test("skills search ignores case in names and categories as well as descriptions", () => {
  const skill = { name:"GitHub Review", description:null, category:"Developer Tools" };
  assert.equal(skillMatchesQuery(skill," github "), true);
  assert.equal(skillMatchesQuery(skill,"developer"), true);
  assert.equal(skillMatchesQuery(skill,"calendar"), false);
  assert.equal(skillMatchesQuery(skill,"   "), true);
});
