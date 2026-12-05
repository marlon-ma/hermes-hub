import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, writeFile, symlink, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import * as childProcess from "node:child_process";
import * as util from "node:util";
import test from "node:test";
import ts from "typescript";
import type { RoutineOutputHistory } from "./routine-types.ts";

const runtimeId = "00000000-0000-4000-8000-0000000000a1";
const routineId = "abcdef123456";
const newest = "2026-09-07_09-00-00.md";
const older = "2026-09-06_09-00-00.md";
async function fixture() {
  const root = await mkdtemp(path.join(tmpdir(), "routine-output-"));
  const directory = path.join(root, runtimeId, routineId);
  await mkdir(directory, { recursive: true });
  await writeFile(path.join(directory, newest), "# Latest AI research\n\nActual scheduled output.");
  await writeFile(path.join(directory, older), "# Earlier research");
  const source = await readFile(new URL("./routine-output.ts", import.meta.url), "utf8");
  const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } }).outputText;
  const exports: { readRoutineOutput?: (runtime: string, routine: string, run?: string, profile?: string) => Promise<RoutineOutputHistory>; ROUTINE_OUTPUT_SCRIPT?: string } = {};
  const dependencies: Record<string, unknown> = { "server-only": {}, "node:child_process": childProcess, "node:util": util };
  new Function("require", "exports", "process", compiled)((name: string) => { assert.ok(name in dependencies); return dependencies[name]; }, exports, { env: { HERMES_CRON_OUTBOX_DIR: root } });
  return { root, directory, script: exports.ROUTINE_OUTPUT_SCRIPT!, read: exports.readRoutineOutput!, cleanup: () => rm(root, { recursive: true, force: true }) };
}

test("explicit scheduler ID lists real output and reads only the selected run", async () => {
  const app = await fixture();
  try {
    const result = await app.read(runtimeId, routineId);
    assert.deepEqual(result.runs.map((run: { id: string }) => run.id), [newest, older]);
    assert.ok(result.selectedRun);
    assert.equal(result.selectedRun.id, newest);
    assert.match(result.selectedRun.body, /Actual scheduled output/);
    assert.equal(result.selectedRun.truncated, false);
    assert.equal(result.runs[0].at, null);
    assert.equal(result.runs[0].localTime, "2026-09-07 09:00:00");
    const previous = await app.read(runtimeId, routineId, older);
    assert.equal(previous.selectedRun?.body, "# Earlier research");
    assert.equal("body" in result.runs[1], false);
  } finally { await app.cleanup(); }
});

test("output reader rejects traversal, symlinks, and unknown selected runs", async () => {
  const app = await fixture();
  try {
    for (const input of [["../runtime", routineId], [runtimeId, "../../secret"], [runtimeId, routineId, "../secret.md"]]) {
      await assert.rejects(app.read(...input as [string, string, string?]), /invalid/i);
    }
    await assert.rejects(app.read(runtimeId, routineId, "2026-09-05_09-00-00.md"), /no longer available/i);
    await symlink(path.join(app.directory, newest), path.join(app.directory, "2026-09-08_09-00-00.md"));
    assert.equal((await app.read(runtimeId, routineId)).runs.length, 2);
    await symlink(app.directory, path.join(app.root, runtimeId, "111111"));
    await assert.rejects(app.read(runtimeId, "111111"), /unavailable|unsafe/i);
  } finally { await app.cleanup(); }
});

test("missing output stays empty; invalid dates are ignored and long output is bounded", async () => {
  const app = await fixture();
  try {
    assert.deepEqual((await app.read(runtimeId, "111111")).runs, []);
    await writeFile(path.join(app.directory, "2026-99-40_25-99-99.md"), "invalid");
    await writeFile(path.join(app.directory, newest), "x".repeat(512 * 1024 + 100));
    const result = await app.read(runtimeId, routineId);
    assert.equal(result.runs.length, 2);
    assert.ok(result.selectedRun);
    assert.equal(result.selectedRun.body.length, 512 * 1024);
    assert.equal(result.selectedRun.truncated, true);
  } finally { await app.cleanup(); }
});


test("pinned runtime and job directories resist a deterministic directory swap", async () => {
  for (const target of [runtimeId, routineId]) {
    const app = await fixture();
    try {
      const outside = path.join(app.root, "outside");
      await mkdir(path.join(outside, routineId), { recursive: true });
      await writeFile(path.join(outside, newest), "OTHER TENANT");
      await writeFile(path.join(outside, routineId, newest), "OTHER TENANT");
      const injection = `
_original_open = os.open
_swapped = False
def _swap_open(name, flags, *args, **kwargs):
    global _swapped
    fd = _original_open(name, flags, *args, **kwargs)
    if name == ${JSON.stringify(target)} and not _swapped:
        _swapped = True
        destination = os.path.join(root, runtime_id) if name == runtime_id else os.path.join(root, runtime_id, routine_id)
        os.rename(destination, destination + ".pinned")
        os.symlink(os.path.join(root, "outside"), destination)
    return fd
os.open = _swap_open
`;
      const script = app.script.replace("limit, cap = 20, 512 * 1024", injection + "\nlimit, cap = 20, 512 * 1024");
      const { stdout } = await util.promisify(childProcess.execFile)("python3", ["-I", "-S", "-c", script, app.root, runtimeId, routineId, ""], { timeout: 5000 });
      const output = JSON.parse(stdout);
      assert.match(output.selectedRun.body, /Actual scheduled output/);
      assert.doesNotMatch(output.selectedRun.body, /OTHER TENANT/);
    } finally { await app.cleanup(); }
  }
});

test("a selected file swapped for a FIFO fails safely without blocking", async () => {
  const app = await fixture();
  try {
    const injection = `
_original_open = os.open
def _swap_open(name, flags, *args, **kwargs):
    if name == ${JSON.stringify(newest)} and kwargs.get("dir_fd") is not None:
        location = os.path.join(root, runtime_id, routine_id, name)
        os.unlink(location)
        os.mkfifo(location)
    return _original_open(name, flags, *args, **kwargs)
os.open = _swap_open
`;
    const script = app.script.replace("limit, cap = 20, 512 * 1024", injection + "\nlimit, cap = 20, 512 * 1024");
    const { stdout } = await util.promisify(childProcess.execFile)("python3", ["-I", "-S", "-c", script, app.root, runtimeId, routineId, ""], { timeout: 5000 });
    assert.match(JSON.parse(stdout).error, /unavailable/);
  } finally { await app.cleanup(); }
});


test("profile-scoped output never falls back to an identically named default job", async () => {
  const app = await fixture();
  try {
    const directory = path.join(app.root, runtimeId, "profiles", "researcher", routineId);
    await mkdir(directory, { recursive: true });
    await writeFile(path.join(directory, newest), "Researcher profile output");
    assert.equal((await app.read(runtimeId, routineId, undefined, "researcher")).selectedRun?.body, "Researcher profile output");
    assert.deepEqual((await app.read(runtimeId, routineId, undefined, "analyst")).runs, []);
    await assert.rejects(app.read(runtimeId, routineId, undefined, "../researcher"), /invalid/i);
    await symlink(path.join(app.root, runtimeId), path.join(app.root, runtimeId, "profiles", "unsafe"));
    await assert.rejects(app.read(runtimeId, routineId, undefined, "unsafe"), /unavailable|unsafe/i);
    assert.match((await app.read(runtimeId, routineId)).selectedRun!.body, /Actual scheduled output/);
  } finally { await app.cleanup(); }
});
