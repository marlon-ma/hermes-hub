import assert from "node:assert/strict";
import { test } from "node:test";

import type { CustomerSupportCase } from "./intercom/customer-support.ts";
import { clusterCases, clusterStats } from "./support-clusters.ts";

function supportCase(
  id: string,
  subject: string,
  overrides: Partial<CustomerSupportCase> = {},
): CustomerSupportCase {
  return {
    channel: "Intercom",
    customer: `Customer ${id}`,
    id,
    open: true,
    preview: "Needs help",
    priority: "Normal",
    read: true,
    state: "open",
    subject,
    updatedAt: "2026-08-10T12:00:00.000Z",
    waitingSince: null,
    ...overrides,
  };
}

test("clusters cases by Intercom tag before message text", () => {
  const clusters = clusterCases([
    supportCase("1", "Card payment declined", { tags: ["identity-verification"] }),
  ]);

  assert.equal(clusters.length, 1);
  assert.equal(clusters[0]?.id, "kyc");
  assert.equal(clusters[0]?.cases[0]?.id, "1");
});

test("falls back to subject and preview classification", () => {
  const clusters = clusterCases([
    supportCase("1", "Withdrawal delayed"),
    supportCase("2", "Question", { preview: "My card recharge is missing" }),
  ]);

  assert.deepEqual(clusters.map((cluster) => cluster.id), ["cards", "transfers"]);
});

test("keeps unclear cases in the unclassified cluster", () => {
  const clusters = clusterCases([supportCase("1", "Hello", { preview: "Please help" })]);

  assert.equal(clusters[0]?.id, "other");
  assert.equal(clusters[0]?.cases.length, 1);
});

test("computes open, unread, and waiting totals", () => {
  const [cluster] = clusterCases([
    supportCase("1", "KYC review", { read: false, waitingSince: "2026-08-10T11:00:00.000Z" }),
    supportCase("2", "Document rejected", { open: false, read: false, state: "closed", waitingSince: "2026-08-10T11:00:00.000Z" }),
  ]);

  assert.ok(cluster);
  assert.deepEqual(clusterStats(cluster), { open: 1, total: 2, unread: 2, waiting: 1 });
});
