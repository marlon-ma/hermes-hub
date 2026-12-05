import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { NextResponse, type NextRequest } from "next/server";
import {
  ATTACHMENT_MAX_BYTES, attachmentIsActiveContent, attachmentKind,
} from "@/lib/hermes/attachment-kind";
import { DashboardAuthError, requireDashboardIdentity } from "@/lib/hermes/dashboard-identity";
import { previewMode } from "@/lib/hermes/preview";
import { canReadTaskForRuntime } from "@/lib/hermes/shared-task-access";
import { BOARD_SLUG, TASK_ATTACHMENT_READ_SCRIPT, containerForRuntime, FILE_NAME, RUNTIME_ID, TASK_ID } from "@/lib/hermes/task-attachment-target";
import { getWorkerTaskDetail } from "@/lib/hermes/worker-bridge";
import { createClient } from "@/lib/supabase/server";

const execFileAsync = promisify(execFile);

/** RFC 5987 filename for the Content-Disposition header: ASCII fallback plus
 *  the UTF-8 form, so a Chinese report name survives the download dialog. */
function contentDisposition(kind: "inline" | "attachment", name: string): string {
  const ascii = name.replace(/[^\x20-\x7e]/g, "_").replace(/"/g, "'");
  return `${kind}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Stream a kanban attachment (a report, a CSV, a chart, a PDF the agent
 * attached to a card) straight from the runtime container. Auth is the
 * caller's own org: the task row is RLS-scoped, the container comes from the
 * runtime row, and the file path is rebuilt from validated ids only.
 *
 * Bytes are read as a Buffer, not a string: `execFile`'s default utf-8
 * decoding turned every byte outside valid UTF-8 into U+FFFD, which is why
 * PDFs and images used to arrive corrupt. Content-Type comes from the shared
 * attachment table so the drawer, the badge and this route agree.
 */
export async function GET(
  request: NextRequest,
  context: { params: Promise<{ taskId: string; name: string }> },
) {
  try {
    const identity = await requireDashboardIdentity();
    const { taskId, name } = await context.params;
    const url = new URL(request.url);
    const boardScope = url.searchParams.get("board") ?? "default";
    if (!BOARD_SLUG.test(boardScope)) return NextResponse.json({ error: "Invalid board." }, { status: 400 });
    const runtimeIdParam = url.searchParams.get("runtimeId")?.trim() ?? "";
    const wantsDownload = url.searchParams.get("download") === "1";
    const wantsPdfPreview = url.searchParams.get("preview") === "pdf";
    if (
      !TASK_ID.test(taskId)
      || !FILE_NAME.test(name)
      || !RUNTIME_ID.test(runtimeIdParam)
      || name.includes("..")
      || name.includes("/")
      || name.includes("\\")
    ) {
      return NextResponse.json({ error: "Invalid attachment." }, { status: 404 });
    }

    // Local UI preview has no container to read from; hand back a small
    // canned body per format so the viewer itself can be exercised.
    if (previewMode) {
      const kind = attachmentKind(name);
      const body = kind.viewer === "table"
        ? "corridor,provider,fee_bps,cost_bps,margin_bps\nUS-NG,noah,180,150,30\nUS-EG,kashier,140,155,-15\nUS-PH,fern,120,132,-12\nEU-MA,fern,160,140,20\n"
        : kind.viewer === "json"
          ? JSON.stringify({ corridors: 4, below_cost: 3, proposal: { floor_bps: 15 } }, null, 2)
          : `# ${name}\n\nPreview body for **${name}**.\n\n| corridor | margin |\n|---|---|\n| US-NG | +30 bps |\n| US-EG | -15 bps |\n`;
      return new NextResponse(body, { headers: { "Content-Type": kind.mime, "X-Content-Type-Options": "nosniff" } });
    }

    // New architecture (2026-08-08): task content never lives in Supabase.
    // Authorize via the caller's live runtimes (RLS on runtime_workspace_access)
    // OR an active tasks-scoped agent share grant (RLS on runtime_agent_tasks).
    const supabase = await createClient();
    if (!(await canReadTaskForRuntime(supabase, identity, runtimeIdParam, taskId, boardScope))) {
      return NextResponse.json({ error: "Task not found." }, { status: 404 });
    }
    const runtimeId = runtimeIdParam;

    const container = await containerForRuntime(runtimeId);
    if (!container) {
      return NextResponse.json({ error: "Runtime unavailable." }, { status: 502 });
    }

    if (!await getWorkerTaskDetail(identity, runtimeId, taskId, boardScope)) return NextResponse.json({ error: "Task not found on this board." }, { status: 404 });

    // Office documents have no browser renderer. When the runtime image
    // carries LibreOffice, convert to PDF inside the container (into a
    // per-request temp dir, removed afterwards) and serve that; when it does
    // not, say so with a 501 and the drawer offers the download instead.
    if (wantsPdfPreview && attachmentKind(name).viewer === "office") {
      const script = [
        "set -e",
        'command -v soffice >/dev/null 2>&1 || { echo no_soffice >&2; exit 4; }',
        'd="$(mktemp -d /tmp/hub-preview.XXXXXX)"',
        'trap \'rm -rf "$d"\' EXIT',
        'python3 -I -S -c "$6" "$3" "$4" "$5" > "$d/src.$2"',
        'timeout 90 soffice --headless --norestore --convert-to pdf --outdir "$d" "$d/src.$2" >/dev/null 2>&1',
        'cat "$d/src.pdf"',
      ].join("; ");
      try {
        const result = await execFileAsync(
          "docker",
          [
            "exec", "--user", "10000:10000", "--env", "HERMES_HOME=/opt/data", "--env", "HOME=/tmp",
            container, "sh", "-c", script, "sh", "unused", name.slice(name.lastIndexOf(".") + 1).toLowerCase(), boardScope, taskId, name, TASK_ATTACHMENT_READ_SCRIPT,
          ],
          { encoding: "buffer", maxBuffer: ATTACHMENT_MAX_BYTES },
        );
        return new NextResponse(new Uint8Array(result.stdout), {
          headers: {
            "Content-Type": "application/pdf",
            "Content-Length": String(result.stdout.byteLength),
            "Content-Disposition": contentDisposition("inline", `${name}.pdf`),
            "X-Content-Type-Options": "nosniff",
            "Cache-Control": "private, no-store",
          },
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : "";
        const missing = /no_soffice/.test(message) || (error as { stderr?: Buffer })?.stderr?.toString().includes("no_soffice");
        return NextResponse.json(
          { error: missing ? "Preview needs LibreOffice in the runtime image." : "The preview could not be rendered." },
          { status: missing ? 501 : 502 },
        );
      }
    }

    let bytes: Buffer;
    try {
      const result = await execFileAsync(
        "docker",
        [
          "exec", "--user", "10000:10000", "--env", "HERMES_HOME=/opt/data",
          container, "python3", "-I", "-S", "-c", TASK_ATTACHMENT_READ_SCRIPT, boardScope, taskId, name,
        ],
        { encoding: "buffer", maxBuffer: ATTACHMENT_MAX_BYTES },
      );
      bytes = result.stdout;
    } catch (error) {
      const message = error instanceof Error ? error.message : "unknown";
      const tooLarge = /maxBuffer/i.test(message);
      console.error("task_attachment_read_failed", { taskId, name, message: message.slice(0, 200) });
      return NextResponse.json(
        { error: tooLarge ? "Attachment is larger than 25 MB." : "Attachment unavailable." },
        { status: tooLarge ? 413 : 404 },
      );
    }

    const kind = attachmentKind(name);
    // Active content (HTML, SVG) is never served inline on the Hub's origin:
    // the drawer fetches it and renders it inside a sandboxed frame / <img>.
    // A direct navigation gets a download instead of a script running as you.
    const disposition = wantsDownload || kind.viewer === "download" || attachmentIsActiveContent(kind)
      ? "attachment" : "inline";
    const headers: Record<string, string> = {
      "Content-Type": kind.mime,
      "Content-Length": String(bytes.byteLength),
      "Content-Disposition": contentDisposition(disposition, name),
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "private, no-store",
    };
    if (attachmentIsActiveContent(kind)) headers["Content-Security-Policy"] = "sandbox";
    return new NextResponse(new Uint8Array(bytes), { headers });
  } catch (error) {
    if (error instanceof DashboardAuthError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    return NextResponse.json({ error: "Attachment unavailable." }, { status: 502 });
  }
}
