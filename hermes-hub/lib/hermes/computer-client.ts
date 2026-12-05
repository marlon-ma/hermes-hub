async function submit(url: string, method: "POST" | "DELETE", fallback: string): Promise<{ preview?: boolean }> {
  let response: Response;
  try {
    response = await fetch(url, { method });
  } catch {
    throw new Error(fallback);
  }
  const payload: unknown = await response.json().catch(() => null);
  const data = payload && typeof payload === "object" ? payload as Record<string, unknown> : null;
  if (!response.ok || data?.ok !== true) {
    throw new Error(typeof data?.error === "string" ? data.error : fallback);
  }
  return { preview: data.preview === true };
}

export async function requestCompanionNotification(): Promise<"preview" | "recorded"> {
  const result = await submit("/api/computers/interest", "POST", "Your interest could not be recorded. Please retry.");
  return result.preview ? "preview" : "recorded";
}

export async function disconnectComputer(deviceId: string): Promise<void> {
  await submit(`/api/computers/${encodeURIComponent(deviceId)}`, "DELETE", "Computer could not be disconnected. Please retry.");
}
