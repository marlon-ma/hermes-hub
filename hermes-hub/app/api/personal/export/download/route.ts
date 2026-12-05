import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { Readable } from "node:stream";
import { NextResponse } from "next/server";
import {
  DashboardAuthError,
  requireDashboardIdentity,
} from "@/lib/hermes/dashboard-identity";
import {
  exportArchivePath,
  verifyExportDownloadToken,
} from "@/lib/hermes/personal-export";
import { createClient } from "@/lib/supabase/server";

export const runtime = "nodejs";

// Serves the encrypted takeout archive. Three independent gates, all required:
// a valid unexpired HMAC token, the caller's own session, and a `ready` row
// that has not passed its 24h deadline. The file itself is ciphertext — the
// passphrase went to the owner once and never touched this route.

export async function GET(request: Request) {
  try {
    const identity = await requireDashboardIdentity();
    const token = new URL(request.url).searchParams.get("token") ?? "";
    const verified = verifyExportDownloadToken(token);
    if (!verified) {
      return NextResponse.json({ error: "This download link has expired." }, { status: 410 });
    }

    const supabase = await createClient();
    const { data: row, error } = await supabase
      .from("personal_exports")
      .select("id,user_id,status,expires_at")
      .eq("id", verified.exportId)
      .maybeSingle();
    if (error || !row || row.user_id !== identity.userId) {
      return NextResponse.json({ error: "This export is not available." }, { status: 404 });
    }
    if (
      row.status !== "ready" ||
      !row.expires_at ||
      new Date(row.expires_at).getTime() < Date.now()
    ) {
      return NextResponse.json(
        { error: "This export has expired — prepare a new one from Settings." },
        { status: 410 },
      );
    }

    const archivePath = exportArchivePath(String(row.id));
    let size: number;
    try {
      size = (await stat(archivePath)).size;
    } catch {
      return NextResponse.json(
        { error: "This export's file is no longer on the server — prepare a new one." },
        { status: 410 },
      );
    }

    const date = new Date().toISOString().slice(0, 10);
    const stream = Readable.toWeb(createReadStream(archivePath)) as ReadableStream;
    return new Response(stream, {
      headers: {
        "Cache-Control": "private, no-store",
        "Content-Disposition": `attachment; filename="saad-workspace-${date}.tar.gz.enc"`,
        "Content-Length": String(size),
        "Content-Type": "application/octet-stream",
      },
    });
  } catch (error) {
    if (error instanceof DashboardAuthError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    return NextResponse.json({ error: "This export could not be downloaded." }, { status: 502 });
  }
}
