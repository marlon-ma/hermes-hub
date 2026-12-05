import "server-only";
import { APPROVAL_REFERENCE } from "./approvals";

/** Callers supply a runtime already authorized by the chat route or an owned
 * approval row. The worker reads the proposal and decision from trusted storage. */
export async function syncWorkerApproval(runtimeId: string, proposalRef: string): Promise<boolean> {
  const token = process.env.HERMES_HUB_BRIDGE_TOKEN;
  if (!token || !APPROVAL_REFERENCE.test(runtimeId) || !APPROVAL_REFERENCE.test(proposalRef)) return false;
  try {
    const base = (process.env.HERMES_WORKER_BRIDGE_URL ?? "http://127.0.0.1:8788").replace(/\/+$/, "");
    const response = await fetch(`${base}/v1/approvals/sync`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ runtime_id: runtimeId, proposal_ref: proposalRef }),
      cache: "no-store",
      signal: AbortSignal.timeout(3_000),
    });
    if (!response.ok) return false;
    const payload = await response.json();
    return payload?.synced === true && payload.runtimeId === runtimeId && payload.proposalRef === proposalRef
      && typeof payload.approvalId === "string" && APPROVAL_REFERENCE.test(payload.approvalId);
  } catch {
    return false;
  }
}
