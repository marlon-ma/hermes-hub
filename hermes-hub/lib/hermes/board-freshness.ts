/** Connection health and data freshness are separate promises. */
export function boardFreshness(
  syncedAt: string | null | undefined,
  connection: "live" | "connecting" | "off",
  now: number,
): "live" | "delayed" | "connecting" | "disconnected" {
  const timestamp = Date.parse(syncedAt ?? "");
  if (!Number.isFinite(timestamp)) return connection === "off" ? "disconnected" : "connecting";
  const age = now - timestamp;
  if (age > 90_000 || age < -30_000) return "delayed";
  return connection === "off" ? "disconnected" : connection;
}
