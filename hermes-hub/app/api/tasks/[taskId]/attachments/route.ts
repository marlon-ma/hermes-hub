import { execFile } from "node:child_process";
import { createReadStream } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { NextResponse, type NextRequest } from "next/server";
import { ATTACHMENT_MAX_BYTES } from "@/lib/hermes/attachment-kind";
import { DashboardAuthError, requireDashboardIdentity } from "@/lib/hermes/dashboard-identity";
import { getTaskRuntimes } from "@/lib/hermes/kanban";
import { multipartBoundary, MultipartError, saveMultipartFiles } from "@/lib/hermes/multipart-files";
import { BOARD_SLUG, TASK_ATTACHMENT_WRITE_SCRIPT, containerForRuntime, FILE_NAME, RUNTIME_ID, TASK_ID } from "@/lib/hermes/task-attachment-target";
import { getWorkerTaskDetail, refreshWorkerBoard } from "@/lib/hermes/worker-bridge";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MAX_FILES = 10;

/**
 * Attach files to a card from the Hub. Only a runtime owner may write (a
 * tasks-scoped share grant reads, it does not upload). Bytes stream to a
 * private staging dir, then into the container over `docker exec cat` as
 * the runtime user, the same path the agent's own `kanban_attach` writes to.
 * The worker is asked to re-read the board so the card shows the file at
 * once; the guardian's next pass would catch it anyway.
 */
export async function POST(
  request: NextRequest,
  context: { params: Promise<{ taskId: string }> },
) {
  let stagingDir: string | null = null;
  try {
    const identity = await requireDashboardIdentity();
    const { taskId } = await context.params;
    const params = new URL(request.url).searchParams;
    const runtimeId = params.get("runtimeId")?.trim() ?? "";
    const boardScope = params.get("board") ?? "default";
    if (!BOARD_SLUG.test(boardScope)) return NextResponse.json({ error: "Invalid board." }, { status: 400 });
    if (!TASK_ID.test(taskId) || !RUNTIME_ID.test(runtimeId)) {
      return NextResponse.json({ error: "Invalid task." }, { status: 404 });
    }
    const runtimes = await getTaskRuntimes(identity);
    if (!runtimes.some((entry) => entry.runtimeId === runtimeId)) {
      return NextResponse.json({ error: "Only the runtime's owner can attach files." }, { status: 404 });
    }
    if (!await getWorkerTaskDetail(identity, runtimeId, taskId, boardScope)) return NextResponse.json({ error: "Task not found on this board." }, { status: 404 });
    const boundary = multipartBoundary(request.headers.get("content-type"));
    if (!boundary || !request.body) {
      return NextResponse.json({ error: "Send files as multipart/form-data." }, { status: 400 });
    }
    const declaredLength = Number(request.headers.get("content-length") || "0");
    if (declaredLength > MAX_FILES * ATTACHMENT_MAX_BYTES) {
      return NextResponse.json({ error: "Attachments are limited to 25 MB each." }, { status: 413 });
    }
    const container = await containerForRuntime(runtimeId);
    if (!container) {
      return NextResponse.json({ error: "Runtime unavailable." }, { status: 502 });
    }

    stagingDir = await fs.mkdtemp(path.join(os.tmpdir(), "hermes-task-upload-"));
    const saved = await saveMultipartFiles(request.body, boundary, stagingDir, {
      maxFiles: MAX_FILES,
      maxTotalBytes: MAX_FILES * ATTACHMENT_MAX_BYTES,
    });
    if (saved.files.length === 0) {
      return NextResponse.json({ error: "No file was attached." }, { status: 400 });
    }
    const attached: string[] = [];
    const rejected: Array<{ name: string; error: string }> = [];
    for (const file of saved.files) {
      const name = file.originalName.normalize("NFC").trim();
      if (!FILE_NAME.test(name) || name.includes("..")) {
        rejected.push({ name: file.originalName, error: "Use letters, digits, spaces, dots, dashes or parentheses in the name." });
        continue;
      }
      if (file.size > ATTACHMENT_MAX_BYTES) {
        rejected.push({ name, error: "Larger than 25 MB." });
        continue;
      }
      try {
        await new Promise<void>((resolve, reject) => {
          const child = execFile(
            "docker",
            [
              "exec", "-i", "--user", "10000:10000", "--env", "HERMES_HOME=/opt/data",
              container, "python3", "-I", "-S", "-c", TASK_ATTACHMENT_WRITE_SCRIPT, boardScope, taskId, name,
            ],
            { maxBuffer: 64 * 1024 },
            (error, _stdout, stderr) => {
              if (!error) return resolve();
              reject(new Error(String(stderr || error.message).includes("too_many") ? "too_many" : "write_failed"));
            },
          );
          // The incoming upload is runtime data, not a dependency to bundle.
          const source = createReadStream(/* turbopackIgnore: true */ path.join(/* turbopackIgnore: true */ stagingDir!, file.fileName));
          source.on("error", (error) => { child.kill(); reject(error); });
          if (child.stdin) source.pipe(child.stdin);
          else reject(new Error("write_failed"));
        });
        attached.push(name);
      } catch (error) {
        const reason = error instanceof Error && error.message === "too_many"
          ? "This card already holds 100 files."
          : "The runtime refused the write.";
        rejected.push({ name, error: reason });
      }
    }
    if (attached.length > 0) void refreshWorkerBoard(runtimeId, boardScope);
    return NextResponse.json({ attached, rejected }, { status: attached.length ? 200 : 400 });
  } catch (error) {
    if (error instanceof DashboardAuthError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    if (error instanceof MultipartError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    return NextResponse.json({ error: "The upload could not be completed." }, { status: 502 });
  } finally {
    if (stagingDir) await fs.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
  }
}
