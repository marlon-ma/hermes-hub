import assert from "node:assert/strict";
import test from "node:test";
import {
  convertCronToUtc,
  cronEquals,
  humanizeCron,
  parseCron,
} from "./cron-phrase.ts";

test("interval forms humanize without inventing time-of-day", () => {
  assert.equal(humanizeCron("*/15 * * * *"), "Every 15 minutes");
  assert.equal(humanizeCron("*/5 * * * *"), "Every 5 minutes");
});

test("parseCron extracts fields and rejects garbage", () => {
  assert.deepEqual(parseCron("0 9 * * *"), {
    minute: "0",
    hour: "9",
    dayOfMonth: "*",
    month: "*",
    dayOfWeek: "*",
  });
  assert.equal(parseCron("not a cron"), null);
  assert.equal(parseCron(""), null);
});

test("cronEquals treats equivalent spacing as equal", () => {
  assert.equal(cronEquals("0 9 * * *", "0  9 * * *"), true);
  assert.equal(cronEquals("0 9 * * *", "0 10 * * *"), false);
});

test("convertCronToUtc is identity in UTC and shifts for a fixed offset", () => {
  const at = new Date("2026-08-07T12:00:00Z");
  assert.equal(convertCronToUtc("0 9 * * *", "UTC", at), "0 9 * * *");
  const shifted = convertCronToUtc("0 9 * * *", "Asia/Karachi", at);
  assert.equal(shifted, "0 4 * * *");
});
