import { isTaskBoardSource, isTaskBoardStatus } from "@/features/office/tasks/types";
import type { SharedTaskScope } from "@/lib/tasks/shared-store";
import { archiveSharedTask, listSharedTasks, upsertSharedTask } from "@/lib/tasks/shared-store";

const json = (body: unknown, status = 200) =>
  Response.json(body, {
    status,
    headers: { "cache-control": "no-store" },
  });

const errorJson = (message: string, status: number) =>
  json({ error: message }, status);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value && typeof value === "object" && !Array.isArray(value));

// Mirrors server/access-gate.js: the hub HMAC gate only activates on a secret
// of at least 32 chars, and only then are tenant headers stamped upstream.
const HUB_SECRET_MIN_LENGTH = 32;

type ScopeResolution =
  | { ok: true; scope: SharedTaskScope | null }
  | { ok: false; response: Response };

/**
 * In hub mode the x-office-org/x-office-uid headers are set by the access
 * gate from the verified hub token (client-sent copies are stripped there),
 * so they are trustworthy here. In standalone mode the gate never stamps
 * them, so they are ignored and the legacy unscoped store is used.
 */
const resolveScope = (request: Request): ScopeResolution => {
  const secret = (process.env.OFFICE_GATEWAY_SECRET ?? "").trim();
  if (secret.length < HUB_SECRET_MIN_LENGTH) {
    return { ok: true, scope: null };
  }
  const org = request.headers.get("x-office-org")?.trim() ?? "";
  const uid = request.headers.get("x-office-uid")?.trim() ?? "";
  if (!org || !uid) {
    return {
      ok: false,
      response: errorJson("Tenant identity is required to access the task store.", 401),
    };
  }
  return { ok: true, scope: { org, uid } };
};

export async function GET(request: Request) {
  const resolution = resolveScope(request);
  if (!resolution.ok) return resolution.response;
  try {
    return json({ tasks: listSharedTasks(resolution.scope) });
  } catch (error) {
    console.error("[task-store] GET failed:", error);
    return errorJson("Internal error reading task store.", 500);
  }
}

export async function PUT(request: Request) {
  const resolution = resolveScope(request);
  if (!resolution.ok) return resolution.response;
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return errorJson("Invalid JSON payload.", 400);
  }
  if (!isRecord(body) || !isRecord(body.task)) {
    return errorJson("Task payload is required.", 400);
  }
  const task = body.task;
  const id = typeof task.id === "string" ? task.id.trim() : "";
  const title = typeof task.title === "string" ? task.title.trim() : "";
  if (!id || !title) {
    return errorJson("Task id and title are required.", 400);
  }
  if (task.status !== undefined && !isTaskBoardStatus(task.status)) {
    return errorJson(`Invalid status: "${String(task.status)}".`, 400);
  }
  if (task.source !== undefined && !isTaskBoardSource(task.source)) {
    return errorJson(`Invalid source: "${String(task.source)}".`, 400);
  }
  try {
    return json({
      task: upsertSharedTask({ ...task, id, title }, resolution.scope),
    });
  } catch (error) {
    console.error("[task-store] PUT failed:", error);
    return errorJson("Internal error writing task store.", 500);
  }
}

export async function DELETE(request: Request) {
  const resolution = resolveScope(request);
  if (!resolution.ok) return resolution.response;
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return errorJson("Invalid JSON payload.", 400);
  }
  if (!isRecord(body)) {
    return errorJson("Task id is required.", 400);
  }
  const taskId = typeof body.id === "string" ? body.id.trim() : "";
  if (!taskId) {
    return errorJson("Task id is required.", 400);
  }
  try {
    const task = archiveSharedTask(taskId, resolution.scope);
    if (!task) {
      return errorJson("Task not found.", 404);
    }
    return json({ task });
  } catch (error) {
    console.error("[task-store] DELETE failed:", error);
    return errorJson("Internal error archiving task.", 500);
  }
}
