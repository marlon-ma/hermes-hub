import assert from "node:assert/strict";
import test from "node:test";

import {
  attachmentExtension, attachmentIsActiveContent, attachmentKind, parseDelimited,
} from "./attachment-kind.ts";

test("attachmentKind: extension decides viewer, mime and badge", () => {
  assert.equal(attachmentKind("report.md").viewer, "markdown");
  assert.equal(attachmentKind("REPORT.MD").viewer, "markdown");
  assert.equal(attachmentKind("data.csv").viewer, "table");
  assert.equal(attachmentKind("data.csv").label, "CSV");
  assert.equal(attachmentKind("out.json").viewer, "json");
  assert.equal(attachmentKind("script.py").language, "python");
  assert.equal(attachmentKind("chart.png").mime, "image/png");
  assert.equal(attachmentKind("chart.png").textual, false);
  assert.equal(attachmentKind("deck.pdf").viewer, "pdf");
  assert.equal(attachmentKind("sheet.xlsx").viewer, "office");
  assert.equal(attachmentKind("deck.pptx").viewer, "office");
  assert.equal(attachmentKind("deck.pptx").textual, false);
});

test("attachmentKind: unknown or missing extensions download, never render", () => {
  assert.equal(attachmentKind("Makefile").viewer, "download");
  assert.equal(attachmentKind("archive.bin").viewer, "download");
  assert.equal(attachmentKind("archive.bin").mime, "application/octet-stream");
  assert.equal(attachmentKind("dotfile.").viewer, "download");
});

test("attachmentExtension: last dot wins, leading dot is not an extension", () => {
  assert.equal(attachmentExtension("a.b.tar.gz"), "gz");
  assert.equal(attachmentExtension(".env"), "");
  assert.equal(attachmentExtension("noext"), "");
});

test("attachmentIsActiveContent: html and svg are the only browser-executable kinds", () => {
  assert.equal(attachmentIsActiveContent(attachmentKind("page.html")), true);
  assert.equal(attachmentIsActiveContent(attachmentKind("logo.svg")), true);
  assert.equal(attachmentIsActiveContent(attachmentKind("photo.png")), false);
  assert.equal(attachmentIsActiveContent(attachmentKind("notes.md")), false);
});

test("parseDelimited: quotes, doubled quotes, CRLF, trailing newline", () => {
  const rows = parseDelimited('a,b,c\r\n1,"x, y","say ""hi"""\r\n', ",");
  assert.deepEqual(rows, [["a", "b", "c"], ["1", "x, y", 'say "hi"']]);
});

test("parseDelimited: tab-separated and embedded newlines inside quotes", () => {
  const rows = parseDelimited('h1\th2\n"line 1\nline 2"\tv\n', "\t");
  assert.deepEqual(rows, [["h1", "h2"], ["line 1\nline 2", "v"]]);
});

test("parseDelimited: empty input yields no rows", () => {
  assert.deepEqual(parseDelimited("", ","), []);
  assert.deepEqual(parseDelimited("\n", ","), []);
});
