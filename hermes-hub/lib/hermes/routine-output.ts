import "server-only";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { RoutineOutputHistory } from "@/lib/hermes/routine-types";

const OUTBOX_ROOT = process.env.HERMES_CRON_OUTBOX_DIR ?? "/home/hermes/cron-outbox";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const JOB_ID = /^[0-9a-f]{6,64}$/;
const RUN_NAME = /^\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}\.md$/;
const execute = promisify(execFile);

export class RoutineOutputError extends Error {
  constructor(message: string, public status = 502) { super(message); }
}

// Node has no openat API. Standard-library Python pins every directory descriptor
// before opening its descendants, so directory renames/symlinks cannot redirect a
// private read into a different runtime. Embedded for Next standalone packaging.
export const ROUTINE_OUTPUT_SCRIPT = String.raw`
import datetime, json, os, re, stat, sys
root, runtime_id, routine_id, requested = sys.argv[1:5]
profile = sys.argv[5] if len(sys.argv) > 5 else "default"
limit, cap = 20, 512 * 1024
fds = []
class ReadFailure(Exception):
    def __init__(self, message, status=502):
        self.message, self.status = message, status

def run_time(name):
    try:
        return datetime.datetime.strptime(name, "%Y-%m-%d_%H-%M-%S.md")
    except ValueError:
        return None

def main():
    if not re.fullmatch(r"[0-9a-fA-F-]{36}", runtime_id) or not re.fullmatch(r"[0-9a-f]{6,64}", routine_id):
        raise ReadFailure("Invalid routine output request.", 400)
    if not re.fullmatch(r"[a-z0-9][a-z0-9_-]{0,63}", profile):
        raise ReadFailure("Invalid routine output profile.", 400)
    if requested and (not re.fullmatch(r"\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}\.md", requested) or not run_time(requested)):
        raise ReadFailure("Invalid routine output request.", 400)
    empty = {"routineId": routine_id, "runs": [], "selectedRun": None, "limit": limit}
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    try:
        root_fd = os.open(root, flags); fds.append(root_fd)
        runtime_fd = os.open(runtime_id, flags, dir_fd=root_fd); fds.append(runtime_fd)
        scope_fd = runtime_fd
        if profile != "default":
            profiles_fd = os.open("profiles", flags, dir_fd=runtime_fd); fds.append(profiles_fd)
            scope_fd = os.open(profile, flags, dir_fd=profiles_fd); fds.append(scope_fd)
        job_fd = os.open(routine_id, flags, dir_fd=scope_fd); fds.append(job_fd)
    except FileNotFoundError:
        if requested: raise ReadFailure("This run is no longer available.", 404)
        return empty
    except OSError:
        raise ReadFailure("Routine output is unavailable: unreadable or unsafe storage path.")
    names = []
    for name in os.listdir(job_fd):
        if not re.fullmatch(r"\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}\.md", name) or not run_time(name): continue
        try:
            if stat.S_ISREG(os.stat(name, dir_fd=job_fd, follow_symlinks=False).st_mode): names.append(name)
        except FileNotFoundError: continue
    names = sorted(names, reverse=True)[:limit]
    if not names:
        if requested: raise ReadFailure("This run is no longer available.", 404)
        return empty
    selected = requested or names[0]
    if selected not in names: raise ReadFailure("This run is no longer available.", 404)
    # Filenames and upstream Run Time headers use the scheduler's local zone,
    # without an offset. Preserve that wall time rather than incorrectly adding Z.
    runs = [{"id": name, "at": None, "localTime": run_time(name).strftime("%Y-%m-%d %H:%M:%S")} for name in names]
    try:
        fd = os.open(selected, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=job_fd); fds.append(fd)
        if not stat.S_ISREG(os.fstat(fd).st_mode): raise ReadFailure("This run is unavailable.")
        chunks, size = [], 0
        while size < cap + 1:
            chunk = os.read(fd, min(65536, cap + 1 - size))
            if not chunk: break
            chunks.append(chunk); size += len(chunk)
        data = b"".join(chunks)
        picked = next(run for run in runs if run["id"] == selected)
        return {"routineId": routine_id, "runs": runs, "selectedRun": {**picked, "body": data[:cap].decode("utf-8", errors="replace"), "truncated": len(data) >= cap}, "limit": limit}
    except FileNotFoundError:
        raise ReadFailure("This run is no longer available. Refresh the history.", 404)
    except OSError:
        raise ReadFailure("This run could not be read. Please retry.")
try:
    print(json.dumps(main(), ensure_ascii=False))
except ReadFailure as error:
    print(json.dumps({"error": error.message, "status": error.status}))
except Exception:
    print(json.dumps({"error": "Routine output could not be read. Please retry.", "status": 502}))
finally:
    for fd in reversed(fds): os.close(fd)
`;

/** Private host output only. Authorize the exact runtime and scheduler ID first. */
export async function readRoutineOutput(runtimeId: string, routineId: string, runId?: string, profile = "default"): Promise<RoutineOutputHistory> {
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(profile)) throw new RoutineOutputError("Invalid routine output profile.", 400);
  if (!UUID.test(runtimeId) || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(routineId) || (runId !== undefined && !RUN_NAME.test(runId))) throw new RoutineOutputError("Invalid routine output request.", 400);
  if (!JOB_ID.test(routineId)) throw new RoutineOutputError("Saved output is not supported for this scheduler's identifier.", 409);
  let stdout: string;
  try {
    ({ stdout } = await execute("python3", ["-I", "-S", "-c", ROUTINE_OUTPUT_SCRIPT, OUTBOX_ROOT, runtimeId, routineId, runId ?? "", profile], { timeout: 10_000, maxBuffer: 4 * 1024 * 1024, encoding: "utf8" }));
  } catch { throw new RoutineOutputError("Routine output could not be read. Please retry."); }
  let result: RoutineOutputHistory & { error?: string; status?: number };
  try { result = JSON.parse(stdout); }
  catch { throw new RoutineOutputError("Routine output could not be read. Please retry."); }
  if (result.error) throw new RoutineOutputError(result.error, result.status ?? 502);
  if (result.routineId !== routineId || !Array.isArray(result.runs)) throw new RoutineOutputError("Routine output returned an invalid response.");
  return result;
}
