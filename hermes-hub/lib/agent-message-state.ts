export function agentMessageState(status: "queued" | "running" | "succeeded" | "failed") {
  if (status === "succeeded") return { pending: false, label: "Completed without a text reply." };
  if (status === "failed") return { pending: false, label: "Not delivered." };
  return { pending: true, label: status === "running" ? "Waiting for the reply…" : "Queued for delivery…" };
}
