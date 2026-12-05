async function save(url: string, method: string, body: Record<string, unknown>): Promise<void> {
  const response = await fetch(url, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  if (!response.ok) {
    const payload = await response.json().catch(() => null) as { error?: string } | null;
    throw new Error(payload?.error ?? "The change could not be saved. Please retry.");
  }
}

export async function markNotificationsRead(): Promise<string> {
  await save("/api/notifications", "POST", { action: "mark_all_read" });
  return new Date().toISOString();
}

export async function saveNotificationRule(body: Record<string, unknown>): Promise<void> {
  await save("/api/notifications/rules", "PUT", { ...body, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone ?? null });
}
