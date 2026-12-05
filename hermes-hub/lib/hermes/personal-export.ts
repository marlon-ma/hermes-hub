import "server-only";
import { createHmac, timingSafeEqual } from "node:crypto";
import path from "node:path";

// Server half of Takeout. The worker (runtime-worker/personal_export.py) drops
// `<export id>.tar.gz.enc` under HERMES_EXPORT_DIR on the deploy host; the Hub
// serves it through a signed, expiring URL. The signature binds {export id,
// expiry} so a leaked link dies with the archive instead of outliving it.

const TOKEN_VERSION = "v1";

function signingSecret(): string {
  const configured = process.env.HERMES_EXPORT_SIGNING_SECRET?.trim();
  if (configured) return configured;
  // Deriving from the Supabase secret key keeps zero-config deploys safe:
  // the value is server-only, already required, and never sent anywhere.
  const fallback = process.env.SUPABASE_SECRET_KEY?.trim();
  if (!fallback) throw new Error("Export signing is not configured.");
  return createHmac("sha256", "hermes-personal-export").update(fallback).digest("hex");
}

function signature(exportId: string, expiresAtEpoch: number): string {
  return createHmac("sha256", signingSecret())
    .update(`${TOKEN_VERSION}:${exportId}:${expiresAtEpoch}`)
    .digest("base64url");
}

export function exportDownloadToken(exportId: string, expiresAtIso: string): string {
  const expiresAtEpoch = Math.floor(new Date(expiresAtIso).getTime() / 1000);
  return `${TOKEN_VERSION}.${exportId}.${expiresAtEpoch}.${signature(exportId, expiresAtEpoch)}`;
}

export function verifyExportDownloadToken(
  token: string,
): { exportId: string; expiresAtEpoch: number } | null {
  const parts = token.split(".");
  if (parts.length !== 4 || parts[0] !== TOKEN_VERSION) return null;
  const [, exportId, expiryRaw, provided] = parts;
  if (!/^[0-9a-f-]{36}$/i.test(exportId) || !/^\d{1,12}$/.test(expiryRaw)) return null;
  const expiresAtEpoch = Number(expiryRaw);
  if (expiresAtEpoch * 1000 < Date.now()) return null;
  const expected = signature(exportId, expiresAtEpoch);
  const expectedBuffer = Buffer.from(expected);
  const providedBuffer = Buffer.from(provided);
  if (expectedBuffer.length !== providedBuffer.length) return null;
  if (!timingSafeEqual(expectedBuffer, providedBuffer)) return null;
  return { exportId, expiresAtEpoch };
}

export function exportArchivePath(exportId: string): string {
  const directory = process.env.HERMES_EXPORT_DIR?.trim() || "/home/hermes/hub-exports";
  // exportId is validated as a UUID by every caller; resolve defensively anyway.
  const resolved = path.resolve(/*turbopackIgnore: true*/ directory, `${exportId}.tar.gz.enc`);
  if (!resolved.startsWith(path.resolve(/*turbopackIgnore: true*/ directory) + path.sep)) {
    throw new Error("Invalid export path.");
  }
  return resolved;
}

export type PersonalExportStatus =
  | "idle"
  | "preparing"
  | "ready"
  | "failed"
  | "expired";

export type PersonalExportView = {
  status: PersonalExportStatus;
  errorCode: string | null;
  expiresAt: string | null;
  sizeBytes: number | null;
  /** Present exactly once, on the first status read after the archive is ready. */
  passphrase?: string;
  downloadUrl?: string;
};

type ExportRow = {
  id: string;
  status: string;
  error_code: string | null;
  passphrase_revealed_at: string | null;
  size_bytes: number | null;
  expires_at: string | null;
};

/** Collapses a DB row into what the Settings card renders. `expired` is
 *  computed here too, so a row the worker sweep has not reached yet still
 *  reads honestly. */
export function toExportView(row: ExportRow | null): PersonalExportView & { id?: string; revealed?: boolean } {
  if (!row) return { status: "idle", errorCode: null, expiresAt: null, sizeBytes: null };
  const expired =
    row.status === "expired" ||
    (row.status === "ready" && Boolean(row.expires_at) && new Date(row.expires_at as string).getTime() < Date.now());
  const status: PersonalExportStatus =
    expired ? "expired"
    : row.status === "ready" ? "ready"
    : row.status === "failed" ? "failed"
    : "preparing";
  return {
    id: row.id,
    revealed: Boolean(row.passphrase_revealed_at),
    status,
    errorCode: row.error_code,
    expiresAt: row.expires_at,
    sizeBytes: row.size_bytes,
  };
}
