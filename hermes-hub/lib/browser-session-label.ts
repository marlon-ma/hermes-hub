export const BROWSER_SESSION_LABEL_LIMIT = 160;

export function browserSessionLabelError(value: string): string | null {
  if (!value.trim()) return "Enter a session label.";
  if (value.trim().length > BROWSER_SESSION_LABEL_LIMIT) return "Session label must be 160 characters or fewer.";
  return null;
}
